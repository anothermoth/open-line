"""Free, local speech for the LiveKit worker, behind OpenAI-compatible endpoints.

  POST /v1/audio/transcriptions  multipart "file" (wav)  -> {"text": ...}   faster-whisper
  POST /v1/audio/speech          {"input", "voice"}      -> raw s16le mono  Kokoro-82M (default) or Piper, chunked

TTS engine: --tts kokoro (default; 24 kHz, kokoro-onnx on CPU) or --tts piper (22.05 kHz). Voice "auto" picks the
engine's English or Spanish agent voice from the text; an explicit voice name picks the engine by its name
(af_/am_/ef_/em_ = Kokoro, anything with a .onnx file in --voices = Piper). Responses carry x-sample-rate.
The worker uses a small streaming TTS client pointed at this server (and the OpenAI STT plugin for transcription).
Run:  python server.py --voices ./voices --kokoro-dir ./kokoro --port 8000
"""
import argparse, io, json, os, re, sys, threading, time, wave
import numpy as np
from email.parser import BytesParser
from email.policy import HTTP
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:
    from piper_tts import PiperVoice
except ImportError:
    try:
        from piper import PiperVoice
    except ImportError:
        PiperVoice = None
from faster_whisper import WhisperModel

ap = argparse.ArgumentParser()
ap.add_argument("--voices", default="./voices")
ap.add_argument("--default-voice", default="en_US-lessac-medium")
ap.add_argument("--whisper", default="tiny", help="multilingual tiny for speed; use base if accuracy slips. *.en is English only")
ap.add_argument("--es-voice", default="es_MX-ald-medium", help="Piper voice used for Spanish replies when the request voice is 'auto'")
ap.add_argument("--tts", default=os.environ.get("TTS_ENGINE", "kokoro"), choices=["kokoro", "piper"], help="engine used for voice 'auto'")
ap.add_argument("--kokoro-dir", default=os.environ.get("KOKORO_DIR", "./kokoro"), help="dir with kokoro-v1.0.onnx (or kokoro-v1.0.int8.onnx) and voices-v1.0.bin")
ap.add_argument("--kokoro-model", default=os.environ.get("KOKORO_MODEL", "kokoro-v1.0.onnx"))
ap.add_argument("--kokoro-en", default=os.environ.get("KOKORO_EN", "af_heart"), help="English agent voice")
ap.add_argument("--kokoro-es", default=os.environ.get("KOKORO_ES", "ef_dora"), help="Spanish agent voice")
ap.add_argument("--port", type=int, default=8000)
args = ap.parse_args()

whisper_tiny = WhisperModel("tiny", device="cpu", compute_type="int8")
whisper_base = WhisperModel("base", device="cpu", compute_type="int8")
# Spanish callers in a noisy room: base garbles English dish names ("auto-naipa peronigrande"); small gets them (+~0.5 s).
whisper_small = WhisperModel("small", device="cpu", compute_type="int8") if os.environ.get("WHISPER_SMALL_ES", "1") == "1" else None
whisper = whisper_tiny
voices = {}
def voice(name):
    name = name if os.path.exists(os.path.join(args.voices, f"{name}.onnx")) else args.default_voice
    if name not in voices:
        voices[name] = PiperVoice.load(os.path.join(args.voices, f"{name}.onnx"))
    return voices[name]

# Kokoro-82M (kokoro-onnx, CPU). One engine object for every voice; a lock keeps concurrent requests from fighting over the cores.
# English (US/UK) and Spanish voices, plus the French/Hindi/Italian/Portuguese voices used as accented English callers in the hard evals.
KOKORO_PREFIXES = ("af_", "am_", "bf_", "bm_", "ef_", "em_", "ff_", "hf_", "hm_", "if_", "im_", "pf_", "pm_")
kokoro = None
kokoro_lock = threading.Lock()
KOKORO_SR = 24000
if args.tts == "kokoro" or os.environ.get("KOKORO_LAZY") != "1":
    try:
        from kokoro_onnx import Kokoro
        _m = os.path.join(args.kokoro_dir, args.kokoro_model)
        if os.path.exists(_m): kokoro = Kokoro(_m, os.path.join(args.kokoro_dir, "voices-v1.0.bin"))
    except ImportError:
        pass
if args.tts == "kokoro" and kokoro is None:
    sys.exit("kokoro-onnx or its model files are missing (pip install kokoro-onnx; see README), or start with --tts piper")
