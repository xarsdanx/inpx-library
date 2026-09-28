"""Kokoro voices for the library reader.

Russian uses the kokoro-ru checkpoint and its RUAccent phonemizer.
English and the other languages share the official Kokoro-82M model.
"""
import os
import re
import sys
import threading

import numpy as np
import prosody
import torch

ROOT = os.environ.get("KOKORO_RU_DIR", "/opt/tts-models/kokoro-ru")
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

RU_VOICES = {
    "sveta": "Света",
    "masha": "Маша",
    "dima": "Дима",
}
EN_VOICES = {
    "af_heart": "Американский женский",
    "am_michael": "Американский мужской",
    "bf_emma": "Британский женский",
    "bm_george": "Британский мужской",
}
OTHER_VOICES = {
    "es": {"ef_dora": "Испанский женский", "em_alex": "Испанский мужской"},
    "fr": {"ff_siwis": "Французский женский"},
    "hi": {"hf_alpha": "Хинди женский", "hm_omega": "Хинди мужской"},
    "it": {"if_sara": "Итальянский женский", "im_nicola": "Итальянский мужской"},
    "pt": {"pf_dora": "Португальский женский", "pm_alex": "Португальский мужской"},
}
LANG_CODE = {
    "en": "a",
    "es": "e",
    "fr": "f",
    "hi": "h",
    "it": "i",
    "pt": "p",
}

_PALATE_NEAR = re.compile(
    "болит|рот|полост|тв[ёе]рд|мягк|язык|челюст|слизист|гортан|н[её]бн",
    re.IGNORECASE,
)
_NEBO_FORM = re.compile(r"неб(?:о|а|у|ом|е)", re.IGNORECASE)
_NEBO_YO = re.compile(r"(н)\+?ёб(о|а|у|ом|е)\b", re.IGNORECASE)
_EXPLICIT_NEBO_YO = re.compile(r"нёб(?:о|а|у|ом|е)\b", re.IGNORECASE)

_lock = threading.Lock()
_g2p = None
_ru_base = None
_ru_dima = None
_packs = {}
_pipes = {}
_ready = False


def ready():
    return _ready


def voices_for(lang):
    if lang == "ru":
        return list(RU_VOICES)
    if lang == "en":
        return list(EN_VOICES)
    return list(OTHER_VOICES.get(lang, {}))


def catalog():
    rows = []
    for speaker, name in RU_VOICES.items():
        rows.append({"id": f"kokoro:ru:{speaker}", "lang": "ru", "name": name})
    for speaker, name in EN_VOICES.items():
        rows.append({"id": f"kokoro:en:{speaker}", "lang": "en", "name": name})
    for lang, mapping in OTHER_VOICES.items():
        for speaker, name in mapping.items():
            rows.append({"id": f"kokoro:{lang}:{speaker}", "lang": lang, "name": name})
    return rows


def _pipe_code(lang, speaker):
    if lang == "en" and str(speaker).startswith("b"):
        return "b"
    return LANG_CODE[lang]


def load():
    global _g2p, _ru_base, _ru_dima, _ready
    from kokoro import KModel, KPipeline
    from ru_g2p import RuG2P

    config = os.path.join(ROOT, "config.json")
    print("loading kokoro russian", flush=True)
    last = None
    for size in ("turbo3.1", "turbo3", "turbo2"):
        try:
            _g2p = RuG2P(omograph_model_size=size)
            print("kokoro accent", size, flush=True)
            break
        except Exception as exc:
            last = exc
            print("kokoro accent skip", size, type(exc).__name__, exc, flush=True)
    if _g2p is None:
        raise RuntimeError("russian phonemizer failed") from last
    _ru_base = KModel(
        repo_id="zaakirio/kokoro-ru",
        config=config,
        model=os.path.join(ROOT, "kokoro-ru-v2-base.pth"),
    ).eval()
    _ru_dima = KModel(
        repo_id="zaakirio/kokoro-ru",
        config=config,
        model=os.path.join(ROOT, "kokoro-ru-v2-dima.pth"),
    ).eval()
    for name in RU_VOICES:
        _packs[name] = torch.load(
            os.path.join(ROOT, "voices", f"{name}.pt"),
            map_location="cpu",
            weights_only=False,
        )
    print("loading kokoro multilingual", flush=True)
    shared = KModel(repo_id="hexgrad/Kokoro-82M").eval()
    for code in ("a", "b", "e", "f", "h", "i", "p"):
        _pipes[code] = KPipeline(lang_code=code, model=shared, device="cpu")
    for speaker in list(EN_VOICES) + [name for group in OTHER_VOICES.values() for name in group]:
        code = "b" if speaker.startswith("b") else speaker[0]
        _pipes[code].load_voice(speaker)
    _ready = True
    print("kokoro ready", flush=True)


