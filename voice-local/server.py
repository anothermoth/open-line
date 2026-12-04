"""Free, local speech for the LiveKit worker, behind OpenAI-compatible endpoints.

  POST /v1/audio/transcriptions  multipart "file" (wav)  -> {"text": ...}   faster-whisper
  POST /v1/audio/speech          {"input", "voice"}      -> raw s16le mono  Piper (chunked)

The worker uses a small streaming Piper TTS pointed at this server (and the OpenAI STT
plugin for transcription). Run:  python server.py --voices ./voices --port 8000
"""
import argparse, io, json, os, re, sys, time, wave
import numpy as np
from email.parser import BytesParser
from email.policy import HTTP
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:
    from piper_tts import PiperVoice
except ImportError:
    from piper import PiperVoice
from faster_whisper import WhisperModel

ap = argparse.ArgumentParser()
ap.add_argument("--voices", default="./voices")
ap.add_argument("--default-voice", default="en_US-lessac-medium")
ap.add_argument("--whisper", default="tiny", help="multilingual tiny for speed; use base if accuracy slips. *.en is English only")
ap.add_argument("--es-voice", default="es_MX-ald-medium", help="Piper voice used for Spanish replies when the request voice is 'auto'")
ap.add_argument("--port", type=int, default=8000)
args = ap.parse_args()

whisper_tiny = WhisperModel("tiny", device="cpu", compute_type="int8")
whisper_base = WhisperModel("base", device="cpu", compute_type="int8")
whisper = whisper_tiny
voices = {}
def voice(name):
    name = name if os.path.exists(os.path.join(args.voices, f"{name}.onnx")) else args.default_voice
    if name not in voices:
        voices[name] = PiperVoice.load(os.path.join(args.voices, f"{name}.onnx"))
    return voices[name]
voice(args.default_voice)
if os.path.exists(os.path.join(args.voices, f"{args.es_voice}.onnx")):
    voice(args.es_voice)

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
    return np.concatenate([pad, x * (0.5 / max(1e-3, float(np.abs(x).max()))), pad]).astype(np.float32)

SENT = re.compile(r"(?<=[.!?])\s+(?=[A-ZÁÉÍÓÚÜÑ¿¡])")
def sentences(text):
    text = (text or "").strip()
    parts = [p.strip() for p in SENT.split(text) if p.strip()]
    return parts or [text]

# (voice, text) -> pcm bytes. Fixed phrases (confirmations, "anything else") hit this after the first turn.
cache: dict[tuple[str, str], bytes] = {}
last_lang = "en"

def synth_chunks(v, text):
    key = (getattr(v, "config", None) and None)
    return (c.audio_int16_bytes for c in v.synthesize(text))

def pcm(v, text, name):
    key = (name, text)
    if key in cache: return cache[key]
    out = b"".join(c.audio_int16_bytes for c in v.synthesize(text))
    if len(text) < 240: cache[key] = out  # short, reusable phrases only
    return out

