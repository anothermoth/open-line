#!/usr/bin/env python3
"""Automated audio QA for Open Line stems and the final demo soundtrack.

Checks, per segment:
  - zero clipped samples (|x| >= 0.999 FS)
  - true peak <= -1.0 dBTP
  - no mid-speech digital-silence gaps >= 5 ms
  - no sudden sample-to-sample discontinuities
  - loudness within ±1 LU of the target (default -16 LUFS, BS.1770 gated)

  python3 scripts/audio-qa.py --stem name=path --mp4 demo.mp4 --segment name=startMs:endMs --target -16 --out reports/audio-qa.md

Exit 0 only if every check on every segment passes. record-demo must fail when this fails.
"""
from __future__ import annotations

import argparse, json, os, subprocess, sys
from pathlib import Path

import numpy as np

SR = 48000
CLIP = 0.999
TP_LIMIT = -1.0  # dBTP
GAP_MS = 5.0
JUMP = 0.85  # after staging/limiting, a mid-speech jump this large is a click, not a plosive
LOUD_TOL = 1.0  # LU
SPEECH = 0.02  # envelope threshold to treat a region as speech (for gap detection)


def _ffmpeg_f32(path: str, start: float | None = None, dur: float | None = None) -> tuple[np.ndarray, int]:
    args = ["ffmpeg", "-loglevel", "error"]
    if start is not None:
        args += ["-ss", f"{start:.3f}"]
    args += ["-i", path]
    if dur is not None:
        args += ["-t", f"{dur:.3f}"]
    args += ["-ac", "1", "-f", "f32le", "-ar", str(SR), "-"]
    r = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if r.returncode:
        raise RuntimeError(f"ffmpeg decode failed: {r.stderr.decode()[-400:]}")
    x = np.frombuffer(r.stdout, dtype="<f4").copy()
    return x, SR


def ebur128(path: str, start: float | None = None, dur: float | None = None) -> dict:
    args = ["ffmpeg"]
    if start is not None:
        args += ["-ss", f"{start:.3f}"]
    args += ["-i", path]
    if dur is not None:
        args += ["-t", f"{dur:.3f}"]
    args += ["-filter_complex", "ebur128=peak=true", "-f", "null", "-"]
    r = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    err = r.stderr.decode()
    block = err[err.rfind("Summary:") :] if "Summary:" in err else err
    def grab(label, after=None):
        src = after if after is not None else block
        # "I:         -16.4 LUFS" or "Peak:       -3.9 dBFS"
        import re
        m = re.search(rf"{label}:\s+(-?[\d.]+)\s+(LUFS|dBFS|LU)", src)
        return float(m.group(1)) if m else None
    true_block = block[block.find("True peak") :] if "True peak" in block else ""
    return {
        "I": grab(r"I"),
        "LRA": grab(r"LRA"),
        "sample_peak": grab(r"Peak", block[: block.find("True peak")] if "True peak" in block else block),
        "true_peak": grab(r"Peak", true_block) if true_block else grab(r"True peak"),
        "raw": block[-800:],
    }


def mid_speech_gaps(x: np.ndarray, sr: int, min_ms: float = GAP_MS, max_ms: float = 400.0) -> list[dict]:
    """Digital-zero holes in the middle of an utterance (5–400 ms, speech on both sides).

    Longer silence is a turn-taking pause (caller finished, agent has not started) and is not a defect.
    The original bug was an 11 ms hole mid-sentence from wall-clock placement of late LiveKit frames.
    """
    silent = np.abs(x) < 1e-8
    n = int(sr * min_ms / 1000)
    nmax = int(sr * max_ms / 1000)
    pad = int(sr * 0.01)  # 10 ms of context
    gaps = []
    i = 0
    while i < len(x):
        if not silent[i]:
            i += 1
            continue
        j = i
        while j < len(x) and silent[j]:
            j += 1
        if n <= (j - i) <= nmax:
            pre = float(np.max(np.abs(x[max(0, i - pad) : i]))) if i else 0.0
            post = float(np.max(np.abs(x[j : min(len(x), j + pad)]))) if j < len(x) else 0.0
            if pre >= SPEECH and post >= SPEECH:
                gaps.append({"t": i / sr, "ms": (j - i) / sr * 1000, "pre": pre, "post": post})
        i = j
    return gaps