def load_sveta():
    """Load only Sveta. Dima and the multilingual Kokoro model stay unloaded."""
    global _g2p, _ru_base, _ready
    if _ready and _ru_base is not None and "sveta" in _packs:
        return
    from kokoro import KModel
    from ru_g2p import RuG2P

    config = os.path.join(ROOT, "config.json")
    print("loading kokoro sveta", flush=True)
    last = None
    if _g2p is None:
        for size in ("turbo3", "turbo2", "turbo3.1"):
            try:
                _g2p = RuG2P(omograph_model_size=size)
                print("kokoro accent", size, flush=True)
                break
            except Exception as exc:
                last = exc
                print("kokoro accent skip", size, type(exc).__name__, exc, flush=True)
        if _g2p is None:
            raise RuntimeError("russian phonemizer failed") from last
    if _ru_base is None:
        _ru_base = KModel(
            repo_id="zaakirio/kokoro-ru",
            config=config,
            model=os.path.join(ROOT, "kokoro-ru-v2-base.pth"),
        ).eval()
    if "sveta" not in _packs:
        _packs["sveta"] = torch.load(
            os.path.join(ROOT, "voices", "sveta.pt"),
            map_location="cpu",
            weights_only=False,
        )
    _ready = True
    print("kokoro sveta ready", flush=True)


