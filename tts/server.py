"""Silero TTS for the library reader.

Two Russian model copies can speak at once. English uses one model.
RUAccent marks stress before Russian synthesis when it is installed.
Short wav files stay in /cache so the same phrase is not spoken twice.
"""
import hashlib
import re
import io
import json
import os
import queue
import threading
import time
import wave

import numpy as np
import torch

import kokoro_engine
import prosody

HOST = "0.0.0.0"
PORT = 8095
SAMPLE_RATE = 24000
MODEL_DIR = os.environ.get("TTS_MODEL_DIR", "/opt/tts-models")
CACHE_DIR = os.environ.get("TTS_CACHE", "/cache")
MAX_CHARS = 800
SLOT_WAIT_S = 50

RU_NAMES = {
    "aidar": "Айдар",
    "baya": "Бая",
    "kseniya": "Ксения",
    "xenia": "Ксения 2",
    "eugene": "Евгений",
}

torch.set_num_threads(6)
torch.set_num_interop_threads(1)

os.makedirs(CACHE_DIR, exist_ok=True)

ru_pool = queue.Queue()
ru_speakers = []
en_model = None
v5_model = None
en_speakers = []
en_lock = threading.Lock()
infer_lock = threading.Lock()
slots = threading.Semaphore(2)
accent = None
accent_lock = threading.Lock()
cache_writes = 0
cache_lock = threading.Lock()


def speakers_of(model):
    raw = getattr(model, "speakers", None)
    if callable(raw):
        raw = raw()
    if not raw:
        return []
    return [str(item) for item in list(raw)]


def load_model(filename):
    path = os.path.join(MODEL_DIR, filename)
    model = torch.package.PackageImporter(path).load_pickle("tts_models", "model")
    model.to(torch.device("cpu"))
    return model


def load_accent():
    global accent
    try:
        from ruaccent import RUAccent
    except Exception as exc:
        print("ruaccent import failed", exc, flush=True)
        return
    tool = RUAccent()
    for size in ("turbo3", "turbo3.1", "turbo2", "turbo", "tiny"):
        try:
            tool.load(omograph_model_size=size, use_dictionary=True)
            _arm_accent_sessions(tool)
            accent = tool
            print("ruaccent", size, flush=True)
            return
        except Exception as exc:
            print("ruaccent load failed", size, type(exc).__name__, exc, flush=True)
    print("russian stress falls back to Silero", flush=True)


def _cover_token_types(session):
    needed = [item.name for item in session.get_inputs()]
    if "token_type_ids" not in needed:
        return
    original = session.run

    def run(output_names, input_feed, *args, **kwargs):
        if isinstance(input_feed, dict) and "token_type_ids" not in input_feed and "input_ids" in input_feed:
            input_feed = dict(input_feed)
            input_feed["token_type_ids"] = np.zeros_like(input_feed["input_ids"])
        return original(output_names, input_feed, *args, **kwargs)

    session.run = run


def _arm_accent_sessions(tool):
    for attr in ("accent_model", "omograph_model", "yo_homograph_model", "stress_usage_predictor"):
        model = getattr(tool, attr, None)
        session = getattr(model, "session", None)
        if session is not None:
            _cover_token_types(session)