class H(BaseHTTPRequestHandler):
    def log_message(self, fmt, *a):
        sys.stderr.write("[voice-local] " + fmt % a + "\n")
    def _json(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self):
        self._json(200, {"ok": True, "voices": sorted(f[:-5] for f in os.listdir(args.voices) if f.endswith(".onnx")), "cache": len(cache)})
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("content-length", 0)))
        t = time.perf_counter()
        if self.path.endswith("/audio/transcriptions"):
            msg = BytesParser(policy=HTTP).parsebytes(b"content-type: " + self.headers["content-type"].encode() + b"\r\n\r\n" + body)
            parts = {p.get_param("name", header="content-disposition"): p.get_payload(decode=True) for p in msg.iter_parts()}
            prompt = (parts.get("prompt") or b"").decode() or None  # menu words bias recognition ("Margherita")
            audio = wav_to_16k(parts["file"])
            lang = "en"
            if not args.whisper.endswith(".en"):
                # Pick between English and Spanish only: whisper's open-set detection is flaky on 2-second clips.
                # Short follow-ups ("Eso es todo") often flip to English; stay with the previous language unless
                # the other one is clearly ahead.
                global last_lang
                _, _, probs = whisper.detect_language(audio)
                pr = dict(probs)
                p_es, p_en = pr.get("es", 0), pr.get("en", 0)
                if p_es > p_en * 1.3:
                    lang = "es"
                elif p_en > p_es * 1.3:
                    lang = "en"
                else:
                    lang = last_lang if last_lang in ("en", "es") else ("es" if p_es > p_en else "en")
                last_lang = lang
            model = whisper_base if lang == "es" else whisper_tiny
            segs, _ = model.transcribe(audio, language=lang, beam_size=1, temperature=0.0,
                                         condition_on_previous_text=False, initial_prompt=prompt,
                                         vad_filter=False, without_timestamps=True)
            text = " ".join(s.text.strip() for s in segs).strip()
            sys.stderr.write(f"[voice-local] stt {1000*(time.perf_counter()-t):.0f} ms [{lang}]: {text!r}\n")
            return self._json(200, {"text": text, "language": lang})
        if self.path.endswith("/audio/speech"):
            req = json.loads(body or b"{}")
            name = req.get("voice", args.default_voice)
            if name == "auto": name = args.es_voice if looks_spanish(req.get("input", "")) else args.default_voice
            v = voice(name)
            text = req.get("input", "") or ""
            sr = v.config.sample_rate
            stream = req.get("stream", True)
            if req.get("response_format") == "wav":
                out = pcm(v, text, name)
                buf = io.BytesIO()
                with wave.open(buf, "wb") as w:
                    w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes(out)
                out = buf.getvalue()
                sys.stderr.write(f"[voice-local] tts {1000*(time.perf_counter()-t):.0f} ms, {len(out)} bytes wav\n")
                self.send_response(200); self.send_header("content-type", "audio/wav"); self.send_header("content-length", str(len(out))); self.end_headers(); self.wfile.write(out)
                return
            # Stream Piper chunks (and sentence 1 first) so the worker can start playback on TTFB.
            self.send_response(200)
            self.send_header("content-type", "application/octet-stream")
            self.send_header("x-sample-rate", str(sr))
            self.send_header("x-piper-voice", name)
            self.end_headers()
            nbytes, first = 0, None
            key_parts = []
            for i, sent in enumerate(sentences(text)):
                hit = cache.get((name, sent))
                if hit is not None:
                    self.wfile.write(hit); self.wfile.flush(); nbytes += len(hit); key_parts.append((name, sent, True))
                    if first is None: first = 1000*(time.perf_counter()-t)
                    continue
                buf = bytearray()
                for c in v.synthesize(sent):
                    b = c.audio_int16_bytes
                    buf += b; nbytes += len(b)
                    self.wfile.write(b); self.wfile.flush()
                    if first is None: first = 1000*(time.perf_counter()-t)
                if len(sent) < 240: cache[(name, sent)] = bytes(buf)
            sys.stderr.write(f"[voice-local] tts ttfb {first or 0:.0f} ms, total {1000*(time.perf_counter()-t):.0f} ms, {nbytes} bytes voice={name}\n")
            return
        self._json(404, {"error": "not found"})

# Keep the model warm so the first real turn isn't a cold start.
_ = list(whisper_tiny.transcribe(np.zeros(8000, np.float32), language="en", beam_size=1, without_timestamps=True)[0])
_ = list(whisper_base.transcribe(np.zeros(8000, np.float32), language="es", beam_size=1, without_timestamps=True)[0])
pcm(voice(args.default_voice), "Okay.", args.default_voice)
if os.path.exists(os.path.join(args.voices, f"{args.es_voice}.onnx")):
    pcm(voice(args.es_voice), "Listo.", args.es_voice)

print(f"voice-local on :{args.port} (whisper tiny/en + base/es, piper {args.default_voice} @ {voice(args.default_voice).config.sample_rate} Hz, stream+cache)", flush=True)
ThreadingHTTPServer(("127.0.0.1", args.port), H).serve_forever()