def _trim_silence(audio, rate=24000, thresh=0.02, lead_ms=25, tail_ms=90):
    audio = np.asarray(audio, dtype=np.float32).reshape(-1)
    frame = max(1, int(rate * 0.01))
    if audio.size < frame:
        return audio
    usable = (len(audio) // frame) * frame
    loud = np.max(np.abs(audio[:usable]).reshape(-1, frame), axis=1)
    hits = np.flatnonzero(loud >= thresh)
    if hits.size == 0:
        return audio
    start = max(0, int(hits[0]) * frame - int(rate * lead_ms / 1000))
    end = min(len(audio), int(hits[-1]) * frame + frame + int(rate * tail_ms / 1000))
    return audio[start:end]


def _sentences(text):
    parts = re.split(r"(?<=[.!?…])\s+", str(text or "").strip())
    return [part.strip() for part in parts if part and part.strip()]


def _phrase_groups(text, limit=360):
    """Several sentences in one model pass. A single short sentence is slower than its own audio, so the reader waits between them."""
    sentences = _sentences(text)
    if not sentences:
        stripped = str(text or "").strip()
        return [stripped] if stripped else []
    groups = []
    buf = ""
    for sentence in sentences:
        if buf and len(buf) + 1 + len(sentence) > limit:
            groups.append(buf)
            buf = sentence
        else:
            buf = (buf + " " + sentence).strip()
    if buf:
        groups.append(buf)
    return groups


def _sky_nebo(original, marked):
    if not marked or _EXPLICIT_NEBO_YO.search(original or ""):
        return marked
    words = re.findall(r"[0-9A-Za-z\u0400-\u04FF]+", original or "")
    sky = False
    palate = False
    for index, word in enumerate(words):
        if not _NEBO_FORM.fullmatch(word):
            continue
        window = " ".join(words[max(0, index - 4):index + 5])
        if _PALATE_NEAR.search(window):
            palate = True
        else:
            sky = True
    if not sky or palate:
        return marked

    def repl(match):
        first = match.group(1)
        letter = "Н" if first.isupper() else "н"
        return letter + "+еб" + match.group(2)

    return _NEBO_YO.sub(repl, marked)


_SOFT_L_NEXT = set("\u044c\u0435\u0451\u044e\u044f\u0438")
_PALATAL = "\u02b2"


def _l_is_soft(text):
    letters = [ch for ch in str(text or "").lower() if ("\u0430" <= ch <= "\u044f") or ch == "\u0451"]
    flags = []
    for index, ch in enumerate(letters):
        if ch != "\u043b":
            continue
        nxt = letters[index + 1] if index + 1 < len(letters) else ""
        flags.append(nxt in _SOFT_L_NEXT)
    return flags


def _apply_soft_l(text, ipa):
    flags = _l_is_soft(text)
    if not flags or "l" not in ipa:
        return ipa
    chars = list(ipa)
    out = []
    seen = 0
    index = 0
    while index < len(chars):
        ch = chars[index]
        if ch == "l" and seen < len(flags):
            out.append("l")
            has_soft = index + 1 < len(chars) and chars[index + 1] == _PALATAL
            if flags[seen]:
                out.append(_PALATAL)
            if has_soft:
                index += 1
            seen += 1
        else:
            out.append(ch)
        index += 1
    return "".join(out)


# Consonants a soft sign (or е ё ю я и) actually palatalizes. ж ш ц stay hard.
_SOFT_IPA = {
    "\u0431": ("b",),
    "\u043f": ("p",),
    "\u0432": ("v", "f"),
    "\u0444": ("f",),
    "\u043c": ("m",),
    "\u043d": ("n",),
    "\u0434": ("d", "t"),
    "\u0442": ("t",),
    "\u0437": ("z", "s", "\u0292"),
    "\u0441": ("s",),
    "\u043b": ("l",),
    "\u0440": ("r",),
    "\u0433": ("\u0261", "g", "k"),
    "\u043a": ("k",),
    "\u0445": ("x",),
}
_CYR_VOWELS = set("\u0430\u0435\u0451\u0438\u043e\u0443\u044b\u044d\u044e\u044f")
_IPA_VOWELS = set("aeiouy\u0251\u0250\u0259\u026a\u0268\u025b\u028c\u028a\u0254")
_SOFT_NEXT = set("\u044c\u0435\u0451\u044e\u044f\u0438")
_HARD_SIGN = "\u044a"
_SOFT_SIGN = "\u044c"
_CYR_WORD = re.compile(r"[\u0430-\u044f\u0451]+", re.IGNORECASE)


def _cyr_letters(text):
    return [ch for ch in str(text or "").lower() if ("\u0430" <= ch <= "\u044f") or ch == "\u0451"]


def _palatal_word(word, ipa):
    letters = _cyr_letters(word)
    flags = []
    for index, ch in enumerate(letters):
        options = _SOFT_IPA.get(ch)
        if not options:
            continue
        nxt = letters[index + 1] if index + 1 < len(letters) else ""
        soft = nxt != _HARD_SIGN and nxt in _SOFT_NEXT
        flags.append((options, soft))
    chars = list(ipa)
    out = []
    seen = 0
    index = 0
    while index < len(chars):
        ch = chars[index]
        if seen < len(flags) and ch in flags[seen][0]:
            out.append(ch)
            has_soft = index + 1 < len(chars) and chars[index + 1] == _PALATAL
            if flags[seen][1]:
                out.append(_PALATAL)
            if has_soft:
                index += 1
            seen += 1
        else:
            out.append(ch)
        index += 1
    ipa = "".join(out)
    if letters and letters[-1] == _SOFT_SIGN and ipa and ipa[-1] in "\u026a\u0259":
        spell = sum(1 for ch in letters if ch in _CYR_VOWELS)
        heard = sum(1 for ch in ipa if ch in _IPA_VOWELS)
        if heard > spell:
            ipa = ipa[:-1]
    return ipa


def _apply_palatal(text, ipa):
    words = [item.group(0) for item in _CYR_WORD.finditer(str(text or "").lower())]
    parts = str(ipa or "").split(" ")
    if words and len(words) == len(parts):
        return " ".join(_palatal_word(word, part) for word, part in zip(words, parts))
    return _palatal_word(text, ipa)


def _velarize(seg, rate=24000):
    seg = np.asarray(seg, dtype=np.float32)
    if seg.size < 64:
        return seg
    spec = np.fft.rfft(seg)
    freqs = np.fft.rfftfreq(seg.size, 1.0 / rate)
    spec = spec * np.where(freqs > 1150, 0.22, 1.0)
    out = np.fft.irfft(spec, n=seg.size).astype(np.float32)
    fade = min(36, seg.size // 6)
    if fade > 1:
        ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
        out[:fade] = seg[:fade] * (1.0 - ramp) + out[:fade] * ramp
        out[-fade:] = seg[-fade:] * ramp + out[-fade:] * (1.0 - ramp)
    return out


def _darken_hard_l(audio, ipa, pred_dur, rate=24000):
    phones = ["<bos>"] + list(ipa) + ["<eos>"]
    durs = [int(x) for x in np.asarray(pred_dur).reshape(-1)]
    if len(durs) != len(phones):
        return audio
    audio = np.array(audio, dtype=np.float32, copy=True)
    pos = 0
    for index, (phone, dur) in enumerate(zip(phones, durs)):
        width = max(0, dur) * 600
        nxt = phones[index + 1] if index + 1 < len(phones) else ""
        if phone == "l" and nxt != _PALATAL and width >= 80:
            start = min(len(audio), pos)
            stop = min(len(audio), pos + width)
            if stop - start >= 64:
                audio[start:stop] = _velarize(audio[start:stop], rate)
        pos += width
    return audio


_STRESS = "\u02c8"
_OPEN_A = set("\u0251a")


def _lengthen_stress(ipa):
    """The stress mark is its own short phone, so the stressed vowel stays too brief and a later full vowel sounds stressed. Repeat the stressed vowel once."""
    chars = list(str(ipa or ""))
    extra = []
    for index, ch in enumerate(chars):
        if ch != _STRESS:
            continue
        vowel = index + 1
        while vowel < len(chars) and chars[vowel] in ("j", _PALATAL) and vowel <= index + 2:
            vowel += 1
        if vowel >= len(chars) or chars[vowel] not in _IPA_VOWELS:
            continue
        if vowel + 1 < len(chars) and chars[vowel + 1] == chars[vowel]:
            continue
        extra.append(vowel)
    if not extra:
        return ipa
    built = []
    for index, ch in enumerate(chars):
        built.append(ch)
        if index in extra:
            built.append(ch)
    return "".join(built)


def _lengthen_a_before_u(ipa):
    return _lengthen_stress(ipa)


def _ru_phrase(speaker, text):
    # Плюс уже поставил общий словарь. Повторный разбор сдвигает ударение.
    if "+" in str(text or ""):
        marked = text
    else:
        marked = _g2p._accent.process_all(text)
        marked = _sky_nebo(text, marked)
    ipa, _oov = _g2p.phonemize_accented(marked)
    ipa = "".join(ch for ch in ipa if ch in _g2p.vocab or ch == " ")
    ipa = " ".join(ipa.split())
    ipa = _apply_palatal(text, ipa)
    ipa = _lengthen_stress(ipa)
    if len(ipa) < 2:
        return None
    if len(ipa) > 500:
        ipa = ipa[:500].rsplit(" ", 1)[0]
    model = _ru_dima if speaker == "dima" else _ru_base
    pack = _packs[speaker]
    output = model(ipa, pack[len(ipa) - 1], 1.0, return_output=True)
    audio = output.audio.detach().cpu().numpy().astype(np.float32).reshape(-1)
    if output.pred_dur is not None:
        audio = _darken_hard_l(audio, ipa, output.pred_dur)
    return audio


def _other_phrase(lang, speaker, text):
    pipe = _pipes[_pipe_code(lang, speaker)]
    pieces = []
    for result in pipe(text, voice=speaker, speed=1.0):
        output = result.output
        if output is None or output.audio is None:
            continue
        pieces.append(output.audio.detach().cpu().numpy().astype(np.float32).reshape(-1))
    if not pieces:
        return None
    return np.concatenate(pieces)


def synthesize(lang, speaker, text):
    if not _ready:
        raise RuntimeError("kokoro not loaded")
    sentences = _phrase_groups(text) or [str(text or "").strip()]
    gap = np.zeros(int(24000 * 0.04), dtype=np.float32)
    pieces = []
    with _lock:
        with torch.no_grad():
            for sentence in sentences:
                if lang == "ru":
                    audio = _ru_phrase(speaker, sentence)
                elif lang in LANG_CODE:
                    audio = _other_phrase(lang, speaker, sentence)
                else:
                    raise LookupError(lang)
                if audio is None or audio.size < 100:
                    continue
                audio = _trim_silence(prosody.shape_comma_intonation(audio, sentence, 24000))
                if audio.size < 100:
                    continue
                if pieces:
                    pieces.append(gap)
                pieces.append(audio)
    if not pieces:
        raise RuntimeError("empty audio")
    return np.concatenate(pieces)