def discontinuities(x: np.ndarray, sr: int, thresh: float = JUMP) -> list[dict]:
    """Isolated sample-to-sample clicks (a splice or a dropout edge), not sibilant oscillation.

    A loud /s/ or a band-limited transient can have |Δ| > 0.85 for several samples in a row
    after loudnorm; those are not discontinuities. We only flag a jump that is large *and*
    much bigger than the |Δ| of its immediate neighbours.
    """
    if x.size < 5:
        return []
    d = np.diff(x.astype(np.float64))
    idx = np.where(np.abs(d) >= thresh)[0]
    out = []
    for i in idx:
        if min(abs(x[i]), abs(x[i + 1])) < 0.05:
            continue
        neigh = [abs(d[j]) for j in (i - 2, i - 1, i + 1, i + 2) if 0 <= j < len(d)]
        if not neigh:
            continue
        # Isolated click: this step is ≥ 3× the next-largest neighbour step.
        if abs(d[i]) < 3 * max(neigh):
            continue
        out.append({"t": i / sr, "jump": float(d[i]), "a": float(x[i]), "b": float(x[i + 1])})
    return out


def inspect(path: str, name: str, start: float | None, dur: float | None, target: float) -> dict:
    x, sr = _ffmpeg_f32(path, start, dur)
    if x.size == 0:
        return {"name": name, "path": path, "ok": False, "error": "empty audio", "checks": {}}
    clips = int(np.sum(np.abs(x) >= CLIP))
    peak = float(np.max(np.abs(x)))
    loud = ebur128(path, start, dur)
    gaps = mid_speech_gaps(x, sr)
    jumps = discontinuities(x, sr)
    I = loud.get("I")
    tp = loud.get("true_peak")
    checks = {
        "clipped_samples": {"value": clips, "pass": clips == 0, "want": "0"},
        "true_peak_dBTP": {
            "value": tp,
            "pass": tp is not None and tp <= TP_LIMIT,
            "want": f"<= {TP_LIMIT}",
        },
        "mid_speech_gaps_ge_5ms": {"value": len(gaps), "pass": len(gaps) == 0, "want": "0", "gaps": gaps[:8]},
        "discontinuities": {"value": len(jumps), "pass": len(jumps) == 0, "want": "0", "jumps": jumps[:8]},
        "loudness_LUFS": {
            "value": I,
            "pass": I is not None and abs(I - target) <= LOUD_TOL,
            "want": f"{target} ± {LOUD_TOL}",
        },
    }
    return {
        "name": name,
        "path": path,
        "start": start,
        "duration": dur if dur is not None else round(len(x) / sr, 3),
        "sample_peak": round(peak, 5),
        "checks": checks,
        "ok": all(c["pass"] for c in checks.values()),
        "ebur": {k: v for k, v in loud.items() if k != "raw"},
    }


