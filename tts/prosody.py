"""Comma and colon intonation on top of the model's own sentence fall."""
import numpy as np

_VOWELS = set("аеёиоуыэюяaeiouy")


def _comma_spots(text):
    spots = []
    vowels = 0
    for ch in str(text or "").lower():
        if ch in _VOWELS:
            vowels += 1
        elif ch in ",;:" and vowels:
            spots.append(vowels)
    return spots, vowels


def _lift_tail(window, semitones=2.0):
    """Raise the pitch of the ending and keep the same length."""
    window = np.asarray(window, dtype=np.float32)
    n = window.size
    if n < 8:
        return window
    alpha = 2.0 ** (semitones / 12.0)
    idx = np.arange(0, n, alpha)
    if idx.size < 8:
        return window
    short = np.interp(idx, np.arange(n), window).astype(np.float32)
    out = window.copy()
    dst = n - short.size
    fade = min(short.size, max(8, short.size // 3))
    ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
    out[dst:dst + fade] = out[dst:dst + fade] * (1.0 - ramp) + short[:fade] * ramp
    out[dst + fade:] = short[fade:]
    peak = float(np.max(np.abs(window))) + 1e-6
    new_peak = float(np.max(np.abs(out)))
    if new_peak > peak * 1.05:
        out *= peak / new_peak
    return out


def shape_comma_intonation(audio, text, rate=24000):
    """Lift the voice into a comma, semicolon, or colon. Periods stay with the model."""
    spots, total = _comma_spots(text)
    samples = np.asarray(audio, dtype=np.float32).reshape(-1)
    if not spots or total < 2 or samples.size < int(rate * 0.2):
        return samples
    frame = max(1, int(rate * 0.01))
    count = len(samples) // frame
    if count < 8:
        return samples
    energy = np.max(np.abs(samples[:count * frame]).reshape(count, frame), axis=1)
    loud = np.flatnonzero(energy >= 0.02)
    if loud.size < 4:
        return samples
    start = int(loud[0]) * frame
    end = min(len(samples), int(loud[-1]) * frame + frame)
    span = end - start
    if span < int(rate * 0.16):
        return samples
    out = samples.copy()
    win = int(rate * 0.20)
    previous = start
    for vowel_at in spots:
        center = start + int((vowel_at / total) * span)
        begin = max(previous, center - win)
        stop = min(end, center + int(rate * 0.03))
        if stop - begin < int(rate * 0.08):
            continue
        out[begin:stop] = _lift_tail(out[begin:stop])
        previous = stop
    return out
