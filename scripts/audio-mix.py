#!/usr/bin/env python3
"""Float32 mixer for Open Line call soundtracks and the demo encode.

All gain, resample, limiting and mixing happen in float32. Int16 (or AAC) only
at the final write. Per-stem gain is staged toward a common active-speech RMS
with peak headroom, then a true-peak limiter (oversampled alimiter) runs on
each stem before the mix. Program loudness is two-pass loudnorm at -16 LUFS,
true peak -1.5 dBTP.

  python3 scripts/audio-mix.py render-call JOB.json OUT.wav
  python3 scripts/audio-mix.py remix-demo --dir /workspace/open-line-demo
  python3 scripts/audio-mix.py encode-demo --frames frames.txt --clip wav:startMs ... --out demo.mp4
"""
from __future__ import annotations

import argparse, json, os, subprocess, sys, tempfile
from pathlib import Path

import numpy as np

SR = 48000
TARGET_LUFS = -16.0
TP_DB = -1.5
LIMIT = 10 ** (TP_DB / 20)  # 0.841
STEM_PEAK = 10 ** (-6 / 20)  # -6 dBFS sample peak after gain, before limiter (headroom for resample/true peak)
TARGET_RMS = 0.075  # Kokoro active-speech RMS; Gemini native is ~0.24 and already rails
JUMP_DECLICK = 0.45  # sample-to-sample jump in float FS to soften
LOUD_LEAD = 600 / 32768  # first "audible" sample, same threshold as the caller clock


