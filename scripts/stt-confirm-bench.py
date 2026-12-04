"""Round-trip the short read-back answers through the speech server: Kokoro caller voice -> wav -> /v1/audio/transcriptions.
Run with voice-local/server.py up. Prints each line heard and a pass rate; writes reports/stt-confirm.txt."""
import io, json, re, sys, time, urllib.request, wave
import numpy as np
URL = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:8000/v1"
PROMPT = "Pizza order. Pedido de pizza. Menu: Margherita, Hot Honey Pepperoni, Tiramisu, Garlic Knots."
def tts(voice, text, speed=1.0):
    r = urllib.request.urlopen(urllib.request.Request(URL + "/audio/speech", json.dumps({"voice": voice, "input": text, "stream": False, "speed": speed}).encode(), {"content-type": "application/json"}))
    return int(r.headers["x-sample-rate"]), r.read()
def stt(sr, pcm):
    b = io.BytesIO(); w = wave.open(b, "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes(pcm); w.close()
    bd = "xbound"
    body = (f"--{bd}\r\ncontent-disposition: form-data; name=\"prompt\"\r\n\r\n{PROMPT}\r\n--{bd}\r\ncontent-disposition: form-data; name=\"file\"; filename=\"a.wav\"\r\ncontent-type: audio/wav\r\n\r\n").encode() + b.getvalue() + f"\r\n--{bd}--\r\n".encode()
    r = urllib.request.urlopen(urllib.request.Request(URL + "/audio/transcriptions", body, {"content-type": f"multipart/form-data; boundary={bd}"}))
    return json.loads(r.read())
ES = [("Sí, correcto.", r"\bs[ií]\b.*correct"), ("Sí.", r"^\W*s[ií]\b"), ("Eso es todo.", r"eso es todo"), ("No, mejor que sea pequeña.", r"peque[ñn]a"), ("Sí, está bien.", r"s[ií].*est[aá] bien")]
EN = [("Yes, that's right.", r"yes.*right"), ("Yeah.", r"^\W*(yeah|yes|yep|yup)\b"), ("Yep.", r"^\W*(yeah|yes|yep|yup)\b"), ("That's all.", r"that'?s (all|it)"), ("Actually, make it a small.", r"small")]
ok = n = 0; out = []; ms = []
for voices, lines, prime in ((["em_alex", "ef_dora", "em_santa"], ES, "Quisiera una margherita grande con pepperoni, por favor."), (["am_michael", "af_bella", "bm_george"], EN, "Hi, can I get a large margherita with pepperoni please?")):
    for v in voices:
        sr, p = tts(v, prime); stt(sr, p)  # the call's first line sets the sticky language, as in a real call
        for text, rx in lines:
            sr, p = tts(v, text); t0 = time.perf_counter(); h = stt(sr, p)["text"]; ms.append((time.perf_counter() - t0) * 1000)
            good = bool(re.search(rx, h.lower())); ok += good; n += 1
            out.append(f"{'PASS' if good else 'FAIL'} {v:10} {text!r:32} heard {h!r}")
ms.sort(); out.append(f"short answers heard with the right meaning (a bare yes must start with yes/sí): {ok}/{n}; STT round trip p50 {ms[len(ms)//2]:.0f} ms, p95 {ms[int(len(ms)*.95)]:.0f} ms")
print("\n".join(out))
open("reports/stt-confirm.txt", "w").write("\n".join(out) + "\n")