def clean_text(text):
    import re
    text = str(text or "").replace("\u00a0", " ").replace("\u200b", "")
    text = re.sub(r"https?://\S+", " ", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text[:MAX_CHARS]



_PALATE_NEAR = re.compile(
    "\u0431\u043e\u043b(?:\u0438\u0442|\u044c|\u0435\u043b)|"
    "\u0440\u0442\u0443|\u0432\u043e \u0440\u0442|"
    "\u043f\u043e\u043b\u043e\u0441\u0442|"
    "\u0442\u0432[\u0451\u0435]\u0440\u0434|"
    "\u043c\u044f\u0433\u043a|"
    "\u044f\u0437\u044b\u043a|"
    "\u0447\u0435\u043b\u044e\u0441|"
    "\u0441\u043b\u0438\u0437\u0438\u0441|"
    "\u0433\u043e\u0440\u0442\u0430\u043d|"
    "\u043d[\u0435\u0451]\u0431\u043d",
    re.IGNORECASE,
)
_NEBO_FORM = re.compile(
    "\u043d\u0435\u0431(?:\u043e|\u0430|\u0443|\u043e\u043c|\u0435)",
    re.IGNORECASE,
)
_NEBO_YO = re.compile(
    "(\u043d)\\+?\u0451\u0431(\u043e|\u0430|\u0443|\u043e\u043c|\u0435)\\b",
    re.IGNORECASE,
)
_EXPLICIT_NEBO_YO = re.compile(
    "\u043d\u0451\u0431(?:\u043e|\u0430|\u0443|\u043e\u043c|\u0435)\\b",
    re.IGNORECASE,
)


def restore_sky_nebo(original, marked):
    """\u00ab\u043d\u0435\u0431\u043e\u00bb is sky unless the sentence is about the palate or already spelled with yo."""
    if not marked or _EXPLICIT_NEBO_YO.search(original or ""):
        return marked
    words = re.findall(r"[0-9A-Za-z\u0400-\u04FF]+", original or "")
    sky = False
    palate = False
    for index, word in enumerate(words):
        if not _NEBO_FORM.fullmatch(word):
            continue
        window = " ".join(words[max(0, index - 4): index + 5])
        if _PALATE_NEAR.search(window):
            palate = True
        else:
            sky = True
    if not sky or palate:
        return marked

    def repl(match):
        first = match.group(1)
        letter = "\u041d" if first.isupper() else "\u043d"
        return letter + "+\u0435\u0431" + match.group(2)

    return _NEBO_YO.sub(repl, marked)

_SENT_SPLIT = re.compile(r"(?<=[.!?…])\s+(?=[A-Z\u0410-\u042f\u0401\"\u00ab\u2014\u2013-])")


def split_spoken(text):
    parts = [part.strip() for part in _SENT_SPLIT.split(str(text or "")) if part and part.strip()]
    return parts or ([text] if text else [])


def accentize(text):
    """Return [(spoken, let_silero_add_stress), ...] per sentence."""
    parts = split_spoken(text)
    if accent is None:
        return [(part, True) for part in parts]
    ready = []
    for part in parts:
        try:
            with accent_lock:
                marked = accent.process_all(part)
            if isinstance(marked, str) and marked.strip():
                fixed = restore_sky_nebo(part, marked.strip())
                if _NEBO_FORM.search(part) or _EXPLICIT_NEBO_YO.search(part):
                    print("nebo-letter", "yo" if "\u0451\u0431" in fixed else "e", flush=True)
                ready.append((fixed, False))
                continue
        except Exception as exc:
            print("accent error", type(exc).__name__, exc, flush=True)
        ready.append((part, True))
    return ready


def tighten_silences(samples, rate=SAMPLE_RATE):
    """Cap internal pauses. Comma gaps and sentence gaps both stay short."""
    samples = np.asarray(samples, dtype=np.float32).reshape(-1)
    frame = max(1, int(rate * 0.01))
    count = len(samples) // frame
    if count < 8:
        return samples
    energy = np.max(np.abs(samples[:count * frame]).reshape(count, frame), axis=1)
    silent = energy < 0.018
    cap = 8
    pieces = []
    index = 0
    while index < count:
        end = index + 1
        while end < count and silent[end] == silent[index]:
            end += 1
        if not silent[index]:
            pieces.append(samples[index * frame:end * frame])
        else:
            run = end - index
            if index == 0 or end == count:
                keep = 2 if index == 0 else 3
            elif run <= cap:
                keep = run
            else:
                keep = cap
            if keep:
                start = index + max(0, (run - keep) // 2)
                pieces.append(samples[start * frame:(start + keep) * frame])
        index = end
    tail = samples[count * frame:]
    if tail.size:
        pieces.append(tail)
    if not pieces:
        return samples
    return np.concatenate(pieces)


def wav_bytes(audio):
    if hasattr(audio, "detach"):
        audio = audio.detach().cpu().numpy()
    samples = tighten_silences(np.asarray(audio, dtype="float32").reshape(-1))
    if samples.size < 100:
        raise RuntimeError("empty audio")
    samples = np.clip(samples, -1.0, 1.0)
    pcm = (samples * 32767.0).astype("<i2")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(SAMPLE_RATE)
        handle.writeframes(pcm.tobytes())
    return buf.getvalue()


def cache_file(key):
    return os.path.join(CACHE_DIR, key + ".wav")


def trim_cache():
    global cache_writes
    with cache_lock:
        cache_writes += 1
        if cache_writes % 40 != 0:
            return
    try:
        files = []
        total = 0
        now = time.time()
        for name in os.listdir(CACHE_DIR):
            if not name.endswith(".wav"):
                continue
            path = os.path.join(CACHE_DIR, name)
            stat = os.stat(path)
            if now - stat.st_mtime > 14 * 86400:
                os.remove(path)
                continue
            files.append((stat.st_mtime, stat.st_size, path))
            total += stat.st_size
        if total < 2 * 1024 ** 3:
            return
        files.sort()
        for _mtime, size, path in files:
            if total < 1024 ** 3:
                break
            os.remove(path)
            total -= size
    except Exception as exc:
        print("cache trim", exc, flush=True)


def pick_speaker(lang, speaker):
    speaker = str(speaker or "").strip()
    if lang == "ru":
        options = ru_speakers
        default = "baya" if "baya" in options else (options[0] if options else "")
    elif lang == "en":
        options = en_speakers
        default = options[0] if options else ""
    else:
        return None
    if speaker in options:
        return speaker
    return default or None




_ROMAN_TOKEN = re.compile(
    r"(?i)(?<![A-Za-z])(?=[IVXLCDM])M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})(?![A-Za-z])"
)
_ROMAN_VALUE = {"I": 1, "V": 5, "X": 10, "L": 50, "C": 100, "D": 500, "M": 1000}
_BEFORE_FEM = re.compile(
    "(?:\u0433\u043b\u0430\u0432|\u0447\u0430\u0441\u0442|\u043a\u043d\u0438\u0433|\u043f\u0435\u0441\u043d|\u0441\u0446\u0435\u043d|\u0441\u0442\u0440\u043e\u0444)\w*$",
    re.IGNORECASE,
)
_BEFORE_MASC = re.compile(
    "(?:\u0442\u043e\u043c|\u0430\u043a\u0442|\u0440\u0430\u0437\u0434\u0435\u043b|\u043f\u0443\u043d\u043a\u0442|\u043f\u0430\u0440\u0430\u0433\u0440\u0430\u0444|\u043d\u043e\u043c\u0435\u0440)\w*$",
    re.IGNORECASE,
)
_NEXT_VEK = re.compile("^\u0432\u0435\u043a", re.IGNORECASE)


def _roman_to_int(token):
    total = 0
    prev = 0
    for char in reversed(token.upper()):
        value = _ROMAN_VALUE[char]
        if value < prev:
            total -= value
        else:
            total += value
            prev = value
    return total


_DIGIT_WORD = (
    "ноль", "один", "два", "три", "четыре", "пять", "шесть", "семь", "восемь", "девять",
)


def _ru_plural(number, one, few, many):
    n = abs(int(number)) % 100
    if 11 <= n <= 14:
        return many
    tail = n % 10
    if tail == 1:
        return one
    if 2 <= tail <= 4:
        return few
    return many


def _cardinal_below_1000(number, feminine=False):
    ones = ["", "одна" if feminine else "один", "две" if feminine else "два", "три", "четыре", "пять", "шесть", "семь", "восемь", "девять"]
    teens = ["десять", "одиннадцать", "двенадцать", "тринадцать", "четырнадцать", "пятнадцать", "шестнадцать", "семнадцать", "восемнадцать", "девятнадцать"]
    tens = ["", "", "двадцать", "тридцать", "сорок", "пятьдесят", "шестьдесят", "семьдесят", "восемьдесят", "девяносто"]
    hundreds = ["", "сто", "двести", "триста", "четыреста", "пятьсот", "шестьсот", "семьсот", "восемьсот", "девятьсот"]
    number = int(number)
    if number <= 0:
        return ""
    parts = []
    if number >= 100:
        parts.append(hundreds[number // 100])
        number %= 100
    if 10 <= number <= 19:
        parts.append(teens[number - 10])
    else:
        if number >= 20:
            parts.append(tens[number // 10])
            number %= 10
        if number:
            parts.append(ones[number])
    return " ".join(parts)


def _scale_phrase(count, one, few, many, feminine):
    count = int(count)
    if count == 1:
        return one
    return _cardinal_below_1000(count, feminine) + " " + _ru_plural(count, one, few, many)


def _cardinal_ru(number):
    number = int(number)
    if number == 0:
        return "ноль"
    if number < 0:
        return "минус " + _cardinal_ru(-number)
    if number >= 10 ** 12:
        return " ".join(_DIGIT_WORD[int(char)] for char in str(number))
    parts = []
    for scale, one, few, many, feminine in (
        (10 ** 9, "миллиард", "миллиарда", "миллиардов", False),
        (10 ** 6, "миллион", "миллиона", "миллионов", False),
        (1000, "тысяча", "тысячи", "тысяч", True),
    ):
        if number >= scale:
            count = number // scale
            number %= scale
            parts.append(_scale_phrase(count, one, few, many, feminine))
    if number:
        parts.append(_cardinal_below_1000(number, False))
    return " ".join(parts)


def _ordinal_ru(number, kind):
    fem = {
        1: "\u043f\u0435\u0440\u0432\u0430\u044f", 2: "\u0432\u0442\u043e\u0440\u0430\u044f", 3: "\u0442\u0440\u0435\u0442\u044c\u044f", 4: "\u0447\u0435\u0442\u0432\u0451\u0440\u0442\u0430\u044f",
        5: "\u043f\u044f\u0442\u0430\u044f", 6: "\u0448\u0435\u0441\u0442\u0430\u044f", 7: "\u0441\u0435\u0434\u044c\u043c\u0430\u044f", 8: "\u0432\u043e\u0441\u044c\u043c\u0430\u044f", 9: "\u0434\u0435\u0432\u044f\u0442\u0430\u044f",
        10: "\u0434\u0435\u0441\u044f\u0442\u0430\u044f", 11: "\u043e\u0434\u0438\u043d\u043d\u0430\u0434\u0446\u0430\u0442\u0430\u044f", 12: "\u0434\u0432\u0435\u043d\u0430\u0434\u0446\u0430\u0442\u0430\u044f", 13: "\u0442\u0440\u0438\u043d\u0430\u0434\u0446\u0430\u0442\u0430\u044f",
        14: "\u0447\u0435\u0442\u044b\u0440\u043d\u0430\u0434\u0446\u0430\u0442\u0430\u044f", 15: "\u043f\u044f\u0442\u043d\u0430\u0434\u0446\u0430\u0442\u0430\u044f", 16: "\u0448\u0435\u0441\u0442\u043d\u0430\u0434\u0446\u0430\u0442\u0430\u044f", 17: "\u0441\u0435\u043c\u043d\u0430\u0434\u0446\u0430\u0442\u0430\u044f",
        18: "\u0432\u043e\u0441\u0435\u043c\u043d\u0430\u0434\u0446\u0430\u0442\u0430\u044f", 19: "\u0434\u0435\u0432\u044f\u0442\u043d\u0430\u0434\u0446\u0430\u0442\u0430\u044f", 20: "\u0434\u0432\u0430\u0434\u0446\u0430\u0442\u0430\u044f", 30: "\u0442\u0440\u0438\u0434\u0446\u0430\u0442\u0430\u044f",
        40: "\u0441\u043e\u0440\u043e\u043a\u043e\u0432\u0430\u044f", 50: "\u043f\u044f\u0442\u0438\u0434\u0435\u0441\u044f\u0442\u0430\u044f", 60: "\u0448\u0435\u0441\u0442\u0438\u0434\u0435\u0441\u044f\u0442\u0430\u044f", 70: "\u0441\u0435\u043c\u0438\u0434\u0435\u0441\u044f\u0442\u0430\u044f",
        80: "\u0432\u043e\u0441\u044c\u043c\u0438\u0434\u0435\u0441\u044f\u0442\u0430\u044f", 90: "\u0434\u0435\u0432\u044f\u043d\u043e\u0441\u0442\u0430\u044f", 100: "\u0441\u043e\u0442\u0430\u044f",
    }
    masc = {
        1: "\u043f\u0435\u0440\u0432\u044b\u0439", 2: "\u0432\u0442\u043e\u0440\u043e\u0439", 3: "\u0442\u0440\u0435\u0442\u0438\u0439", 4: "\u0447\u0435\u0442\u0432\u0451\u0440\u0442\u044b\u0439",
        5: "\u043f\u044f\u0442\u044b\u0439", 6: "\u0448\u0435\u0441\u0442\u043e\u0439", 7: "\u0441\u0435\u0434\u044c\u043c\u043e\u0439", 8: "\u0432\u043e\u0441\u044c\u043c\u043e\u0439", 9: "\u0434\u0435\u0432\u044f\u0442\u044b\u0439",
        10: "\u0434\u0435\u0441\u044f\u0442\u044b\u0439", 11: "\u043e\u0434\u0438\u043d\u043d\u0430\u0434\u0446\u0430\u0442\u044b\u0439", 12: "\u0434\u0432\u0435\u043d\u0430\u0434\u0446\u0430\u0442\u044b\u0439", 13: "\u0442\u0440\u0438\u043d\u0430\u0434\u0446\u0430\u0442\u044b\u0439",
        14: "\u0447\u0435\u0442\u044b\u0440\u043d\u0430\u0434\u0446\u0430\u0442\u044b\u0439", 15: "\u043f\u044f\u0442\u043d\u0430\u0434\u0446\u0430\u0442\u044b\u0439", 16: "\u0448\u0435\u0441\u0442\u043d\u0430\u0434\u0446\u0430\u0442\u044b\u0439", 17: "\u0441\u0435\u043c\u043d\u0430\u0434\u0446\u0430\u0442\u044b\u0439",
        18: "\u0432\u043e\u0441\u0435\u043c\u043d\u0430\u0434\u0446\u0430\u0442\u044b\u0439", 19: "\u0434\u0435\u0432\u044f\u0442\u043d\u0430\u0434\u0446\u0430\u0442\u044b\u0439", 20: "\u0434\u0432\u0430\u0434\u0446\u0430\u0442\u044b\u0439", 30: "\u0442\u0440\u0438\u0434\u0446\u0430\u0442\u044b\u0439",
        40: "\u0441\u043e\u0440\u043e\u043a\u043e\u0432\u043e\u0439", 50: "\u043f\u044f\u0442\u0438\u0434\u0435\u0441\u044f\u0442\u044b\u0439", 60: "\u0448\u0435\u0441\u0442\u0438\u0434\u0435\u0441\u044f\u0442\u044b\u0439", 70: "\u0441\u0435\u043c\u0438\u0434\u0435\u0441\u044f\u0442\u044b\u0439",
        80: "\u0432\u043e\u0441\u044c\u043c\u0438\u0434\u0435\u0441\u044f\u0442\u044b\u0439", 90: "\u0434\u0435\u0432\u044f\u043d\u043e\u0441\u0442\u044b\u0439", 100: "\u0441\u043e\u0442\u044b\u0439",
    }
    prep = {
        1: "\u043f\u0435\u0440\u0432\u043e\u043c", 2: "\u0432\u0442\u043e\u0440\u043e\u043c", 3: "\u0442\u0440\u0435\u0442\u044c\u0435\u043c", 4: "\u0447\u0435\u0442\u0432\u0451\u0440\u0442\u043e\u043c",
        5: "\u043f\u044f\u0442\u043e\u043c", 6: "\u0448\u0435\u0441\u0442\u043e\u043c", 7: "\u0441\u0435\u0434\u044c\u043c\u043e\u043c", 8: "\u0432\u043e\u0441\u044c\u043c\u043e\u043c", 9: "\u0434\u0435\u0432\u044f\u0442\u043e\u043c",
        10: "\u0434\u0435\u0441\u044f\u0442\u043e\u043c", 11: "\u043e\u0434\u0438\u043d\u043d\u0430\u0434\u0446\u0430\u0442\u043e\u043c", 12: "\u0434\u0432\u0435\u043d\u0430\u0434\u0446\u0430\u0442\u043e\u043c", 13: "\u0442\u0440\u0438\u043d\u0430\u0434\u0446\u0430\u0442\u043e\u043c",
        14: "\u0447\u0435\u0442\u044b\u0440\u043d\u0430\u0434\u0446\u0430\u0442\u043e\u043c", 15: "\u043f\u044f\u0442\u043d\u0430\u0434\u0446\u0430\u0442\u043e\u043c", 16: "\u0448\u0435\u0441\u0442\u043d\u0430\u0434\u0446\u0430\u0442\u043e\u043c", 17: "\u0441\u0435\u043c\u043d\u0430\u0434\u0446\u0430\u0442\u043e\u043c",
        18: "\u0432\u043e\u0441\u0435\u043c\u043d\u0430\u0434\u0446\u0430\u0442\u043e\u043c", 19: "\u0434\u0435\u0432\u044f\u0442\u043d\u0430\u0434\u0446\u0430\u0442\u043e\u043c", 20: "\u0434\u0432\u0430\u0434\u0446\u0430\u0442\u043e\u043c", 30: "\u0442\u0440\u0438\u0434\u0446\u0430\u0442\u043e\u043c",
        40: "\u0441\u043e\u0440\u043e\u043a\u043e\u0432\u043e\u043c", 50: "\u043f\u044f\u0442\u0438\u0434\u0435\u0441\u044f\u0442\u043e\u043c", 60: "\u0448\u0435\u0441\u0442\u0438\u0434\u0435\u0441\u044f\u0442\u043e\u043c", 70: "\u0441\u0435\u043c\u0438\u0434\u0435\u0441\u044f\u0442\u043e\u043c",
        80: "\u0432\u043e\u0441\u044c\u043c\u0438\u0434\u0435\u0441\u044f\u0442\u043e\u043c", 90: "\u0434\u0435\u0432\u044f\u043d\u043e\u0441\u0442\u043e\u043c", 100: "\u0441\u043e\u0442\u043e\u043c",
    }
    table = {"f": fem, "m": masc, "p": prep}[kind]
    if number >= 1000:
        thousands = number // 1000
        rest = number % 1000
        head = _scale_phrase(thousands, "тысяча", "тысячи", "тысяч", True)
        return head if rest == 0 else head + " " + _ordinal_ru(rest, kind)
    if number in table:
        return table[number]
    if number > 100:
        head = {1: "\u0441\u0442\u043e", 2: "\u0434\u0432\u0435\u0441\u0442\u0438", 3: "\u0442\u0440\u0438\u0441\u0442\u0430", 4: "\u0447\u0435\u0442\u044b\u0440\u0435\u0441\u0442\u0430", 5: "\u043f\u044f\u0442\u044c\u0441\u043e\u0442", 6: "\u0448\u0435\u0441\u0442\u044c\u0441\u043e\u0442", 7: "\u0441\u0435\u043c\u044c\u0441\u043e\u0442", 8: "\u0432\u043e\u0441\u0435\u043c\u044c\u0441\u043e\u0442", 9: "\u0434\u0435\u0432\u044f\u0442\u044c\u0441\u043e\u0442"}[number // 100]
        rest = number % 100
        return head if rest == 0 else head + " " + _ordinal_ru(rest, kind)
    if number > 20:
        ten = (number // 10) * 10
        rest = number % 10
        if rest == 0:
            return table.get(ten, _cardinal_ru(number))
        ten_word = {20: "\u0434\u0432\u0430\u0434\u0446\u0430\u0442\u044c", 30: "\u0442\u0440\u0438\u0434\u0446\u0430\u0442\u044c", 40: "\u0441\u043e\u0440\u043e\u043a", 50: "\u043f\u044f\u0442\u044c\u0434\u0435\u0441\u044f\u0442", 60: "\u0448\u0435\u0441\u0442\u044c\u0434\u0435\u0441\u044f\u0442", 70: "\u0441\u0435\u043c\u044c\u0434\u0435\u0441\u044f\u0442", 80: "\u0432\u043e\u0441\u0435\u043c\u044c\u0434\u0435\u0441\u044f\u0442", 90: "\u0434\u0435\u0432\u044f\u043d\u043e\u0441\u0442\u043e"}[ten]
        return ten_word + " " + _ordinal_ru(rest, kind)
    return _cardinal_ru(number)


def _ordinal_genitive(number):
    table = {
        1: "первого", 2: "второго", 3: "третьего", 4: "четвёртого",
        5: "пятого", 6: "шестого", 7: "седьмого", 8: "восьмого", 9: "девятого",
        10: "десятого", 11: "одиннадцатого", 12: "двенадцатого", 13: "тринадцатого",
        14: "четырнадцатого", 15: "пятнадцатого", 16: "шестнадцатого", 17: "семнадцатого",
        18: "восемнадцатого", 19: "девятнадцатого", 20: "двадцатого", 30: "тридцатого",
        40: "сорокового", 50: "пятидесятого", 60: "шестидесятого", 70: "семидесятого",
        80: "восьмидесятого", 90: "девяностого", 100: "сотого",
    }
    number = int(number)
    if number >= 1000:
        thousands = number // 1000
        rest = number % 1000
        head = _scale_phrase(thousands, "тысяча", "тысячи", "тысяч", True)
        return head if rest == 0 else head + " " + _ordinal_genitive(rest)
    if number in table:
        return table[number]
    if number > 100:
        head = _cardinal_below_1000(number // 100 * 100, False)
        rest = number % 100
        return head if rest == 0 else head + " " + _ordinal_genitive(rest)
    if number > 20:
        ten = (number // 10) * 10
        rest = number % 10
        if rest == 0:
            return table.get(ten, _cardinal_ru(number))
        return _cardinal_below_1000(ten, False) + " " + _ordinal_genitive(rest)
    return _cardinal_ru(number)


def _number_words(number, before, after):
    after_l = (after or "").lower()
    if after_l.startswith("году"):
        return _ordinal_ru(number, "p")
    if after_l.startswith("года"):
        return _ordinal_genitive(number)
    if after_l.startswith("год"):
        return _ordinal_ru(number, "m")
    if _NEXT_VEK.search(after or ""):
        return _ordinal_ru(number, "p")
    if _BEFORE_FEM.search(before or ""):
        return _ordinal_ru(number, "f")
    if _BEFORE_MASC.search(before or ""):
        return _ordinal_ru(number, "m")
    if 0 < number <= 40 and _NAME_WORD.match(before or "") and not _MEASURE.match(after or ""):
        return _name_ordinal(number, before)
    return _cardinal_ru(number)


_NAME_WORD = re.compile(r"^[А-ЯЁ][а-яё-]{2,}$")
_MEASURE = re.compile(
    r"^(?:час|лет|год|век|дн|руб|метр|человек|раз|минут|секунд|процент|страниц|штук)",
    re.IGNORECASE,
)
_FEM_NAME_END = re.compile(r"(?:ина|ия|ья|ета|ьга|есса|анна)$", re.IGNORECASE)
_MASC_A_NAMES = {"никита", "илья", "кузьма", "фома", "савва", "данила", "лука", "гаврила", "добрыня"}
_ROMAN_UNICODE = (
    ("Ⅻ", "XII"), ("Ⅺ", "XI"), ("Ⅹ", "X"), ("Ⅸ", "IX"), ("Ⅷ", "VIII"),
    ("Ⅶ", "VII"), ("Ⅵ", "VI"), ("Ⅴ", "V"), ("Ⅳ", "IV"), ("Ⅲ", "III"),
    ("Ⅱ", "II"), ("Ⅰ", "I"), ("Ⅿ", "M"), ("Ⅾ", "D"), ("Ⅽ", "C"), ("Ⅼ", "L"),
    ("ⅻ", "XII"), ("ⅺ", "XI"), ("ⅹ", "X"), ("ⅸ", "IX"), ("ⅷ", "VIII"),
    ("ⅶ", "VII"), ("ⅵ", "VI"), ("ⅴ", "V"), ("ⅳ", "IV"), ("ⅲ", "III"),
    ("ⅱ", "II"), ("ⅰ", "I"), ("ⅿ", "M"), ("ⅾ", "D"), ("ⅽ", "C"), ("ⅼ", "L"),
)


def _ascii_roman(text):
    for src, dst in _ROMAN_UNICODE:
        if src in text:
            text = text.replace(src, dst)
    return text


def _name_ordinal(number, before):
    """«Генрих II» → второй, «Екатерина II» → вторая, «Генриха II» → второго."""
    low = (before or "").lower().replace("ё", "е")
    if low in _MASC_A_NAMES:
        return _ordinal_ru(number, "m")
    if low in {"анна", "ольга", "софья", "инга", "клеопатра"} or _FEM_NAME_END.search(low):
        return _ordinal_ru(number, "f")
    if low.endswith(("а", "я")):
        return _ordinal_genitive(number)
    return _ordinal_ru(number, "m")


def expand_roman_numerals(text):
    source = _ascii_roman(str(text or ""))
    matches = list(_ROMAN_TOKEN.finditer(source))
    if not matches:
        return source
    pieces = []
    cursor = 0
    for match in matches:
        pieces.append(source[cursor:match.start()])
        before = source[:match.start()]
        before_word = re.search("([A-Za-z\u0400-\u04FF]+)\\s*$", before)
        after = source[match.end():]
        after_word = re.match("\\s*([A-Za-z\u0400-\u04FF]+)", after)
        number = _roman_to_int(match.group(0))
        if 1 <= number <= 3999:
            pieces.append(_number_words(
                number,
                before_word.group(1) if before_word else "",
                after_word.group(1) if after_word else "",
            ))
        else:
            pieces.append(match.group(0))
        cursor = match.end()
    pieces.append(source[cursor:])
    return "".join(pieces)


_AR_SUFFIX = re.compile(
    r"(?<!\d)(\d+)[-\u2013](й|ый|ой|я|ая|е|ое|го|ого|му|ому|м|ю)\b",
    re.IGNORECASE,
)
_AR_PERCENT = re.compile(r"(?<!\d)(\d+(?:[.,]\d+)?)\s*%")
_AR_DECIMAL = re.compile(r"(?<!\d)(\d+)[.,](\d+)(?!\d)")
_AR_RANGE = re.compile(r"(?<!\d)(\d+)\s*[-\u2013]\s*(\d+)(?!\d)")
_AR_GROUP = re.compile(r"(?<!\d)\d{1,3}(?: \d{3})+(?!\d)")
_AR_INT = re.compile(r"(?<!\d)\d+(?!\d)")


def _int_token(token, source, start, end):
    if len(token) > 1 and token.startswith("0"):
        return " ".join(_DIGIT_WORD[int(char)] for char in token)
    number = int(token)
    before = source[:start]
    after = source[end:]
    before_word = re.search(r"([A-Za-z\u0400-\u04FF]+)\s*$", before)
    after_word = re.match(r"\s*([A-Za-z\u0400-\u04FF]+)", after)
    return _number_words(
        number,
        before_word.group(1) if before_word else "",
        after_word.group(1) if after_word else "",
    )


def expand_arabic_numerals(text):
    source = str(text or "")

    def suffix_sub(match):
        number = int(match.group(1))
        suffix = match.group(2).lower()
        if suffix in ("й", "ый", "ой"):
            return _ordinal_ru(number, "m")
        if suffix in ("я", "ая", "ю"):
            return _ordinal_ru(number, "f")
        if suffix in ("го", "ого"):
            return _ordinal_genitive(number)
        if suffix in ("м", "му", "ому", "е", "ое"):
            return _ordinal_ru(number, "p")
        return _cardinal_ru(number)

    source = _AR_SUFFIX.sub(suffix_sub, source)

    def percent_sub(match):
        raw = match.group(1).replace(",", ".")
        if "." in raw:
            whole, frac = raw.split(".", 1)
            words = _cardinal_ru(int(whole)) + " запятая " + _cardinal_ru(int(frac))
            amount = int(whole)
        else:
            amount = int(raw)
            words = _cardinal_ru(amount)
        return words + " " + _ru_plural(amount, "процент", "процента", "процентов")

    source = _AR_PERCENT.sub(percent_sub, source)
    def decimal_words(whole, frac):
        if frac.startswith("0"):
            tail = " ".join(_DIGIT_WORD[int(char)] for char in frac)
        else:
            tail = _cardinal_ru(int(frac))
        return _cardinal_ru(int(whole)) + " запятая " + tail

    source = _AR_DECIMAL.sub(lambda match: decimal_words(match.group(1), match.group(2)), source)
    source = _AR_RANGE.sub(
        lambda match: _cardinal_ru(int(match.group(1))) + " — " + _cardinal_ru(int(match.group(2))),
        source,
    )

    def group_sub(match):
        return _int_token(match.group(0).replace(" ", ""), match.string, match.start(), match.end())

    source = _AR_GROUP.sub(group_sub, source)
    return _AR_INT.sub(lambda match: _int_token(match.group(0), match.string, match.start(), match.end()), source)


def _phrase_kind(text):
    stripped = str(text or "").rstrip()
    while stripped and stripped[-1] in "\"'\u00bb\u201d)]":
        stripped = stripped[:-1].rstrip()
    if not stripped:
        return ""
    last = stripped[-1]
    if last == "?":
        return "question"
    if last in ".\u2026":
        return "statement"
    if last == "!":
        return "exclaim"
    if last in ",;:":
        return "comma"
    return ""


def _boundary_semitones(kind, progress):
    progress = max(0.0, min(1.0, progress))
    smooth = progress * progress * (3.0 - 2.0 * progress)
    if kind == "question":
        return 5.0 * smooth
    if kind == "statement":
        return -4.0 * smooth
    if kind == "comma":
        return 2.0 * smooth
    if kind == "exclaim":
        if progress < 0.6:
            return 4.5 * (progress / 0.6) ** 2
        fall = (progress - 0.6) / 0.4
        return 4.5 + (0.5 - 4.5) * (fall * fall * (3.0 - 2.0 * fall))
    return 0.0


def _period_at(samples, center, rate, previous=None):
    half = int(rate * 0.045)
    left = max(0, center - half)
    right = min(len(samples), center + half)
    frame = np.asarray(samples[left:right], dtype=np.float64)
    if frame.size < int(rate * 0.03) or float(np.max(np.abs(frame))) < 0.012:
        return None
    corr = np.correlate(frame, frame, mode="full")[frame.size - 1:]
    min_lag = int(rate / 340)
    max_lag = min(int(rate / 80), corr.size - 1)
    if previous:
        min_lag = max(min_lag, int(previous * 0.82))
        max_lag = min(max_lag, int(previous * 1.22))
    if max_lag <= min_lag + 2 or corr[0] <= 1e-8:
        return None
    lag = min_lag + int(np.argmax(corr[min_lag:max_lag]))
    half_lag = lag // 2
    if half_lag >= int(rate / 340) and corr[half_lag] > 0.8 * corr[lag]:
        lag = half_lag
    if corr[lag] < 0.28 * corr[0]:
        return None
    return lag


def _pitch_marks(samples, rate):
    samples = np.asarray(samples, dtype=np.float64)
    width = max(3, int(rate / 900))
    kernel = np.ones(width, dtype=np.float64) / width
    smooth = np.convolve(samples, kernel, mode="same")
    marks = []
    periods = []
    cursor = int(rate * 0.02)
    limit = len(samples) - int(rate / 80)
    steps = 0
    while cursor < limit and steps < len(samples):
        steps += 1
        period = _period_at(smooth, cursor, rate, periods[-1] if periods else None)
        if period is None:
            cursor += int(rate * 0.008)
            continue
        left = max(1, cursor - period // 2)
        right = min(len(smooth) - 1, cursor + max(1, period // 2))
        peak = left + int(np.argmax(smooth[left:right]))
        if marks and peak <= marks[-1] + int(period * 0.55):
            cursor = marks[-1] + int(period * 0.7)
            continue
        marks.append(int(peak))
        periods.append(int(period))
        cursor = int(peak) + int(period * 0.7)
    return marks, periods


def _psola_contour(samples, rate, kind):
    samples = np.asarray(samples, dtype=np.float32)
    marks, periods = _pitch_marks(samples, rate)
    if len(marks) < 4:
        return samples
    marks_a = np.asarray(marks, dtype=np.int32)
    periods_a = np.asarray(periods, dtype=np.int32)
    n = len(samples)
    extra = int(rate / 40)
    out = np.zeros(n + extra, dtype=np.float64)
    weight = np.zeros_like(out)
    pos = float(marks_a[0])
    limit = float(n - max(8, int(periods_a[-1])))
    guard = 0
    last_idx = 0
    while pos < limit and guard < n * 2:
        guard += 1
        idx = int(np.searchsorted(marks_a, min(pos, marks_a[-1])))
        if idx >= len(marks_a):
            idx = len(marks_a) - 1
        if idx > 0 and abs(int(marks_a[idx - 1]) - pos) <= abs(int(marks_a[idx]) - pos):
            idx -= 1
        last_idx = idx
        period = int(periods_a[idx])
        if period < 8:
            break
        progress = pos / max(1.0, float(n - 1))
        local = (progress - 0.28) / 0.72
        local = 0.0 if local < 0.0 else (1.0 if local > 1.0 else local)
        alpha = 2.0 ** (_boundary_semitones(kind, local) / 12.0)
        alpha = max(0.84, min(1.20, alpha))
        desired = max(int(period * 0.82), min(int(round(period / alpha)), int(period * 1.16)))
        center = int(marks_a[idx])
        win_len = period * 2
        frame = np.zeros(win_len, dtype=np.float64)
        src = center - period
        left = max(0, -src)
        right = min(win_len, n - src)
        if right > left:
            frame[left:right] = samples[src + left:src + right]
        win = np.hanning(win_len)
        dst = int(round(pos)) - period
        if dst < 0:
            frame = frame[-dst:]
            win = win[-dst:]
            dst = 0
        stop = min(len(out), dst + len(frame))
        take = stop - dst
        if take <= 0:
            pos += desired
            continue
        out[dst:stop] += frame[:take] * win[:take]
        weight[dst:stop] += win[:take]
        pos += desired
    usable = min(n, len(out))
    weight_u = weight[:usable]
    shaped = np.divide(out[:usable], np.maximum(weight_u, 1e-6))
    mixed = samples[:usable].astype(np.float64).copy()
    good = weight_u >= 0.35
    mixed[good] = shaped[good]
    if not np.isfinite(float(np.max(np.abs(mixed)))):
        return samples
    fade = min(int(rate * 0.02), usable // 6)
    if fade > 1:
        ramp = np.linspace(0.0, 1.0, fade)
        mixed[:fade] = samples[:fade] * (1.0 - ramp) + mixed[:fade] * ramp
    rel = min(int(rate * 0.024), usable // 5)
    if rel > 2:
        ramp = np.linspace(0.0, 1.0, rel)
        src = samples[-rel:].astype(np.float64)
        mixed[-rel:] = mixed[-rel:] * (1.0 - ramp) + src * ramp
    src_peak = float(np.max(np.abs(samples[:usable]))) + 1e-6
    new_peak = float(np.max(np.abs(mixed)))
    if new_peak > src_peak * 1.05:
        mixed *= src_peak / new_peak
    return mixed.astype(np.float32)


def _speech_end(samples, rate):
    frame = max(1, int(rate * 0.02))
    index = len(samples) - frame
    while index > 0:
        if float(np.max(np.abs(samples[index:index + frame]))) >= 0.02:
            return min(len(samples), index + frame)
        index -= frame
    return len(samples)


def apply_phrase_contour(audio, text, rate=SAMPLE_RATE):
    kind = _phrase_kind(text)
    if not kind:
        return audio
    if hasattr(audio, "detach"):
        samples = audio.detach().cpu().numpy()
    else:
        samples = np.asarray(audio)
    samples = np.asarray(samples, dtype=np.float32).reshape(-1)
    end = _speech_end(samples, rate)
    tail_n = min(int(rate * 0.46), max(0, end - int(rate * 0.12)))
    if tail_n < int(rate * 0.12):
        return samples
    begin = end - tail_n
    shaped = _psola_contour(samples[begin:end], rate, kind)
    return np.concatenate([samples[:begin], shaped, samples[end:]])


def _as_audio(audio):
    if hasattr(audio, "detach"):
        audio = audio.detach().cpu().numpy()
    return np.asarray(audio, dtype=np.float32).reshape(-1)


def _trim_silence(samples, rate=SAMPLE_RATE):
    samples = np.asarray(samples, dtype=np.float32).reshape(-1)
    frame = max(1, int(rate * 0.01))
    start = 0
    while start + frame < len(samples) and float(np.max(np.abs(samples[start:start + frame]))) < 0.02:
        start += frame
    end = len(samples)
    while end - frame > start and float(np.max(np.abs(samples[end - frame:end]))) < 0.02:
        end -= frame
    start = max(0, start - int(rate * 0.015))
    end = min(len(samples), end + int(rate * 0.045))
    if end - start < int(rate * 0.08):
        return samples
    return samples[start:end]


def _apply_v5(text):
    if v5_model is None:
        raise RuntimeError("silero 5.5 missing")
    # Плюс уже стоит словарём RUAccent. Своё ударение Silero 5.5 его перебьёт.
    honored = "+" in text
    has_yo = "ё" in text.lower()
    with infer_lock:
        try:
            audio = v5_model.apply_tts(
                text=text,
                speaker="kseniya",
                sample_rate=SAMPLE_RATE,
                put_accent=not honored,
                put_yo=not has_yo,
                put_stress_homo=not honored,
                put_yo_homo=not has_yo,
            )
        except TypeError:
            audio = v5_model.apply_tts(
                text=text,
                speaker="kseniya",
                sample_rate=SAMPLE_RATE,
                put_accent=not honored,
                put_yo=not has_yo,
            )
    return _as_audio(audio)


def _speak_v5(text):
    parts = split_spoken(text) or [text]
    gap = np.zeros(int(SAMPLE_RATE * 0.06), dtype=np.float32)
    chunks = []
    for part in parts:
        audio = _trim_silence(prosody.shape_comma_intonation(_apply_v5(part), part, SAMPLE_RATE))
        if audio.size < 100:
            continue
        if chunks:
            chunks.append(gap)
        chunks.append(audio)
    if not chunks:
        raise RuntimeError("empty audio")
    return wav_bytes(np.concatenate(chunks))


def _speak_kokoro(text):
    with infer_lock:
        audio = kokoro_engine.synthesize("ru", "sveta", text)
    return wav_bytes(audio)


def _apply_tts(model, text, speaker, silero_stress):
    with infer_lock:
        try:
            audio = model.apply_tts(
                text=text,
                speaker=speaker,
                sample_rate=SAMPLE_RATE,
                put_accent=bool(silero_stress),
                put_yo=bool(silero_stress),
            )
        except TypeError:
            audio = model.apply_tts(text=text, speaker=speaker, sample_rate=SAMPLE_RATE)
    return _as_audio(audio)


def _pieces_text(pieces):
    return " ".join(part for part, _flag in pieces if part)


def render(lang, speaker, pieces, engine="v4"):
    if engine == "v5":
        return _speak_v5(_pieces_text(pieces))
    if engine == "kokoro":
        return _speak_kokoro(_pieces_text(pieces))
    if lang == "ru":
        try:
            model = ru_pool.get(timeout=SLOT_WAIT_S)
        except queue.Empty as exc:
            raise TimeoutError("ru busy") from exc
        try:
            gap = np.zeros(int(SAMPLE_RATE * 0.06), dtype=np.float32)
            chunks = []
            for text, silero_stress in pieces:
                audio = _apply_tts(model, text, speaker, silero_stress)
                audio = _trim_silence(prosody.shape_comma_intonation(audio, text, SAMPLE_RATE))
                if chunks:
                    chunks.append(gap)
                chunks.append(audio)
            if not chunks:
                raise RuntimeError("empty audio")
            return wav_bytes(np.concatenate(chunks))
        finally:
            ru_pool.put(model)
    if en_model is None:
        raise RuntimeError("english model missing")
    text = pieces[0][0]
    with en_lock:
        audio = _apply_tts(en_model, text, speaker, False)
    return wav_bytes(audio)


def _engine_of(lang, speaker):
    speaker = str(speaker or "")
    if speaker.startswith("silero5:"):
        return "v5", "ru", "kseniya"
    if speaker.startswith("kokoro:"):
        return "kokoro", "ru", "sveta"
    if speaker.startswith("silero:"):
        parts = speaker.split(":")
        if len(parts) >= 3:
            lang = parts[1] or lang
            speaker = parts[2]
    return "v4", lang, speaker


def synthesize(lang, speaker, text):
    engine, lang, speaker = _engine_of(lang, speaker)
    text = clean_text(text)
    if lang == "ru":
        text = expand_roman_numerals(text)
        text = expand_arabic_numerals(text)
    if not text:
        raise ValueError("empty")
    if engine == "v4":
        chosen = pick_speaker(lang, speaker)
        if not chosen:
            raise LookupError(lang)
    else:
        chosen = speaker
    if lang == "ru":
        pieces = accentize(text)
    else:
        pieces = [(text, False)]
    if not pieces:
        raise ValueError("empty")
    spoken = "\n".join(part for part, _flag in pieces)
    flags = [flag for _part, flag in pieces]
    if all(flags) and engine == "v5":
        stress_name = "silero5"
    elif all(flags) and engine == "kokoro":
        stress_name = "kokoro"
    elif all(flags):
        stress_name = "silero"
    elif any(flags):
        stress_name = "mixed"
    else:
        stress_name = "ruaccent"
    key = hashlib.sha256(f"{engine}|{lang}|{chosen}|{SAMPLE_RATE}|s6|{spoken}".encode("utf-8")).hexdigest()
    path = cache_file(key)
    if os.path.isfile(path) and os.path.getsize(path) > 44:
        return path, True
    if not slots.acquire(timeout=SLOT_WAIT_S):
        raise TimeoutError("queue")
    try:
        if os.path.isfile(path) and os.path.getsize(path) > 44:
            return path, True
        started = time.time()
        payload = render(lang, chosen, pieces, engine)
        tmp = path + ".part"
        with open(tmp, "wb") as handle:
            handle.write(payload)
        os.replace(tmp, path)
        trim_cache()
        print(
            f"synth lang={lang} speaker={chosen} chars={len(text)} parts={len(pieces)} ms={int((time.time()-started)*1000)} stress={stress_name} plus={spoken.count('+')} commas={spoken.count(',') + spoken.count(';') + spoken.count(':')}",
            flush=True,
        )
        return path, False
    finally:
        slots.release()


def voice_catalog():
    voices = []
    for speaker in ru_speakers:
        voices.append({
            "id": f"silero:ru:{speaker}",
            "lang": "ru",
            "name": RU_NAMES.get(speaker, speaker),
        })
    voices.append({"id": "silero5:ru:kseniya", "lang": "ru", "name": "Ксения"})
    voices.append({"id": "kokoro:ru:sveta", "lang": "ru", "name": "Света"})
    if en_speakers:
        count = len(en_speakers)
        indexes = sorted({0, count // 5, (2 * count) // 5, (3 * count) // 5, (4 * count) // 5, count - 1})
        seen = []
        for index in indexes:
            speaker = en_speakers[index]
            if speaker not in seen:
                seen.append(speaker)
        for number, speaker in enumerate(seen, 1):
            voices.append({
                "id": f"silero:en:{speaker}",
                "lang": "en",
                "name": f"Английский {number}",
            })
    return voices


def boot():
    global en_model, ru_speakers, en_speakers
    print("loading russian model", flush=True)
    first = load_model("v4_ru.pt")
    ru_speakers = [item for item in speakers_of(first) if item != "random"]
    ru_pool.put(first)
    try:
        second = load_model("v4_ru.pt")
        ru_pool.put(second)
        print("russian copies 2", flush=True)
    except Exception as exc:
        print("second russian copy skipped", exc, flush=True)
    print("ru speakers", ",".join(ru_speakers), flush=True)
    try:
        print("loading english model", flush=True)
        en_model = load_model("v3_en.pt")
        en_speakers = [item for item in speakers_of(en_model) if item != "random"]
        print("en speakers", len(en_speakers), flush=True)
    except Exception as exc:
        print("english model skipped", exc, flush=True)
    load_accent()
    global v5_model
    try:
        print("loading silero 5.5", flush=True)
        v5_model = load_model("v5_5_ru.pt")
        names = [item for item in speakers_of(v5_model) if item != "random"]
        print("silero 5.5 speakers", ",".join(names), flush=True)
    except Exception as exc:
        v5_model = None
        print("silero 5.5 skipped", exc, flush=True)
    try:
        print("loading kokoro sveta", flush=True)
        kokoro_engine.load_sveta()
    except Exception as exc:
        print("kokoro sveta skipped", exc, flush=True)
    if ru_speakers:
        try:
            synthesize("ru", ru_speakers[0], "Проверка голоса.")
            print("warmup ok", flush=True)
        except Exception as exc:
            print("warmup failed", exc, flush=True)
    if v5_model is not None:
        try:
            synthesize("ru", "silero5:ru:kseniya", "Проверка нового голоса.")
            print("silero 5.5 warmup ok", flush=True)
        except Exception as exc:
            print("silero 5.5 warmup failed", exc, flush=True)
    if kokoro_engine.ready():
        try:
            synthesize("ru", "kokoro:ru:sveta", "Проверка нового голоса.")
            print("kokoro warmup ok", flush=True)
        except Exception as exc:
            print("kokoro warmup failed", exc, flush=True)


from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        return

    def _json(self, code, payload):
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _file(self, path):
        with open(path, "rb") as handle:
            raw = handle.read()
        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "private, max-age=86400")
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/health":
            self._json(200, {
                "ok": True,
                "ru": bool(ru_speakers),
                "en": bool(en_speakers),
                "accent": accent is not None,
            })
            return
        if path == "/voices":
            self._json(200, {"ok": True, "voices": voice_catalog()})
            return
        self._json(404, {"ok": False, "error": "not found"})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if path != "/synthesize":
            self._json(404, {"ok": False, "error": "not found"})
            return
        length = int(self.headers.get("Content-Length") or "0")
        if length <= 0 or length > 32768:
            self._json(400, {"ok": False, "error": "bad body"})
            return
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            self._json(400, {"ok": False, "error": "bad json"})
            return
        text = body.get("text") if isinstance(body, dict) else ""
        lang = str((body or {}).get("lang") or "ru").split("-")[0].split("_")[0].lower()[:8]
        speaker = str((body or {}).get("speaker") or "")[:40]
        if speaker.startswith("silero:"):
            parts = speaker.split(":")
            if len(parts) >= 3:
                lang = parts[1] or lang
                speaker = parts[2]
        try:
            path, _hit = synthesize(lang, speaker, text)
        except ValueError:
            self._json(400, {"ok": False, "error": "empty"})
            return
        except LookupError:
            self._json(422, {"ok": False, "error": "unsupported language"})
            return
        except TimeoutError:
            self._json(429, {"ok": False, "error": "busy"})
            return
        except Exception as exc:
            print("synth failed", type(exc).__name__, exc, flush=True)
            self._json(500, {"ok": False, "error": "synth failed"})
            return
        try:
            self._file(path)
        except Exception as exc:
            print("send failed", exc, flush=True)


if __name__ == "__main__":
    boot()
    httpd = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"listening {HOST}:{PORT}", flush=True)
    httpd.serve_forever()