def _ffmpeg(args: list[str], stdin: bytes | None = None, quiet=True) -> bytes:
    cmd = ["ffmpeg", "-y"]
    if quiet:
        cmd += ["-loglevel", "error"]
    cmd += args
    r = subprocess.run(cmd, input=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if r.returncode:
        raise RuntimeError(f"ffmpeg failed ({r.returncode}): {r.stderr.decode()[-800:]}\ncmd: {cmd}")
    return r.stdout


def load_i16(data: bytes, rate: int) -> tuple[np.ndarray, int]:
    x = np.frombuffer(data, dtype="<i2").astype(np.float64) / 32768.0
    # int16 -32768 is exactly -1.0; keep as float64 until we stage
    return x.astype(np.float32), rate


def load_pcm_file(path: str, rate: int) -> tuple[np.ndarray, int]:
    return load_i16(Path(path).read_bytes(), rate)


def load_wav(path: str) -> tuple[np.ndarray, int]:
    raw = _ffmpeg(["-i", path, "-ac", "1", "-f", "f32le", "-ar", str(SR), "-"])
    return np.frombuffer(raw, dtype="<f4").copy(), SR


def resample(x: np.ndarray, src: int, dst: int = SR) -> np.ndarray:
    if src == dst:
        return x.astype(np.float32, copy=False)
    raw = _ffmpeg(
        ["-f", "f32le", "-ar", str(src), "-ac", "1", "-i", "-", "-af", f"aresample={dst}", "-f", "f32le", "-ar", str(dst), "-ac", "1", "-"],
        stdin=np.ascontiguousarray(x, dtype="<f4").tobytes(),
    )
    return np.frombuffer(raw, dtype="<f4").copy()


def active_rms(x: np.ndarray, thresh: float = 0.02) -> float:
    a = x[np.abs(x) > thresh]
    if a.size == 0:
        return 0.0
    return float(np.sqrt(np.mean(np.square(a, dtype=np.float64))))


def declick(x: np.ndarray, sr: int = SR, thresh: float = JUMP_DECLICK) -> np.ndarray:
    """Soften click-sized sample jumps (hard splices, e.g. filler || model) with a 1 ms lerp."""
    if x.size < 4:
        return x
    y = x.astype(np.float32, copy=True)
    d = np.diff(y.astype(np.float64))
    idx = np.where(np.abs(d) >= thresh)[0]
    w = max(2, int(sr * 0.001))
    for i in idx:
        a, b = max(0, i - w + 1), min(y.size, i + 1 + w)
        if b - a < 3:
            continue
        y[a:b] = np.linspace(y[a], y[b - 1], b - a, dtype=np.float32)
    return y


def first_loud(x: np.ndarray, thresh: float = LOUD_LEAD) -> int:
    hits = np.where(np.abs(x) >= thresh)[0]
    return int(hits[0]) if hits.size else 0


def crossfade_prefix(x: np.ndarray, prefix: np.ndarray | None, sr: int, fade_ms: float = 8) -> np.ndarray:
    """If x starts with a known filler, equal-power crossfade at the splice."""
    if prefix is None or prefix.size < sr // 5 or x.size <= prefix.size:
        return x
    n = prefix.size
    # Same recording? mean abs error on a mid-filler window, after a coarse scale.
    w0, w1 = n // 4, min(n - 1, n // 4 + sr // 5)
    if w1 <= w0:
        return x
    scale = (np.linalg.norm(x[w0:w1]) + 1e-9) / (np.linalg.norm(prefix[w0:w1]) + 1e-9)
    err = float(np.mean(np.abs(x[w0:w1] - prefix[w0:w1] * scale)))
    if err > 0.08:
        return x
    fade = max(2, int(sr * fade_ms / 1000))
    a = max(0, n - fade)
    b = min(x.size, n + fade)
    # already concatenated; just de-click around the join
    y = x.copy()
    if b - a >= 3:
        y[a:b] = np.linspace(y[a], y[b - 1], b - a, dtype=np.float32)
    return y


def truepeak_limit(x: np.ndarray, sr: int = SR, limit: float = LIMIT) -> np.ndarray:
    """Oversample 4x, limit, downsample — a practical true-peak limiter."""
    if x.size == 0:
        return x
    raw = _ffmpeg(
        [
            "-f", "f32le", "-ar", str(sr), "-ac", "1", "-i", "-",
            "-af", f"aresample={sr * 4},alimiter=limit={limit}:attack=1:release=80:level=disabled,aresample={sr}",
            "-f", "f32le", "-ar", str(sr), "-ac", "1", "-",
        ],
        stdin=np.ascontiguousarray(x, dtype="<f4").tobytes(),
    )
    return np.frombuffer(raw, dtype="<f4").copy()


def stage(x: np.ndarray, sr: int = SR, target_rms: float = TARGET_RMS) -> np.ndarray:
    y = declick(x, sr)
    rms = active_rms(y)
    peak = float(np.max(np.abs(y))) if y.size else 0.0
    gain = 1.0
    if rms > 1e-6:
        gain = target_rms / rms
    if peak > 1e-6:
        gain = min(gain, STEM_PEAK / peak)
    gain = min(4.0, max(0.15, gain))
    y = y * np.float32(gain)
    return truepeak_limit(y, sr, LIMIT)


def loudnorm(x: np.ndarray, sr: int = SR, I: float = TARGET_LUFS, TP: float = TP_DB) -> np.ndarray:
    """Two-pass ITU loudnorm in float32, then a safety true-peak limiter."""
    if x.size == 0:
        return x
    stdin = np.ascontiguousarray(x, dtype="<f4").tobytes()
    probe = subprocess.run(
        ["ffmpeg", "-f", "f32le", "-ar", str(sr), "-ac", "1", "-i", "-", "-af", f"loudnorm=I={I}:TP={TP}:LRA=11:print_format=json", "-f", "null", "-"],
        input=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    err = probe.stderr.decode()
    start, end = err.rfind("{"), err.rfind("}")
    ln = f"loudnorm=I={I}:TP={TP}:LRA=11"
    if start != -1 and end > start:
        try:
            p = json.loads(err[start : end + 1])
            ln = (
                f"loudnorm=I={I}:TP={TP}:LRA=11:measured_I={p['input_i']}:measured_TP={p['input_tp']}:"
                f"measured_LRA={p['input_lra']}:measured_thresh={p['input_thresh']}:offset={p['target_offset']}:linear=true"
            )
        except (json.JSONDecodeError, KeyError):
            pass
    raw = _ffmpeg(
        ["-f", "f32le", "-ar", str(sr), "-ac", "1", "-i", "-", "-af", ln, "-f", "f32le", "-ar", str(sr), "-ac", "1", "-"],
        stdin=stdin,
    )
    return truepeak_limit(np.frombuffer(raw, dtype="<f4").copy(), sr, LIMIT)


def mix_stems(stems: list[tuple[np.ndarray, int]], length: int | None = None) -> np.ndarray:
    if not stems:
        return np.zeros(0, np.float32)
    n = length or max(start + len(x) for x, start in stems)
    out = np.zeros(n, dtype=np.float64)
    for x, start in stems:
        if start < 0:
            x, start = x[-start:], 0
        end = min(n, start + len(x))
        if end > start:
            out[start:end] += x[: end - start]
    return out.astype(np.float32)


def write_wav(path: str, x: np.ndarray, sr: int = SR, limited: bool = True) -> None:
    """Write a 16-bit WAV only after a true-peak limit, so this is the first int16 conversion."""
    y = truepeak_limit(x, sr, LIMIT) if limited else x
    # Convert in float, clip as a last-ditch safety (limiter should have already done this).
    i16 = np.clip(np.rint(y.astype(np.float64) * 32767.0), -32767, 32767).astype("<i2")
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    # Use ffmpeg so the header is correct; input is already int16-range limited.
    _ffmpeg(
        ["-f", "s16le", "-ar", str(sr), "-ac", "1", "-i", "-", path],
        stdin=i16.tobytes(),
    )



def synth_to_wav(text: str, voice: str, speech_url: str, out: str) -> None:
    import urllib.request
    req = urllib.request.Request(
        speech_url.rstrip("/") + "/audio/speech",
        data=json.dumps({"model": "tts", "voice": voice, "input": text, "response_format": "pcm", "stream": False}).encode(),
        headers={"content-type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        rate = int(r.headers.get("x-sample-rate") or 24000)
        raw = r.read()
    x, _ = load_i16(raw, rate)
    write_wav(out, resample(x, rate, SR), SR, limited=False)  # staging happens in render_call

def render_call(job: dict, out_wav: str) -> dict:
    stems: list[tuple[np.ndarray, int]] = []
    report = {"stems": []}
    for s in job["stems"]:
        rate = int(s.get("rate") or SR)
        path = s["file"]
        if path.endswith(".wav"):
            x, rate = load_wav(path)
        else:
            x, rate = load_pcm_file(path, rate)
        x = resample(x, rate, SR)
        if s.get("filler"):
            fr = int(s.get("fillerRate") or 24000)
            filler, _ = load_pcm_file(s["filler"], fr)
            x = crossfade_prefix(x, resample(filler, fr, SR), SR)
        if s.get("alignLead"):
            lead = first_loud(x)
        else:
            lead = 0
        start = int(round((float(s["startMs"]) / 1000) * SR)) - lead
        staged = stage(x)
        stems.append((staged, start))
        report["stems"].append(
            {
                "role": s.get("role"),
                "file": os.path.basename(path),
                "startMs": s["startMs"],
                "leadMs": round(lead / SR * 1000, 1),
                "rmsIn": round(active_rms(x), 4),
                "rmsOut": round(active_rms(staged), 4),
                "peakIn": round(float(np.max(np.abs(x))) if x.size else 0, 4),
                "peakOut": round(float(np.max(np.abs(staged))) if staged.size else 0, 4),
            }
        )
    if job.get("noise") and job["noise"].get("file"):
        n = job["noise"]
        nx, nr = load_pcm_file(n["file"], int(n.get("rate") or SR))
        nx = resample(nx, nr, SR)
        gain = float(n.get("gain") or 0)
        length = max(start + len(x) for x, start in stems) if stems else len(nx)
        tiled = np.tile(nx, int(np.ceil(length / max(1, len(nx)))))[:length]
        stems.append((tiled * np.float32(gain), 0))
    mixed = mix_stems(stems)
    # Trim trailing silence but keep a short pad; do not insert mid-speech zeros (stems are packed).
    mixed = loudnorm(mixed, SR)
    write_wav(out_wav, mixed, SR, limited=True)
    report["out"] = out_wav
    report["seconds"] = round(len(mixed) / SR, 3)
    return report


def encode_demo(frames: str, clips: list[tuple[str, int]], out_mp4: str, work: str | None = None) -> dict:
    """Place already-rendered call WAVs on the demo timeline in float32, loudnorm, limit, encode AAC."""
    work = work or str(Path(out_mp4).parent)
    mixed = str(Path(work) / "demo-mixed.mkv")
    inputs: list[str] = ["-f", "concat", "-safe", "0", "-i", frames]
    for wav, _ in clips:
        inputs += ["-i", wav]
    delays = "".join(f"[{i+1}:a]aresample=48000,aformat=flt,adelay={ms}|{ms}[a{i}];" for i, (_, ms) in enumerate(clips))
    mix_in = "".join(f"[a{i}]" for i in range(len(clips)))
    # Video as before; audio mixed in float, 48 kHz, no int16 on this file.
    _ffmpeg(
        inputs
        + [
            "-filter_complex",
            f"[0:v]scale=1280:800,fps=15,format=yuv420p[v];{delays}{mix_in}amix=inputs={len(clips)}:normalize=0:dropout_transition=0:duration=longest,apad,aformat=flt,aresample=48000[a]",
            "-map", "[v]", "-map", "[a]", "-shortest",
            "-c:v", "libx264", "-preset", "veryslow", "-crf", "30", "-tune", "stillimage",
            "-c:a", "pcm_f32le", mixed,
        ]
    )
    # Two-pass loudnorm + oversampled limiter + inaudible stereo pink bed (for AAC bitrate on speech).
    probe = subprocess.run(
        ["ffmpeg", "-i", mixed, "-af", f"loudnorm=I={TARGET_LUFS}:TP={TP_DB}:LRA=11:print_format=json", "-f", "null", "-"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    err = probe.stderr.decode()
    start, end = err.rfind("{"), err.rfind("}")
    ln = f"loudnorm=I={TARGET_LUFS}:TP={TP_DB}:LRA=11"
    if start != -1 and end > start:
        try:
            p = json.loads(err[start : end + 1])
            ln = (
                f"loudnorm=I={TARGET_LUFS}:TP={TP_DB}:LRA=11:measured_I={p['input_i']}:measured_TP={p['input_tp']}:"
                f"measured_LRA={p['input_lra']}:measured_thresh={p['input_thresh']}:offset={p['target_offset']}:linear=true"
            )
        except (json.JSONDecodeError, KeyError):
            pass
    # 4x oversampled limiter after loudnorm, then dual-mono + pink bed, AAC 192k.
    filt = (
        f"[0:a]{ln},aresample={SR*4},alimiter=limit={LIMIT}:attack=1:release=80:level=disabled,aresample={SR},"
        f"pan=stereo|c0=0.7071*c0|c1=0.7071*c0[v];"
        f"[1:a]volume=-66dB[n1];[2:a]volume=-66dB[n2];[n1][n2]amerge=inputs=2[n];"
        f"[v][n]amix=inputs=2:normalize=0:duration=first,aformat=flt[a]"
    )
    _ffmpeg(
        [
            "-i", mixed,
            "-f", "lavfi", "-i", "anoisesrc=c=pink:r=48000:a=1:seed=1",
            "-f", "lavfi", "-i", "anoisesrc=c=pink:r=48000:a=1:seed=2",
            "-filter_complex", filt,
            "-map", "0:v", "-map", "[a]",
            "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart",
            out_mp4,
        ]
    )
    abr = subprocess.check_output(
        ["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=bit_rate", "-of", "csv=p=0", out_mp4],
        text=True,
    ).strip()
    dur = subprocess.check_output(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out_mp4],
        text=True,
    ).strip()
    return {"out": out_mp4, "audioBitrate": int(abr or 0), "seconds": float(dur)}


def find_dumps(room: str, dirs: list[str]) -> list[str]:
    files: list[str] = []
    for d in dirs:
        if not d or not os.path.isdir(d):
            continue
        cand = sorted(
            [os.path.join(d, f) for f in os.listdir(d) if f.startswith(f"{room}-turn-") and f.endswith(".pcm") and "interrupted" not in f],
            key=lambda p: int(__import__("re").search(r"turn-(\d+)", os.path.basename(p)).group(1)),
        )
        if cand:
            return cand
    return files


def remix_demo(demo_dir: str, dump_dirs: list[str], filler: str | None) -> dict:
    demo = Path(demo_dir)
    # Rebuild the Gemini call from native 24 kHz dumps + the existing (clean) Kokoro caller, extracted
    # from the current wav in the guest-only regions, falling back to the whole-file guest cues via a re-place.
    gem_cues = json.loads((demo / "call-gemini.cues.json").read_text())
    gem_wav = demo / "call-gemini.wav"
    # Identify the dump set by mtime closest to this wav, or by explicit room in a sidecar if present.
    wav_mtime = gem_wav.stat().st_mtime
    dumps = pick_dumps_for_wav(dump_dirs, wav_mtime, n=len([r for r in gem_cues["results"] if r.get("agentStartMs") is not None]))
    if not dumps:
        raise SystemExit("no Gemini native dumps found for call-gemini.wav; cannot remake the Spanish stem")
    # Guest lines: re-cut from the existing wav *before* each agent starts, plus the full line after
    # re-staging; but the existing wav already has clipped agent mixed in. Safer: synthesize isn't
    # available here. We reconstruct guests by taking the existing mix and zeroing agent regions after
    # we've isolated guests from cue timing — actually the caller was mixed cleanly at known times.
    # Use the existing wav only in windows that are guest-only (from callerStart to agentStart of that turn).
    stems = []
    tmp = Path(tempfile.mkdtemp(prefix="open-line-remix-"))
    # Re-synth the Kokoro caller (the existing wav has the LiveKit greeting mixed under the first line).
    speech = os.environ.get("LOCAL_SPEECH_URL", "http://localhost:8000/v1")
    for i, r in enumerate(gem_cues["results"]):
        voice = next((c.get("voice") for c in gem_cues.get("cues", []) if c.get("who") == "guest" and c.get("startMs") == r["callerStartMs"]), "em_alex")
        gpath = tmp / f"guest-{i}.wav"
        synth_to_wav(r["line"], voice, speech, str(gpath))
        stems.append({"role": "guest", "startMs": r["callerStartMs"], "rate": SR, "file": str(gpath)})
    replied = [r for r in gem_cues["results"] if r.get("agentStartMs") is not None]
    if len(dumps) != len(replied):
        raise SystemExit(f"dump count {len(dumps)} != agent replies {len(replied)}")
    for f, r in zip(dumps, replied):
        stems.append(
            {
                "role": "agent",
                "startMs": r["agentStartMs"],
                "rate": 24000,
                "file": f,
                "alignLead": True,
                **({"filler": filler, "fillerRate": 24000} if filler else {}),
            }
        )
    job = {"stems": stems}
    job_path = tmp / "gemini-job.json"
    job_path.write_text(json.dumps(job, indent=2))
    gem_report = render_call(job, str(demo / "call-gemini.wav"))
    gem_report["dumps"] = dumps
    # Re-stage the already-clean Kokoro calls through the same limiter/loudnorm so every stem is consistent.
    for name in ("call-en.wav", "call-fallback.wav"):
        p = demo / name
        if not p.exists():
            continue
        x, _ = load_wav(str(p))
        # Already a finished mix (Kokoro + noise bed). Don't restage RMS — only loudnorm + true-peak limit.
        write_wav(str(p), loudnorm(x, SR), SR, limited=True)
    log = json.loads((demo / "record-take3.log").read_text().strip().splitlines()[-1]) if (demo / "record-take3.log").exists() else None
    clips = []
    if log and log.get("clips"):
        clips = [(c["file"], int(c["startMs"])) for c in log["clips"]]
    else:
        clips = [
            (str(demo / "call-en.wav"), 1761),
            (str(demo / "call-gemini.wav"), 55112),
            (str(demo / "call-fallback.wav"), 116400),
        ]
    enc = encode_demo(str(demo / "frames.txt"), clips, str(demo / "demo.mp4"), work=str(demo))
    return {"gemini": gem_report, "encode": enc, "clips": clips}


def pick_dumps_for_wav(dirs: list[str], wav_mtime: float, n: int) -> list[str]:
    """Pick a complete turn-* set whose last file is just before the wav was written."""
    best: tuple[float, list[str]] | None = None
    for d in dirs:
        if not d or not os.path.isdir(d):
            continue
        by_room: dict[str, list[tuple[int, str, float]]] = {}
        for f in os.listdir(d):
            if not (f.endswith(".pcm") and "-turn-" in f) or "interrupted" in f:
                continue
            room = f.split("-turn-")[0]
            turn = int(__import__("re").search(r"turn-(\d+)", f).group(1))
            p = os.path.join(d, f)
            by_room.setdefault(room, []).append((turn, p, os.path.getmtime(p)))
        for room, items in by_room.items():
            items.sort()
            files = [p for t, p, m in items]
            last = max(m for t, p, m in items)
            if len(files) < n:
                continue
            files = files[:n]
            # Prefer a set that finished just before the wav (dumps then mix).
            dt = wav_mtime - last
            if dt < -2 or dt > 3600:
                continue
            if best is None or dt < best[0]:
                best = (dt, files)
    return best[1] if best else []


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("render-call")
    r.add_argument("job")
    r.add_argument("out")
    e = sub.add_parser("encode-demo")
    e.add_argument("--frames", required=True)
    e.add_argument("--clip", action="append", required=True, help="path:startMs")
    e.add_argument("--out", required=True)
    m = sub.add_parser("remix-demo")
    m.add_argument("--dir", default="/workspace/open-line-demo")
    m.add_argument("--dumps", action="append", default=None)
    m.add_argument("--filler", default="/workspace/open-line-work/fillers/Sulafat-es.pcm")
    args = p.parse_args(argv)
    if args.cmd == "render-call":
        job = json.loads(Path(args.job).read_text())
        print(json.dumps(render_call(job, args.out), indent=2))
        return 0
    if args.cmd == "encode-demo":
        clips = []
        for c in args.clip:
            path, ms = c.rsplit(":", 1)
            clips.append((path, int(ms)))
        print(json.dumps(encode_demo(args.frames, clips, args.out), indent=2))
        return 0
    if args.cmd == "remix-demo":
        dirs = args.dumps or ["/workspace/open-line-work/gdump", "/tmp/gdump", "/workspace/open-line-demo/gemini-native"]
        print(json.dumps(remix_demo(args.dir, dirs, args.filler if os.path.isfile(args.filler) else None), indent=2))
        return 0
    return 2


if __name__ == "__main__":
    sys.exit(main())
