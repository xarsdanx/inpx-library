#!/usr/bin/env python3
"""Patch the library container: download menu stacking, TTS route, reader player."""
import pathlib
import subprocess

ROOT = pathlib.Path("/tmp/book-tts")
SNIPPET = (ROOT / "reader-snippet.js").read_text(encoding="utf-8")
if not SNIPPET.endswith("\n"):
    SNIPPET += "\n"


def run(args):
    subprocess.check_call(args)


def pull(container_path, host_path):
    run(["docker", "cp", f"inpx-library:{container_path}", str(host_path)])


def read_text(path):
    return pathlib.Path(path).read_text(encoding="utf-8").replace("\r\n", "\n")


def push(host_path, container_path):
    name = pathlib.Path(host_path).name
    run(["docker", "cp", str(host_path), f"inpx-library:/tmp/{name}"])
    run(["docker", "exec", "inpx-library", "sh", "-c", f"cat /tmp/{name} > {container_path}"])


def patch_styles():
    host = pathlib.Path("/tmp/styles.css")
    pull("/app/public/styles.css", host)
    text = read_text(host)
    marker = ".book-detail-shell:has(.download-menu[open])"
    if marker not in text:
        text += (
            "\n/* Book-page format menu paints above the series covers. */\n"
            ".book-detail-shell:has(.download-menu[open]) {\n"
            "  position: relative;\n"
            "  z-index: 30;\n"
            "}\n"
        )
        host.write_text(text, encoding="utf-8")
        push(host, "/app/public/styles.css")
        print("styles.css patched")
    else:
        print("styles.css already patched")


def patch_reader_css():
    host = pathlib.Path("/tmp/reader.css")
    pull("/app/public/reader.css", host)
    text = read_text(host)
    if ".reader-tts-wait" not in text:
        text += (
            "\n.reader-tts-wait{\n"
            "  font-size:13px;font-weight:600;line-height:1.2;\n"
            "  color:var(--r-fg);max-width:46vw;\n"
            "}\n"
            ".reader-tts-wait[hidden]{display:none}\n"
            ".reader-tts-dock.is-waiting .reader-tts-dock-main{opacity:.85}\n"
        )
        host.write_text(text, encoding="utf-8")
        push(host, "/app/public/reader.css")
        print("reader.css patched")
    else:
        print("reader.css already patched")


def patch_reader_js():
    host = pathlib.Path("/tmp/reader.js")
    pull("/app/public/reader.js", host)
    text = read_text(host)
    if "function fetchTtsBlob(" in text:
        print("reader.js already patched")
        return
    decls = (
        "  let ttsSpeakToken = 0;\n"
        "  let ttsAudio = null;\n"
        "  let ttsAudioUrl = '';\n"
        "  let ttsNetAbort = null;\n"
        "  let ttsServerVoices = null;\n"
        "  let ttsServerDown = false;\n"
        "  const ttsBlobCache = new Map();\n"
    )
    old_decl = "  let ttsSpeakToken = 0;\n"
    if old_decl not in text:
        raise SystemExit("ttsSpeakToken anchor missing")
    text = text.replace(old_decl, decls, 1)
    start = text.find("  function populateTtsVoiceList() {")
    end = text.find("  function clearTtsStopLongPressTimer() {")
    if start < 0 or end < 0 or end <= start:
        raise SystemExit(f"reader anchors missing {start} {end}")
    text = text[:start] + SNIPPET + "\n" + text[end:]
    old_rate = (
        "        if (ttsRateVal) ttsRateVal.textContent = Number(S.ttsRate).toFixed(2);\n"
        "        saveSettings();"
    )
    new_rate = (
        "        if (ttsRateVal) ttsRateVal.textContent = Number(S.ttsRate).toFixed(2);\n"
        "        if (ttsAudio) ttsAudio.playbackRate = (Number.isFinite(Number(S.ttsRate)) ? Math.min(2, Math.max(0.5, Number(S.ttsRate))) : 1);\n"
        "        saveSettings();"
    )
    if old_rate not in text:
        raise SystemExit("rate slider anchor missing")
    text = text.replace(old_rate, new_rate, 1)
    old_voices = "    if (window.speechSynthesis) {\n      speechSynthesis.addEventListener('voiceschanged', () => {"
    new_voices = "    void populateTtsVoiceList();\n    if (window.speechSynthesis) {\n      speechSynthesis.addEventListener('voiceschanged', () => {"
    if old_voices not in text:
        raise SystemExit("voiceschanged anchor missing")
    text = text.replace(old_voices, new_voices, 1)
    host.write_text(text, encoding="utf-8", newline="\n")
    push(host, "/app/public/reader.js")
    print("reader.js patched")


