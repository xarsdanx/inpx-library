"""Download Silero weights and warm the RUAccent cache during image build."""
import os
import sys
import urllib.request

DEST = "/opt/tts-models"
os.makedirs(DEST, exist_ok=True)

FILES = {
    "v4_ru.pt": "https://models.silero.ai/models/tts/ru/v4_ru.pt",
    "v3_en.pt": "https://models.silero.ai/models/tts/en/v3_en.pt",
}

for name, url in FILES.items():
    path = os.path.join(DEST, name)
    print("GET", url, flush=True)
    urllib.request.urlretrieve(url, path)
    size = os.path.getsize(path)
    print(name, size, flush=True)
    if size < 100_000:
        print("model too small", name, file=sys.stderr)
        sys.exit(1)

try:
    from ruaccent import RUAccent

    accent = RUAccent()
    loaded = False
    for size in ("turbo3", "turbo2", "turbo", "tiny"):
        try:
            accent.load(omograph_model_size=size, use_dictionary=True)
            sample = accent.process_all("На двери висел большой замок.")
            print("accent", size, sample, flush=True)
            loaded = True
            break
        except Exception as exc:
            print("accent fail", size, type(exc).__name__, exc, flush=True)
    if not loaded:
        print("accent unavailable, Silero will stress Russian itself", flush=True)
except Exception as exc:
    print("accent import failed", type(exc).__name__, exc, flush=True)