def render_md(rows: list[dict], target: float, notes: list[str]) -> str:
    lines = [
        "# Audio QA",
        "",
        "Automated checks on every soundtrack stem and on the final demo audio, per segment. "
        "The mixer works in float32 and only converts to int16/AAC after a true-peak limiter. "
        f"Target loudness is **{target:.1f} LUFS** (BS.1770, ±{LOUD_TOL:.0f} LU). "
        f"True peak must be **≤ {TP_LIMIT:.1f} dBTP**. Clipped samples, mid-speech digital-silence "
        f"gaps ≥ {GAP_MS:.0f} ms, and sudden sample-to-sample discontinuities fail the gate.",
        "",
    ]
    if notes:
        lines += notes + [""]
    lines += [
        "| Segment | Path | Duration | Clipped | True peak | Gaps ≥5 ms | Jumps | Loudness | Result |",
        "|---|---|---:|---:|---:|---:|---:|---:|---|",
    ]
    for r in rows:
        def cell(key, fmt=None):
            c = r["checks"][key]
            v = c["value"]
            s = "—" if v is None else (fmt.format(v) if fmt else str(v))
            return s if c["pass"] else f"**{s}**"
        dur = r.get("duration")
        dur_s = "—" if dur is None else f"{dur:.2f} s"
        ok = "pass" if r["ok"] else "**FAIL**"
        if r.get("error"):
            ok = f"**FAIL** ({r['error']})"
        lines.append(
            f"| {r['name']} | `{os.path.basename(r['path'])}` | {dur_s} | {cell('clipped_samples')} | "
            f"{cell('true_peak_dBTP', '{:.2f} dBTP')} | {cell('mid_speech_gaps_ge_5ms')} | "
            f"{cell('discontinuities')} | {cell('loudness_LUFS', '{:.1f} LUFS')} | {ok} |"
        )
    lines += ["", "## Details", ""]
    for r in rows:
        lines.append(f"### {r['name']} ({'pass' if r['ok'] else 'FAIL'})")
        lines.append("")
        if r.get("start") is not None:
            lines.append(f"Window: {r['start']:.3f} s, duration {r.get('duration')} s. Sample peak {r.get('sample_peak')}.")
            lines.append("")
        for k, c in r.get("checks", {}).items():
            mark = "ok" if c["pass"] else "FAIL"
            lines.append(f"- **{k}**: {c['value']} (want {c['want']}) — {mark}")
            if c.get("gaps"):
                for g in c["gaps"]:
                    lines.append(f"  - gap at {g['t']:.3f} s, {g['ms']:.1f} ms (speech on both sides)")
            if c.get("jumps"):
                for j in c["jumps"]:
                    lines.append(f"  - jump {j['jump']:+.3f} at {j['t']:.3f} s")
        lines.append("")
    n_fail = sum(1 for r in rows if not r["ok"])
    lines.append(f"**{sum(r['ok'] for r in rows)}/{len(rows)} segments passed.**" + ("" if n_fail == 0 else " The gate failed."))
    lines.append("")
    return "\n".join(lines)


def main(argv=None) -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--stem", action="append", default=[], help="name=path")
    p.add_argument("--mp4", default=None)
    p.add_argument("--segment", action="append", default=[], help="name=startMs:endMs (on the mp4)")
    p.add_argument("--target", type=float, default=-16.0)
    p.add_argument("--out", default="reports/audio-qa.md")
    p.add_argument("--note", action="append", default=[])
    p.add_argument("--json", default=None)
    args = p.parse_args(argv)
    rows = []
    for s in args.stem:
        name, path = s.split("=", 1)
        rows.append(inspect(path, name, None, None, args.target))
    if args.mp4:
        # whole program
        rows.append(inspect(args.mp4, "demo program", None, None, args.target))
        for s in args.segment:
            name, win = s.split("=", 1)
            a, b = win.split(":")
            start = float(a) / 1000 if float(a) > 1000 or a.endswith("0") and float(a) >= 1000 else float(a)
            # accept ms if the number is large
            start_s = float(a) / 1000.0 if float(a) >= 20 else float(a)
            end_s = float(b) / 1000.0 if float(b) >= 20 else float(b)
            # Our convenion: startMs:endMs always in milliseconds.
            start_s, end_s = float(a) / 1000.0, float(b) / 1000.0
            rows.append(inspect(args.mp4, name, start_s, end_s - start_s, args.target))
    notes = [f"- {n}" for n in args.note]
    md = render_md(rows, args.target, notes)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(md)
    if args.json:
        Path(args.json).write_text(json.dumps(rows, indent=2, default=str) + "\n")
    print(md)
    return 0 if all(r["ok"] for r in rows) else 1


if __name__ == "__main__":
    sys.exit(main())