if PiperVoice is not None and os.path.exists(os.path.join(args.voices, f"{args.default_voice}.onnx")):
    voice(args.default_voice)
    if os.path.exists(os.path.join(args.voices, f"{args.es_voice}.onnx")):
        voice(args.es_voice)

class Engine:
    """One resolved voice: how to synthesize a chunk of text and at what sample rate."""
    def __init__(self, name):
        self.name = name
        self.kokoro = name.startswith(KOKORO_PREFIXES)
        if self.kokoro:
            self.sr = KOKORO_SR; self.lang = "es" if name[0] == "e" else ("en-gb" if name[0] == "b" else "en-us")
        else:
            self.v = voice(name); self.sr = self.v.config.sample_rate
    def synth(self, text):
        """Yield s16le mono PCM chunks."""
        if self.kokoro:
            with kokoro_lock:
                x, _ = kokoro.create(speak_text(text, self.lang), voice=self.name, speed=1.0, lang=self.lang)
            yield (np.clip(x, -1, 1) * 32767).astype(np.int16).tobytes()
        else:
            for c in self.v.synthesize(text): yield c.audio_int16_bytes

def money_words(m, lang):
    d, c = m.group(1).replace(",", ""), m.group(2)
    if lang == "es": return f"{d} dólares" + (f" con {int(c)} centavos" if c and int(c) else "")
    return f"{d} dollars" + (f" and {int(c)} cents" if c and int(c) else "")

def speak_text(text, lang):
    """Small spoken-form fixes for Kokoro: prices and order numbers."""
    text = re.sub(r"\$(\d[\d,]*)(?:\.(\d{2}))?", lambda m: money_words(m, lang), text)
    text = re.sub(r"#\s*(\d+)", (r"número \1" if lang == "es" else r"number \1"), text)
    return text.replace("&", " and " if lang != "es" else " y ")

def resolve(name, text):
    """Voice request -> Engine. 'auto' follows --tts and the text's language."""
    es = looks_spanish(text)
    if name in ("auto", "", None):
        if args.tts == "kokoro": name = args.kokoro_es if es else args.kokoro_en
        else: name = args.es_voice if es else args.default_voice
    elif not name.startswith(KOKORO_PREFIXES) and not os.path.exists(os.path.join(args.voices, f"{name}.onnx")):
        name = args.kokoro_en if args.tts == "kokoro" else args.default_voice
    return get_engine(name)

engines = {}
def get_engine(name):
    if name not in engines: engines[name] = Engine(name)
    return engines[name]

ES_WORDS = {"el","la","los","las","un","una","unos","unas","de","con","y","para","por","que","es","en","su","le","hola","gracias","pedido","quiero","quisiera","grande","pequena","pequeña","si","sí","listo","algo","mas","más","aqui","aquí","favor","todo","eso","tu","ud","usted","enviamos","llamar","llamada","bienvenido"}
def looks_spanish(text):
    t = text.lower()
    if any(ch in t for ch in "¿¡ñáéíóúü"): return True
    return sum(w.strip(".,!?") in ES_WORDS for w in t.split()) >= 2

