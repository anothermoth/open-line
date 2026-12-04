"""TTS time-to-first-audio against voice-local/server.py: Kokoro vs Piper, same texts, real HTTP streaming.
   python scripts/tts-bench.py [http://localhost:8000/v1]
Each text is sent once per voice with a unique number so nothing is served from the phrase cache except fixed phrases
that are cached on purpose (e.g. "Got it:"). 'cold' = a variable first sentence with no cacheable lead-in."""
import json, statistics, sys, time, urllib.request
base = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:8000/v1"
def ttfa(voice, text):
    req = urllib.request.Request(base + "/audio/speech", json.dumps({"voice": voice, "input": text, "stream": True}).encode(), {"content-type": "application/json"})
    t = time.perf_counter(); r = urllib.request.urlopen(req); r.read(2048); first = 1000 * (time.perf_counter() - t); n = len(r.read()) + 2048
    return first, 1000 * (time.perf_counter() - t), n / 2 / int(r.headers["x-sample-rate"])
items_en = ["Margherita", "Pepperoni", "Hot Honey Pepperoni", "Tiramisu", "Garlic Knots", "Wood Fired Wings", "Burrata", "Key Lime Pie"]
items_es = items_en
cases = {
  # typical replies from the rules planner: a cacheable lead-in, a variable middle, a fixed follow-up
  "en add (Got it: + item + fixed follow-up)": ("EN", lambda i, x: f"Got it: 16 inch {x} with extra cheese number {i}. Anything else, or should I place the order?"),
  "en read-back (long first sentence)": ("EN", lambda i, x: f"That's 16 inch {x} with pepperoni, and Tiramisu, ${30+i}.50 for pickup. Is that right?"),
  "en cold (no cacheable lead-in)": ("EN", lambda i, x: f"The {x} order {i} is completely sold out today but the rest is fine."),
  "es add (Anotado: + item + fixed follow-up)": ("ES", lambda i, x: f"Anotado: {x} grande con queso extra número {i}. ¿Algo más, o hago el pedido?"),
  "es read-back (long first sentence)": ("ES", lambda i, x: f"Su pedido es {x} grande con pepperoni, y Tiramisu, ${30+i}.50 para recoger. ¿Es correcto?"),
  "es cold (no cacheable lead-in)": ("ES", lambda i, x: f"El {x} pedido {i} está agotado por completo hoy pero lo demás está bien."),
}
voices = {"EN": {"kokoro af_heart": "af_heart", "piper lessac-medium": "en_US-lessac-medium"}, "ES": {"kokoro ef_dora": "ef_dora", "piper es_MX-ald-medium": "es_MX-ald-medium"}}
print(f"{'case':44} {'engine':24} {'TTFA p50':>9} {'TTFA p95':>9} {'total p50':>10}  audio s")
for name, (lang, mk) in cases.items():
    for label, v in voices[lang].items():
        ttfa(v, "Okay."); rs = [ttfa(v, mk(i + (100 if "piper" in label else 0), x)) for i, x in enumerate(items_en)]
        f = sorted(r[0] for r in rs); p95 = f[min(len(f) - 1, int(round(0.95 * (len(f) - 1))))]
        print(f"{name:44} {label:24} {statistics.median(f):7.0f}ms {p95:7.0f}ms {statistics.median(r[1] for r in rs):8.0f}ms  {statistics.median(r[2] for r in rs):.1f}")
