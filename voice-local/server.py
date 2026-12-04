"""Free, local speech for the LiveKit worker, behind OpenAI-compatible endpoints.

  POST /v1/audio/transcriptions  multipart "file" (wav)  -> {"text": ...}   faster-whisper
  POST /v1/audio/speech          {"input", "voice"}      -> raw s16le mono  Piper

The worker uses LiveKit's OpenAI plugin pointed at this server, so swapping to a hosted
provider is an env change. Run:  python server.py --voices ./voices --port 8000
"""
import argparse, io, json, os, sys, time, wave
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
ap.add_argument("--whisper", default="base.en")
ap.add_argument("--port", type=int, default=8000)
args = ap.parse_args()

whisper = WhisperModel(args.whisper, device="cpu", compute_type="int8")
voices = {}
def voice(name):
    name = name if os.path.exists(os.path.join(args.voices, f"{name}.onnx")) else args.default_voice
    if name not in voices:
        voices[name] = PiperVoice.load(os.path.join(args.voices, f"{name}.onnx"))
    return voices[name]
voice(args.default_voice)

def wav_to_16k(data):
    """WAV bytes -> 16 kHz mono float32 (decoded here; avoids PyAV)."""
    with wave.open(io.BytesIO(data)) as w:
        sr, ch, raw = w.getframerate(), w.getnchannels(), w.readframes(w.getnframes())
    x = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if ch > 1: x = x.reshape(-1, ch).mean(axis=1)
    if sr != 16000: x = np.interp(np.arange(0, len(x), sr / 16000), np.arange(len(x)), x).astype(np.float32)
    pad = np.zeros(8000, np.float32)  # 0.5 s of silence each side helps short utterances
    return np.concatenate([pad, x * (0.5 / max(1e-3, float(np.abs(x).max()))), pad]).astype(np.float32)

def pcm(v, text):
    return b"".join(c.audio_int16_bytes for c in v.synthesize(text))

class H(BaseHTTPRequestHandler):
    def log_message(self, fmt, *a):
        sys.stderr.write("[voice-local] " + fmt % a + "\n")
    def _json(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self):
        self._json(200, {"ok": True, "voices": sorted(f[:-5] for f in os.listdir(args.voices) if f.endswith(".onnx"))})
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("content-length", 0)))
        t = time.perf_counter()
        if self.path.endswith("/audio/transcriptions"):
            msg = BytesParser(policy=HTTP).parsebytes(b"content-type: " + self.headers["content-type"].encode() + b"\r\n\r\n" + body)
            parts = {p.get_param("name", header="content-disposition"): p.get_payload(decode=True) for p in msg.iter_parts()}
            prompt = (parts.get("prompt") or b"").decode() or None  # menu words bias recognition ("Margherita")
            segs, _ = whisper.transcribe(wav_to_16k(parts["file"]), language="en", beam_size=1, temperature=0.0,
                                         condition_on_previous_text=False, initial_prompt=prompt, vad_filter=False)
            text = " ".join(s.text.strip() for s in segs).strip()
            sys.stderr.write(f"[voice-local] stt {1000*(time.perf_counter()-t):.0f} ms: {text!r}\n")
            return self._json(200, {"text": text})
        if self.path.endswith("/audio/speech"):
            req = json.loads(body or b"{}")
            v = voice(req.get("voice", args.default_voice))
            out = pcm(v, req.get("input", ""))
            if req.get("response_format") == "wav":
                buf = io.BytesIO()
                with wave.open(buf, "wb") as w:
                    w.setnchannels(1); w.setsampwidth(2); w.setframerate(v.config.sample_rate); w.writeframes(out)
                out = buf.getvalue()
            sys.stderr.write(f"[voice-local] tts {1000*(time.perf_counter()-t):.0f} ms, {len(out)} bytes\n")
            self.send_response(200); self.send_header("content-type", "application/octet-stream"); self.send_header("content-length", str(len(out))); self.end_headers(); self.wfile.write(out)
            return
        self._json(404, {"error": "not found"})

print(f"voice-local on :{args.port} (whisper {args.whisper}, piper {args.default_voice} @ {voice(args.default_voice).config.sample_rate} Hz)", flush=True)
ThreadingHTTPServer(("127.0.0.1", args.port), H).serve_forever()