def wav_to_16k(data):
    """WAV bytes -> 16 kHz mono float32 (decoded here; avoids PyAV)."""
    with wave.open(io.BytesIO(data)) as w:
        sr, ch, raw = w.getframerate(), w.getnchannels(), w.readframes(w.getnframes())
    x = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if ch > 1: x = x.reshape(-1, ch).mean(axis=1)
    if sr != 16000: x = np.interp(np.arange(0, len(x), sr / 16000), np.arange(len(x)), x).astype(np.float32)
    # 150 ms of silence each side helps short utterances without adding a second of work for whisper
    pad = np.zeros(2400, np.float32)
    global last_level
    # Loudness of the louder half of the clip (the talker, not the gaps) before normalization: the near-field gate uses it.
    fr = x[: len(x) // 320 * 320].reshape(-1, 320); e = np.sqrt((fr ** 2).mean(axis=1)) if len(fr) else np.zeros(1)
    global last_floor
    se = np.sort(e)
    last_level = float(np.median(se[len(e) // 2:])) if len(e) else 0.0
    last_floor = float(np.median(se[: max(1, len(e) // 5)])) if len(e) else 0.0  # quietest fifth: the noise between words
    # Gate level: the loudest ~300 ms (15 frames), so a short "Yep." in a long noisy clip isn't diluted by the noise around it.
    global last_peak
    last_peak = float(np.median(se[-max(5, min(15, len(e) // 2)):])) if len(e) else 0.0
    return np.concatenate([pad, x * (0.5 / max(1e-3, float(np.abs(x).max()))), pad]).astype(np.float32)

SENT = re.compile(r"(?<=[.!?])\s+(?=[A-ZÁÉÍÓÚÜÑ¿¡])")
def sentences(text):
    text = (text or "").strip()
    parts = [p.strip() for p in SENT.split(text) if p.strip()]
    return parts or [text]

# (voice, text) -> pcm bytes. Fixed phrases (confirmations, "anything else") hit this after the first turn.
cache: dict[tuple[str, str], bytes] = {}
last_lang = "en"
call_lang: dict[str, str] = {}  # each call keeps its own language (short answers don't re-detect)
last_level = last_floor = last_peak = 0.0
ref_levels: dict[str, float] = {}
GATE = float(os.environ.get("NEAR_FIELD_GATE", "0.35"))  # -9 dB
CONFIRM_EN = "Yes, that's right. Yeah. No. That's all. Actually, make it a small."
CONFIRM_ES = "Sí, correcto. Sí. No. Eso es todo. Mejor que sea pequeña."

HEAD = re.compile(r"^([^,:;]{2,80}[,:;])\s+(.+)$", re.S)
FIRST_WORDS = int(os.environ.get("KOKORO_FIRST_WORDS", "5"))  # first audible chunk is about this long
BREAK_BEFORE = {"with", "and", "for", "of", "to", "or", "y", "con", "de", "para", "que", "o"}
def lead_split(piece):
    """Split off a short first chunk (~FIRST_WORDS words), preferably before a preposition/conjunction."""
    w = piece.split()
    if len(w) <= FIRST_WORDS + 1: return [piece]
    k = FIRST_WORDS
    for j in range(FIRST_WORDS + 1, FIRST_WORDS - 2, -1):  # prefer a natural break near the target
        if j < len(w) and w[j].lower() in BREAK_BEFORE: k = j; break
    return [" ".join(w[:k]), " ".join(w[k:])]

def chunks(text, kokoro_engine):
    """Sentences; for Kokoro the first sentence is also cut into a short first chunk (after its first clause, "Got it:",
    or after ~5 words) so the first audio is ready after a short synthesis instead of after the whole sentence.
    Short lead-ins are cached. Piper is fast enough to run sentence by sentence."""
    out = []
    for n, sent in enumerate(sentences(text)):
        if not (kokoro_engine and n == 0): out.append(sent); continue
        m = HEAD.match(sent)
        parts = [m.group(1), m.group(2)] if m and len(sent.split()) > 5 and len(m.group(2).split()) >= 2 else [sent]
        out += lead_split(parts[0]) + parts[1:]
    return out

def pcm(e, text):
    """Whole reply as one PCM blob, built from the same chunks (and the same chunk cache) the streaming path serves,
    so a re-render for a soundtrack is sample-identical to what was spoken live."""
    out = []
    for sent in chunks(text, e.kokoro):
        hit = cache.get((e.name, sent))
        if hit is None:
            hit = b"".join(e.synth(sent))
            if len(sent) < 240: cache[(e.name, sent)] = hit
        out.append(hit)
    return b"".join(out)

class H(BaseHTTPRequestHandler):
    def log_message(self, fmt, *a):
        sys.stderr.write("[voice-local] " + fmt % a + "\n")
    def _json(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self):
        self._json(200, {"ok": True, "tts": args.tts, "sampleRate": KOKORO_SR if args.tts == "kokoro" else get_engine(args.default_voice).sr,
                         "agentVoices": {"en": args.kokoro_en, "es": args.kokoro_es} if args.tts == "kokoro" else {"en": args.default_voice, "es": args.es_voice},
                         "voices": sorted(f[:-5] for f in os.listdir(args.voices) if f.endswith(".onnx")) if os.path.isdir(args.voices) else [], "cache": len(cache)})
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("content-length", 0)))
        t = time.perf_counter()
        if self.path.endswith("/audio/transcriptions"):
            msg = BytesParser(policy=HTTP).parsebytes(b"content-type: " + self.headers["content-type"].encode() + b"\r\n\r\n" + body)
            parts = {p.get_param("name", header="content-disposition"): p.get_payload(decode=True) for p in msg.iter_parts()}
            prompt = (parts.get("prompt") or b"").decode() or None  # menu words bias recognition ("Margherita")
            audio = wav_to_16k(parts["file"])
            level, noise_floor, peak = last_level, last_floor, last_peak
            t_dec = time.perf_counter()
            m_call = re.search(r"/call/([^/]+)/audio/transcriptions$", self.path)
            last_lang = call_lang.get(m_call.group(1) if m_call else "default", "en")
            lang = "en"
            if len(audio) <= 16000 * 1.8:
                lang = last_lang  # short clip: keep the call's language (see below); skips a ~200 ms detection pass
            elif not args.whisper.endswith(".en"):
                # Pick between English and Spanish only: whisper's open-set detection is flaky on 2-second clips.
                # Short follow-ups ("Eso es todo") often flip to English; stay with the previous language unless
                # the other one is clearly ahead.
                _, _, probs = whisper.detect_language(audio)
                pr = dict(probs)
                p_es, p_en = pr.get("es", 0), pr.get("en", 0)
                # Under ~1.8 s the detector is near chance ("Sí" -> English "See ya"), so those clips skip it and keep the
                # call's language; up to ~3.5 s ("No, mejor que sea pequeña") the other language needs a 3x lead to switch.
                k = 1.3 if len(audio) > 16000 * 3.5 else 3.0
                if p_es > p_en * k:
                    lang = "es"
                elif p_en > p_es * k:
                    lang = "en"
                else:
                    lang = last_lang if last_lang in ("en", "es") else ("es" if p_es > p_en else "en")
                call_lang[m_call.group(1) if m_call else "default"] = lang
            short = len(audio) < 16000 * 2.5
            # tiny invents tails on one-word answers ("Yeah, fun"); base is ~60 ms more on a short clip.
            t_det = time.perf_counter()
            # Noisy line: clean phone audio measures 50+ dB between the talker and the quietest frames; anything under ~30 dB has
            # a noise bed (chatter, road, kitchen). tiny falls apart there; base with a beam holds up better (+~200 ms).
            noisy = noise_floor > 0 and level / noise_floor < 31.6
            model = whisper_base if lang == "es" or short or noisy else whisper_tiny
            if lang == "es" and noisy and not short and whisper_small is not None: model = whisper_small
            # A per-language prompt with the short answers callers give at the read-back: whisper conditions on the
            # prompt's language and wording, so "Sí, correcto" stops coming back as "See you, correctal".
            # Menu words first, then the answers: whisper leans on the end of the prompt, and an all-Spanish prompt keeps it in Spanish.
            words = re.sub(r"^.*?(Menu|Menú):\s*", "", prompt or "")
            prompt = (f"Pedido de pizza. Menú: {words} " if lang == "es" else f"Pizza order. Menu: {words} ") * bool(words) + (CONFIRM_ES if lang == "es" else CONFIRM_EN)
            segs, _ = model.transcribe(audio, language=lang, beam_size=5 if short or noisy else 1, temperature=0.0,
                                         condition_on_previous_text=False, initial_prompt=prompt,
                                         vad_filter=False, without_timestamps=True)
            segs_l = list(segs)
            text = " ".join(s.text.strip() for s in segs_l).strip()
            sys.stderr.write(f"[voice-local] stt {1000*(time.perf_counter()-t):.0f} ms (lang {1000*(t_det-t_dec):.0f}, {'small' if model is whisper_small else 'base' if model is whisper_base else 'tiny'}{', noisy' if noisy else ''}) [{lang}] {len(audio)/16000:.1f}s snr~{20*np.log10(max(level,1e-6)/max(noise_floor,1e-6)):.0f}dB: {text[:100]!r}\n")
            # Near-field gate: speech much quieter than the caller (the next table, a radio) is somebody else, so it is not
            # a turn. Reference = loudest recent clip that produced text; resets after 20 s of no requests (a new call).
            # The worker puts the call in the URL (/v1/call/<room>/audio/transcriptions) so each call has its own reference.
            m = re.search(r"/call/([^/]+)/audio/transcriptions$", self.path)
            ck = m.group(1) if m else "default"
            ref = ref_levels.get(ck, 0.0)
            dropped, why = "", ""
            words = text.lower().split()
            if text and ref and peak < ref * GATE: dropped, why = text, f"level {peak:.4f} vs caller {ref:.4f}"
            elif any(sg.no_speech_prob > 0.8 and sg.avg_logprob < -1.0 for sg in segs_l): dropped, why = text, "no speech"
            # Whisper loops on noise ("use a camera to use a camera ...", "F W S S S ..."): not a caller turn.
            elif any(sg.compression_ratio > 2.4 for sg in segs_l) or (len(words) > 8 and len(set(words)) < 0.35 * len(words)): dropped, why = text, "repetition"
            if dropped: text = ""
            elif not text.strip(".?! "): text = ""
            if text: ref_levels[ck] = max(peak, ref * 0.9)
            if dropped: sys.stderr.write(f"[voice-local] gate: dropped {dropped[:80]!r} ({why})\n")
            # `languages` is what the LiveKit OpenAI STT plugin reads; the turn detector needs it.
            return self._json(200, {"text": text, "language": lang, "languages": [{"code": lang}]})
        if self.path.endswith("/audio/speech"):
            req = json.loads(body or b"{}")
            text = req.get("input", "") or ""
            e = resolve(req.get("voice", "auto"), text)
            name, sr = e.name, e.sr
            if req.get("response_format") == "wav":
                out = pcm(e, text)
                buf = io.BytesIO()
                with wave.open(buf, "wb") as w:
                    w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes(out)
                out = buf.getvalue()
                sys.stderr.write(f"[voice-local] tts {1000*(time.perf_counter()-t):.0f} ms, {len(out)} bytes wav\n")
                self.send_response(200); self.send_header("content-type", "audio/wav"); self.send_header("content-length", str(len(out))); self.end_headers(); self.wfile.write(out)
                return
            # Stream chunks (sentence by sentence, short lead-in first) so the worker can start playback on TTFB.
            self.send_response(200)
            self.send_header("content-type", "application/octet-stream")
            self.send_header("x-sample-rate", str(sr))
            self.send_header("x-tts-voice", name)
            self.send_header("x-tts-engine", "kokoro" if e.kokoro else "piper")
            self.end_headers()
            nbytes, first = 0, None
            for sent in chunks(text, e.kokoro):
                hit = cache.get((name, sent))
                if hit is not None:
                    self.wfile.write(hit); self.wfile.flush(); nbytes += len(hit)
                    if first is None: first = 1000*(time.perf_counter()-t)
                    continue
                buf = bytearray()
                for b in e.synth(sent):
                    buf += b; nbytes += len(b)
                    self.wfile.write(b); self.wfile.flush()
                    if first is None: first = 1000*(time.perf_counter()-t)
                if len(sent) < 240: cache[(name, sent)] = bytes(buf)
            sys.stderr.write(f"[voice-local] tts ttfb {first or 0:.0f} ms, total {1000*(time.perf_counter()-t):.0f} ms, {nbytes} bytes voice={name} engine={'kokoro' if e.kokoro else 'piper'}\n")
            return
        self._json(404, {"error": "not found"})

# Keep the model warm so the first real turn isn't a cold start.
_ = list(whisper_tiny.transcribe(np.zeros(8000, np.float32), language="en", beam_size=1, without_timestamps=True)[0])
_ = list(whisper_base.transcribe(np.zeros(8000, np.float32), language="es", beam_size=1, without_timestamps=True)[0])
# Lead-ins and fillers the agent says on almost every call; cached so they play with no synthesis wait.
WARM = {"en": ["Okay.", "Sure,", "No problem,", "Anything else?", "Sound right?", "You're all set!", "Mm-hm, one sec.", "Sorry, I didn't catch that.", "What can I get you?", "Sure, one sec, I'm connecting you with someone."],
        "es": ["Perfecto,", "Sin problema,", "¿Algo más?", "¿Está bien?", "¡Listo!", "Sí, un momento.", "Perdón, no le escuché bien.", "¿Qué le preparo?", "De acuerdo."]}
for lang, phrases in WARM.items():
    e = resolve("auto", phrases[-1] if lang == "es" else "Okay.")
    for ph in phrases: pcm(e, ph)

_d = resolve("auto", "Okay.")
print(f"voice-local on :{args.port} (whisper tiny/en + base/es, tts {args.tts}: {resolve('auto','Okay.').name} / {resolve('auto','Hola, gracias por llamar.').name} @ {_d.sr} Hz, stream+cache)", flush=True)
ThreadingHTTPServer(("127.0.0.1", args.port), H).serve_forever()
