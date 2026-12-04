"""Synthesized background noise for the hard evals (no downloads, no licences): 30 s loops, 48 kHz mono s16.
  restaurant: 7 overlapping Kokoro talkers (EN/ES/other accents) with a room tail, plus dish clatter and a pink floor
  car:        brown-noise road rumble, engine hum with slow RPM drift, a ventilation hiss
  kitchen:    fan hum, fryer sizzle, pink floor and random pan/utensil clanks
Usage: python scripts/make-noise.py [outDir] [speechUrl]   (the speech server must be up for the restaurant babble)"""
import json, os, subprocess, sys, urllib.request
import numpy as np
out = sys.argv[1] if len(sys.argv) > 1 else "noise-cache"
url = sys.argv[2] if len(sys.argv) > 2 else "http://localhost:8000/v1"
SR, N = 48000, 48000 * 30
rng = np.random.default_rng(7)
os.makedirs(out, exist_ok=True)

def pink(n):
    w = rng.standard_normal(n); f = np.fft.rfft(w); k = np.arange(len(f)); k[0] = 1
    return np.fft.irfft(f / np.sqrt(k), n)
def brown(n):
    b = np.cumsum(rng.standard_normal(n)); b -= np.convolve(b, np.ones(4801) / 4801, "same"); return b
def lowpass(x, hz):
    a = np.exp(-2 * np.pi * hz / SR); y = np.empty_like(x); acc = 0.0
    for i in range(len(x)): acc = a * acc + (1 - a) * x[i]; y[i] = acc
    return y
def norm(x, rms=0.1): return x * (rms / (np.sqrt((x ** 2).mean()) + 1e-9))
def loopfade(x, ms=500):  # crossfade the ends so the loop has no click
    k = int(SR * ms / 1000); r = np.linspace(0, 1, k); x = x.copy(); x[:k] = x[:k] * r + x[-k:] * (1 - r); return x[:-k]
def clank(n=SR // 3):
    t = np.arange(n) / SR; y = np.zeros(n)
    for _ in range(4): y += np.sin(2 * np.pi * rng.uniform(1500, 7000) * t + rng.uniform(0, 6)) * np.exp(-t * rng.uniform(12, 40))
    y[: int(0.002 * SR)] += rng.standard_normal(int(0.002 * SR)) * 2; return y
def tts(voice, text):
    r = urllib.request.urlopen(urllib.request.Request(url + "/audio/speech", json.dumps({"voice": voice, "input": text, "stream": False}).encode(), {"content-type": "application/json"}))
    sr = int(r.headers["x-sample-rate"])
    o = subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "s16le", "-ar", str(sr), "-ac", "1", "-i", "-", "-af", "aresample=48000", "-f", "s16le", "-"], input=r.read(), capture_output=True).stdout
    return np.frombuffer(o, np.int16).astype(np.float64) / 32768

def save(name, x):
    x = loopfade(norm(x, 0.1)); x = np.clip(x, -1, 1)
    (x * 32767).astype(np.int16).tofile(os.path.join(out, f"{name}.pcm")); print(f"{out}/{name}.pcm {len(x) / SR:.1f} s")

if not os.path.exists(os.path.join(out, "car.pcm")):
    t = np.arange(N) / SR; rpm = 32 + 3 * np.sin(2 * np.pi * t / 11)  # engine fundamental drifts 29-35 Hz
    ph = 2 * np.pi * np.cumsum(rpm) / SR
    hum = sum(np.sin(k * ph) / k for k in range(1, 6))
    road = lowpass(brown(N), 250)
    save("car", norm(road, 0.1) + norm(hum, 0.04) + norm(lowpass(rng.standard_normal(N), 3000), 0.01))
if not os.path.exists(os.path.join(out, "kitchen.pcm")):
    t = np.arange(N) / SR
    fan = sum(np.sin(2 * np.pi * 120 * k * t) / k for k in range(1, 4))
    w = rng.standard_normal(N); sizzle = w - lowpass(w, 2500)
    sizzle *= 0.6 + 0.4 * lowpass(np.abs(rng.standard_normal(N)), 3)
    x = norm(pink(N), 0.05) + norm(fan, 0.02) + norm(sizzle, 0.04)
    for at in rng.uniform(0, N - SR, 24).astype(int): c = clank(); x[at:at + len(c)] += c * rng.uniform(0.05, 0.25)
    save("kitchen", x)
if not os.path.exists(os.path.join(out, "restaurant.pcm")):
    lines = [("am_adam", "So I told him we should just get the corner table by the window next time."), ("af_sarah", "Oh my gosh, that's hilarious, did she actually say that to him?"),
             ("em_alex", "No sé, yo creo que la pizza de aquí es mejor que la del otro lado."), ("bf_emma", "Could we get another round of drinks when you have a moment, please?"),
             ("am_eric", "The game went into overtime, and honestly nobody expected that ending."), ("af_nicole", "I'm thinking the mushroom one, but the burger looks amazing too."),
             ("ef_dora", "Mi hermana viene el sábado, así que tenemos que limpiar todo."), ("bm_lewis", "Right, so the meeting's been moved to Thursday afternoon then."),
             ("af_jessica", "Happy birthday! Okay, everybody, on three, one, two, three!"), ("am_puck", "Did you see how long that line was at the door? It's packed tonight.")]
    x = np.zeros(N)
    for i, (v, txt) in enumerate(lines * 3):
        s = tts(v, txt) * rng.uniform(0.4, 1.0)
        at = int(rng.uniform(0, N - len(s))); x[at:at + len(s)] += s
    ir = rng.standard_normal(int(0.6 * SR)) * np.exp(-np.arange(int(0.6 * SR)) / (0.12 * SR))  # small dining room tail
    x = np.convolve(x, ir / np.sqrt((ir ** 2).sum()), "same") * 0.7 + x * 0.3
    for at in rng.uniform(0, N - SR, 14).astype(int): c = clank(); x[at:at + len(c)] += c * rng.uniform(0.01, 0.05)
    save("restaurant", norm(x, 0.1) + norm(pink(N), 0.02))
