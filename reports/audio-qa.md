# Audio QA

Automated checks on every soundtrack stem and on the final demo audio, per segment. The mixer works in float32 and only converts to int16/AAC after a true-peak limiter. Target loudness is **-16.0 LUFS** (BS.1770, ±1 LU). True peak must be **≤ -1.0 dBTP**. Clipped samples, mid-speech digital-silence gaps ≥ 5 ms, and sudden sample-to-sample discontinuities fail the gate.

- Root cause of the original Gemini Spanish clipping: (1) record-demo looked for native dumps in /tmp/gdump while the worker wrote them to /workspace/open-line-work/gdump, so the soundtrack fell back to LiveKit/Opus room audio; (2) that room path placed frames by wall clock and inserted mid-speech digital zeros when a frame arrived late (11 ms at 38.8 s, also 11 ms and 90 ms earlier); (3) Gemini's native 24 kHz PCM already rails (sample peak at 0 dBFS to +0.4 dB, active RMS ~0.24 vs Kokoro ~0.075) and the previous mixer applied gain and wrote the mix in int16, so those peaks became clipped samples. This remake uses the native dumps, float32 gain staging with headroom, an oversampled true-peak limiter on every stem, and packed/no-zero placement.

| Segment | Path | Duration | Clipped | True peak | Gaps ≥5 ms | Jumps | Loudness | Result |
|---|---|---:|---:|---:|---:|---:|---:|---|
| hard-call | `call-en.wav` | 42.88 s | 0 | -1.50 dBTP | 0 | 0 | -16.4 LUFS | pass |
| gemini-es | `call-gemini.wav` | 41.60 s | 0 | -1.50 dBTP | 0 | 0 | -16.0 LUFS | pass |
| fallback | `call-fallback.wav` | 39.37 s | 0 | -1.50 dBTP | 0 | 0 | -16.4 LUFS | pass |
| demo program | `demo.mp4` | 208.34 s | 0 | -4.30 dBTP | 0 | 0 | -15.9 LUFS | pass |
| demo:hard-call | `demo.mp4` | 42.88 s | 0 | -4.40 dBTP | 0 | 0 | -15.9 LUFS | pass |
| demo:gemini-es | `demo.mp4` | 41.60 s | 0 | -4.30 dBTP | 0 | 0 | -15.8 LUFS | pass |
| demo:fallback | `demo.mp4` | 39.36 s | 0 | -4.40 dBTP | 0 | 0 | -16.2 LUFS | pass |

## Details

### hard-call (pass)

- **clipped_samples**: 0 (want 0) — ok
- **true_peak_dBTP**: -1.5 (want <= -1.0) — ok
- **mid_speech_gaps_ge_5ms**: 0 (want 0) — ok
- **discontinuities**: 0 (want 0) — ok
- **loudness_LUFS**: -16.4 (want -16.0 ± 1.0) — ok

### gemini-es (pass)

- **clipped_samples**: 0 (want 0) — ok
- **true_peak_dBTP**: -1.5 (want <= -1.0) — ok
- **mid_speech_gaps_ge_5ms**: 0 (want 0) — ok
- **discontinuities**: 0 (want 0) — ok
- **loudness_LUFS**: -16.0 (want -16.0 ± 1.0) — ok

### fallback (pass)

- **clipped_samples**: 0 (want 0) — ok
- **true_peak_dBTP**: -1.5 (want <= -1.0) — ok
- **mid_speech_gaps_ge_5ms**: 0 (want 0) — ok
- **discontinuities**: 0 (want 0) — ok
- **loudness_LUFS**: -16.4 (want -16.0 ± 1.0) — ok

### demo program (pass)

- **clipped_samples**: 0 (want 0) — ok
- **true_peak_dBTP**: -4.3 (want <= -1.0) — ok
- **mid_speech_gaps_ge_5ms**: 0 (want 0) — ok
- **discontinuities**: 0 (want 0) — ok
- **loudness_LUFS**: -15.9 (want -16.0 ± 1.0) — ok

### demo:hard-call (pass)

Window: 1.761 s, duration 42.876 s. Sample peak 0.85096.

- **clipped_samples**: 0 (want 0) — ok
- **true_peak_dBTP**: -4.4 (want <= -1.0) — ok
- **mid_speech_gaps_ge_5ms**: 0 (want 0) — ok
- **discontinuities**: 0 (want 0) — ok
- **loudness_LUFS**: -15.9 (want -16.0 ± 1.0) — ok

### demo:gemini-es (pass)

Window: 55.112 s, duration 41.596 s. Sample peak 0.86498.

- **clipped_samples**: 0 (want 0) — ok
- **true_peak_dBTP**: -4.3 (want <= -1.0) — ok
- **mid_speech_gaps_ge_5ms**: 0 (want 0) — ok
- **discontinuities**: 0 (want 0) — ok
- **loudness_LUFS**: -15.8 (want -16.0 ± 1.0) — ok

### demo:fallback (pass)

Window: 116.400 s, duration 39.36499999999998 s. Sample peak 0.84741.

- **clipped_samples**: 0 (want 0) — ok
- **true_peak_dBTP**: -4.4 (want <= -1.0) — ok
- **mid_speech_gaps_ge_5ms**: 0 (want 0) — ok
- **discontinuities**: 0 (want 0) — ok
- **loudness_LUFS**: -16.2 (want -16.0 ± 1.0) — ok

**7/7 segments passed.**