def patch_locales():
    host = pathlib.Path("/tmp/locale-bundles.js")
    pull("/app/src/locale-bundles.js", host)
    text = read_text(host)
    if "reader.ttsPreparing" in text:
        print("locales already patched")
        return
    ru_old = "  'reader.ttsVoiceDefault': 'По умолчанию (системный)',"
    ru_new = (
        "  'reader.ttsVoiceDefault': 'По умолчанию',\n"
        "  'reader.ttsPreparing': 'Готовим фразу…',\n"
        "  'reader.ttsVoiceBrowser': 'Голос телефона',\n"
        "  'reader.ttsFallback': 'Серверная озвучка недоступна, включён голос телефона',"
    )
    en_old = "  'reader.ttsVoiceDefault': 'Default (system)',"
    en_new = (
        "  'reader.ttsVoiceDefault': 'Default',\n"
        "  'reader.ttsPreparing': 'Preparing the phrase…',\n"
        "  'reader.ttsVoiceBrowser': 'Phone voice',\n"
        "  'reader.ttsFallback': 'Server voice is unavailable, using the phone voice',"
    )
    if ru_old not in text or en_old not in text:
        raise SystemExit("locale anchors missing")
    text = text.replace(ru_old, ru_new, 1).replace(en_old, en_new, 1)
    host.write_text(text, encoding="utf-8", newline="\n")
    push(host, "/app/src/locale-bundles.js")
    print("locales patched")


ROUTE = r'''
  const TTS_UPSTREAM = process.env.TTS_URL || 'http://book-tts:8095';
  const ttsHits = new Map();

  function ttsRateOk(ip) {
    const now = Date.now();
    const fresh = (ttsHits.get(ip) || []).filter((stamp) => now - stamp < 60000);
    if (fresh.length >= 80) {
      ttsHits.set(ip, fresh);
      return false;
    }
    fresh.push(now);
    ttsHits.set(ip, fresh);
    return true;
  }

  app.get('/api/tts/voices', asyncHandler(async (_req, res) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
      const upstream = await fetch(TTS_UPSTREAM + '/voices', { signal: ctrl.signal });
      const data = await upstream.json();
      res.json({ ok: true, voices: Array.isArray(data.voices) ? data.voices : [] });
    } catch {
      res.json({ ok: false, voices: [] });
    } finally {
      clearTimeout(timer);
    }
  }));

  app.post('/api/tts', asyncHandler(async (req, res) => {
    if (!ttsRateOk(req.ip || 'local')) {
      return res.status(429).json({ ok: false, error: 'busy' });
    }
    const text = String(req.body?.text || '').replace(/\s+/g, ' ').trim();
    const lang = String(req.body?.lang || 'ru').slice(0, 12);
    const speaker = String(req.body?.speaker || '').slice(0, 40);
    if (!text || text.length > 800) {
      return res.status(400).json({ ok: false, error: 'bad text' });
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 90000);
    try {
      const upstream = await fetch(TTS_UPSTREAM + '/synthesize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, lang, speaker }),
        signal: ctrl.signal,
      });
      if (!upstream.ok) {
        const errText = await upstream.text();
        res.status(upstream.status);
        res.type('application/json');
        return res.send(errText || '{"ok":false}');
      }
      const buf = Buffer.from(await upstream.arrayBuffer());
      res.setHeader('Content-Type', upstream.headers.get('content-type') || 'audio/wav');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.send(buf);
    } catch {
      res.status(503).json({ ok: false, error: 'tts unavailable' });
    } finally {
      clearTimeout(timer);
    }
  }));
'''


def patch_routes():
    host = pathlib.Path("/tmp/reader-routes.js")
    pull("/app/src/routes/reader.js", host)
    text = read_text(host)
    if "/api/tts" in text:
        print("routes already patched")
        return
    anchor = """  app.delete('/api/reading-history/:bookId', requireApiAuth, asyncHandler(async (req, res) => {
    deleteReadingHistoryEntry(req.user.username, String(req.params.bookId));
    invalidateUserPageCaches(req.user.username);
    clearPageDataCache();
    res.json({ ok: true });
  }));
}
"""
    if anchor not in text:
        raise SystemExit("route anchor missing")
    text = text.replace(anchor, anchor[:-2] + ROUTE + "\n}\n", 1)
    host.write_text(text, encoding="utf-8", newline="\n")
    push(host, "/app/src/routes/reader.js")
    print("routes patched")


def patch_library_template():
    path = pathlib.Path("/home/yunohost.app/inpx-library/patches/src/templates/library.js")
    text = read_text(path)
    text2 = text.replace("/reader.css?v=20260926d", "/reader.css?v=20260926f")
    text2 = text2.replace("/reader.js?v=20260926e", "/reader.js?v=20260926f")
    if text2 == text:
        if "20260926f" in text:
            print("library template already bumped")
            return
        raise SystemExit("reader asset query not found")
    path.write_text(text2, encoding="utf-8", newline="\n")
    print("library template bumped")


def main():
    patch_styles()
    patch_reader_css()
    patch_locales()
    patch_routes()
    patch_reader_js()
    patch_library_template()
    run(["docker", "exec", "inpx-library", "node", "--check", "/app/public/reader.js"])
    run(["docker", "exec", "inpx-library", "node", "--check", "/app/src/routes/reader.js"])
    run(["docker", "exec", "inpx-library", "node", "--check", "/app/src/locale-bundles.js"])
    print("syntax ok")


if __name__ == "__main__":
    main()
