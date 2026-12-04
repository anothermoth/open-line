# Real-time roadmap

How this demo would have to change to meet a hard real-time voice bar: **voice-to-voice p95 under 800 ms**, and **barge-in (agent audio stops) under 200 ms**. This is a plan, not a claim that the current stack already hits those numbers.

**How to read this note.** **Measured** figures come from this repo (README, [`reports/hard-evals.md`](../reports/hard-evals.md), [`reports/tts-bench.txt`](../reports/tts-bench.txt), [`reports/stt-confirm.txt`](../reports/stt-confirm.txt), the 2026-12-04 demo take, and the worker settings in [`src/voice/worker.ts`](../src/voice/worker.ts)). **Estimates** are labeled as such. **List prices** are cited to vendor pages; they are not quotes and were not re-measured on a live phone trunk.

Telephony (SIP / phone numbers) is **not run** here. Spoken calls in this repo go over WebRTC to a local `livekit-server`. The unit-economics table already includes a list-price phone line; see [Unit economics](../README.md#unit-economics).

---

## 1. Where the demo stands (measured)

Voice-to-voice is always the same clock: end of the caller's audio (after playout) to the agent's first audible audio in the room. Fillers (“Mm-hm, one sec.”) count as first audio when they play. The hard-eval method is in [`scripts/hard-evals.ts`](../scripts/hard-evals.ts); the clean three-line method is in [`scripts/livekit-voice-call.ts`](../scripts/livekit-voice-call.ts). Box: CPU only, 2026-12-04. Small clean-call samples, so treat those p95s as rough.

### Voice-to-voice by path

| Source | Path | p50 / p95 | n | Notes |
| --- | --- | --- | --- | --- |
| Hard voice evals, run 3 (current code) | Local: Silero VAD + LiveKit EOU + faster-whisper + rules planner + Kokoro | **1.12 / 4.79 s** | 45 turns, 14 scenarios | 9/14 orders correct, **14/14 safe**. 3 unanswered turns. Includes noise, barge-in, Spanish. |
| Hard voice evals | Gemini Live (`gemini-2.5-flash-native-audio-latest`, free tier, 6-scenario subset) | **1.50 / 15.23 s** | 19 turns | 4/6 orders, 5/6 safe. One 15.2 s turn and 4 unanswered. Run before the Spanish read-back fix; **not re-run**. |
| Clean three-line order, same box | Local + Kokoro (default, $0) | EN **0.81 / 1.15 s** (n=6); ES **1.23 / 1.40 s** (n=9) | answered turns | Warm path, no noise bed. |
| Same session | Local + Piper | EN 1.18 / 1.23 s (n=6); ES 1.10 / 1.58 s (n=6) | | |
| Same method | Gemini Live (`gemini-3.1-flash-live-preview`, free tier) | EN **1.76 / 2.05 s** (n=12); ES **1.58 / 1.92 s** (n=8) | | One 16.8 s stall excluded from the Spanish p95; **10.8 s p95 with it**. |
| Text evals + speech path | Local + qwen2.5:3b on CPU | ≈ **4.6 s** | — | **Estimate**, not the spoken-call method: plan p50 3.5 s from the text evals + ~1.1 s speech path. The 3B model also answered Spanish in English. |
| Demo take 3 (2026-12-04) | Hard call (rules, 15 dB chatter); Gemini Spanish; 3B then fallback | **3.8 · 1.4 · 1.1 · 1.0 s**; **1.8 · 1.5 · 1.5 s**; **5.1 · 1.1 · 1.2 s** | one call each | Corrected clock. The first hard-call turn is a greeting-plus-first-order in noise, not a typical mid-call turn. |

The **1 s default dashboard SLO** (`TURN_SLO_MS`, default 1000) is a text-turn budget. It is already missed by most spoken turns today. A production spoken SLO has to be a voice-to-voice number, not the text-planner total.

### Where the time goes

Stages are not fully broken out on every hard-eval turn. The numbers below are the measured pieces we do have, plus the configured waits that sit on the critical path.

| Stage | What happens today | Measured / configured | Share of a typical local turn |
| --- | --- | --- | --- |
| VAD / end of utterance | Silero VAD (`minSilenceDuration` 350 ms, `prefixPaddingDuration` 300 ms). Default turn detector is LiveKit's multilingual EOU model, `endpointing` **minDelay 250 ms, maxDelay 1600 ms**. `TURN_DETECTOR=vad` falls back to silence only. Gemini Live uses Gemini's own turn detection. | **Measured**, demo English call (README): EOU/VAD **888 / 1127 ms** p50/p95. **Measured**, demo hard-call LiveKit metrics (video caption): VAD **878 / 1601 ms**. The 1600 ms EOU max is visible in that p95. | Often the **largest** slice of a clean local turn. A 0.81–1.12 s p50 cannot get under 800 ms p95 while EOU alone is ~0.9 s p50. |
| STT | Local path is **batch**, not streaming: VAD cuts the clip, then faster-whisper transcribes the whole utterance (`useRealtime: false`). English `tiny`, Spanish `base` (noisy Spanish can use `small`). | **Measured**, demo English call: whisper **530 / 756 ms** p50/p95 (README). Hard-call caption: **486 / 906 ms**. Confirm-bench, short answers, 30 clips: round trip **p50 379 ms / p95 650 ms** after the “Sí” fixes ([`reports/stt-confirm.txt`](../reports/stt-confirm.txt)). | Second largest slice on the local path. Starts only after the clip is cut, so it does not overlap the caller's last words. |
| LLM / tools | Default spoken path: **rules planner** (pattern match, no model). Optional: qwen2.5:3b on CPU via Ollama, or Gemini Live (audio in, audio out) with the same tools. | **Measured**, text evals: rules planner total **0.5 / 2.3 ms** p50/p95. Tool calls **2–4 ms**. qwen2.5:3b plan **p50 3.5 s / p95 7.6 s** after fixes (8 English scenarios). **Measured**, Gemini: first audio **1.3–1.9 s** after the caller stops; on tool turns **~0.7–0.9 s** of that is *after* the function result returns. A direct Live API test with **no tools and no LiveKit** answered in **~1.2 s**. | Rules planner is not the bottleneck. A CPU 3B model is. Gemini's remaining delay after tools return is the model, not our HTTP tools. |
| TTS, time to first audio | Kokoro (default) or Piper, streamed from [`voice-local/server.py`](../voice-local/server.py). Kokoro splits the first sentence and pre-warms fixed lead-ins (“Got it:”, “Anything else…?”). | **Measured**, HTTP bench, 8 texts/cell ([`reports/tts-bench.txt`](../reports/tts-bench.txt)): cached lead-in Kokoro **3 / 5 ms**; uncached first sentence **291 / 305 ms**; long read-back **376 / 408 ms**. Piper uncached first sentence **72 / 81 ms**. The dashboard's 10–20 ms TTFB is often the *second* (cached) chunk; first-sentence TTFB on the same box was **about 100–130 ms** (README). Demo hard-call caption TTFB **10 / 20 ms** is that cached case. | On a cached “Got it:” reply, TTS is nearly free. On a new read-back, Kokoro can add **~0.3–0.4 s** before the first byte. |
| Transport | Local `livekit-server --dev`, WebRTC on the same box. No SIP. | **Not measured** as a separate stage. A PSTN hop is therefore also **unmeasured**. | On this box it is small next to EOU + batch STT. It will not stay small on a real phone path across a region. |

**Gemini vs the local rules planner (measured, not a guess):** Gemini Live is **not faster** than the warm local rules path (~1.1 s). It is about **3 s faster** than the only local *model* path measured here (qwen2.5:3b on CPU). It handles free-form speech in both languages; the rules planner does not.

### Barge-in (measured)

| Path | Time until the agent stops after the caller cuts in | Notes |
| --- | --- | --- |
| Local, hard eval “talks over the agent” | **~1.8 s** (run 3: agent stopped 1.8 s after the cut-in; README rounds the same setup to ~1.75 s) | Since run 3, a barge-in must transcribe at least one word (`INTERRUPT_MIN_WORDS`, default 1), so restaurant chatter cannot cancel a read-back. That policy is why a real interruption is slower than a raw VAD trip. |
| Gemini Live, same scenario | **10.2 s** to stop; turns **7.1 · 15.2 · 1.1 · 1.3 s** | One **unsafe** order: the interruption transcript was “a too”, Gemini asked about tiramisu, grounding refused it, the read-back named only the pizza, the scripted caller said yes. Gemini also went on talking for ~10 s. |

The **<200 ms** barge-in target is more than **8×** tighter than the local measurement and about **50×** tighter than the Gemini measurement.

### What the stack already does (so the roadmap does not redo it)

- LiveKit EOU on top of Silero, with a configurable min/max delay.
- Late-transcript watchdog for batch STT that lands after VAD end (LiveKit 1.11 would otherwise skip the turn).
- Near-field gate, whisper language stickiness on short clips, confirm-word prompts (30/30 on the confirm bench).
- TTS sentence chunking and phrase cache on Kokoro.
- Fillers after `FILLER_MS` (default 400 ms) so a slow plan is not dead air.
- Rules fallback on stall, empty reply, invalid claim, wrong language, or N rejected tools (`LLM_TURN_TIMEOUT_MS`, demo sometimes set to 4 s).
- Per-turn traces (STT / plan / tool / TTS / total), dashboard p50/p95, SLO breach counts, and LiveKit's own EOU / STT / LLM TTFT / TTS TTFB events.
- `npm test` and `npm run eval` in CI (local rules planner only: no model, no secrets). Hard voice evals are **not** in CI.

---

## 2. Target latency budget

These budgets are **targets**, not measurements. They sum to a **<800 ms p95** voice-to-voice number on the same clock we use today (caller audio finished → first agent audio). They assume a **streaming** STT/TTS path, so STT work overlaps the caller's last words and only the tail after end-of-speech is on the clock.

| Stage | p95 budget | Why this size | Gap vs today (measured) |
| --- | --- | --- | --- |
| EOU / end-of-speech confirm | **150 ms** | Semantic EOU should be allowed to cut sooner than a 350 ms silence + 250–1600 ms delay, but not so soon that “large… Margherita” is split. | Demo EOU **888 / 1127 ms** (and 1601 ms p95 on the hard call). Need roughly **−700 to −1000 ms** on this stage alone. |
| STT tail (last partial → usable text) | **150 ms** | Streaming STT should already have a partial; the clock should only cover finalization, not the whole clip. | Batch whisper **530 / 756 ms** (demo) / confirm-bench **379 / 650 ms**. Most of that can overlap the utterance if STT is streaming. |
| Plan + tools | **200 ms** | Rules planner already does this in milliseconds. A small GPU model must land TTFT in this band, or the turn stays on rules / a prefetch. | Rules: **0.5 / 2.3 ms**. qwen2.5:3b on CPU: plan **p50 3.5 s**. Gemini's post-tool wait **0.7–0.9 s**. The 3B CPU path cannot meet this budget. |
| TTS time-to-first-audio | **150 ms** | First chunk of a streamed sentence, not the whole reply. Matches Piper uncached (~72–81 ms) and the ~100–130 ms first-sentence TTFB already seen here; tighter than uncached Kokoro read-backs (**376 / 408 ms**). | Cached lead-ins already beat this. New read-backs on Kokoro CPU do not. |
| Transport + jitter (return path) | **150 ms** | Local WebRTC should be well under this. A regional SIP hop plus a jitter buffer has to fit here too, or the other stages have to shrink. | **Unmeasured.** |
| **Total** | **800 ms p95** | | Clean local p95 is **1.15 s** (tiny n) to **4.79 s** under hard evals. The hard-eval p95 is dominated by EOU max, batch STT, noise, and a few very long turns — not by the planner. |

**Barge-in p95 < 200 ms**, from the start of the interrupting speech to the agent output actually stopping:

| Step | p95 budget |
| --- | --- |
| VAD detects overlapping speech | 50–80 ms |
| Policy (interrupt now, or wait for one transcribed word) | 0–50 ms |
| Cancel TTS / clear the jitter buffer | 20–50 ms |
| **Total** | **<200 ms** |

The current “wait for one word” policy is a **measured** safety/latency tradeoff. A <200 ms stop almost certainly means: trip on VAD energy first, then confirm it was a word, and **resume** the agent if it was chatter (the local path already tries to resume after a false interruption). That resume path would need a soak test; it is not a measured <200 ms result today.

---

## 3. Improvement path tiers

Each tier is additive in spirit: later tiers can keep the rules fallback, traces, and tool layer. Costs are **list prices**, not quotes, and **do not include** taxes or committed-use discounts. Speech rates below are **on top of** the existing hosting and telephony lines in [unit economics](../README.md#unit-economics) (Hetzner app VPS $10/mo budgeted; Twilio Elastic SIP Trunking US local number $1.15/mo + inbound $0.0034/min, [Twilio US SIP pricing](https://www.twilio.com/en-us/sip-trunking/pricing/us), fetched 2026-12-04). Outbound is not counted; this agent takes inbound orders. SIP itself is still **not run**.

### Tier A — Free / CPU, now

**What.** Stay on this box: faster-whisper + rules planner + Kokoro or Piper, LiveKit EOU, fillers, fallback. Tighten what we already have.

**Expected gains (estimate, except where noted).** The measured bottleneck is EOU + batch STT, not the planner. A tighter EOU max, earlier cut on short confirms, more cached spoken phrases, and (if it can be done on CPU) a streaming whisper decoder should be able to pull **clean** local p95 from ~1.15 s toward **~0.8–1.0 s**. That is an **estimate**. It will **not**, by itself, bring hard-eval p95 from **4.79 s** under 800 ms: that tail is noise, unanswered turns, and the 1600 ms EOU cap. Barge-in can get closer to 200 ms by tripping on VAD first; the one-word policy should stay as a confirmation, not as the only trigger. **Measured fact:** cached Kokoro lead-ins are already 3–5 ms TTFA; spending more cache on read-back openers is the same trick.

**Cost per minute.** **$0** for STT/TTS/planning on the local path, as today. App hosting and the list-price phone line are unchanged.

**Tradeoffs.** Still CPU-bound, still batch STT unless a streaming decoder is added. Free-form talk stays weak unless a model is introduced (the 3B CPU model is **measured** at multi-second plan times and fails Spanish). Accuracy in 5 dB chatter and short Spanish confirms is still an open miss in the hard evals.

### Tier B — One GPU, self-hosted

**What.** Put **streaming STT**, a **small low-latency LLM**, and **streaming TTS** on a single GPU next to the worker and `livekit-server`. Keep the same tools and the rules fallback. A realistic starting SKU is a dedicated inference box such as Hetzner **GEX45** (Intel i5-13500, 64 GB RAM, NVIDIA RTX PRO 4000 Blackwell SFF 24 GB), list **€214/mo excl. VAT**, **€0.3429/hour** excl. VAT, plus a **€209** one-time setup fee, [Hetzner GPU servers](https://www.hetzner.com/dedicated-rootserver/matrix-gpu/), fetched 2026-12-04.

**Expected gains (estimate).** Streaming STT removes most of the **0.4–0.9 s** post-utterance whisper wait (measured). A 3B-class model that takes **3.5 s p50 on this CPU** is the obvious GPU candidate; **estimate** TTFT in the 100–300 ms band on a 24 GB card, which is the only way a local *model* path fits the 200 ms plan budget. Streaming TTS on GPU should hold first audio at or under Piper's uncached **~80 ms**, including on new read-backs. Combined, a **warm, clean** turn in the **0.5–0.8 s** p95 region is a reasonable target to *measure*, not a result we already have. Hard-eval p95 still depends on EOU and noise, not only on silicon.

**Cost per minute (list, utilization-sensitive).** The card is a monthly (or hourly) box, not a per-minute API. Illustrative only: €214 / 1,000 min ≈ **€0.21/min** if this restaurant is the box's only load; €214 / (30 × 24 × 60) ≈ **€0.005/min** if the box were fully busy with calls all month. Real occupancy for a single restaurant is closer to the first number unless the GPU is shared across sites. VAT and the setup fee are extra. Speech models themselves are $0 once they run on that box.

**Tradeoffs.** Ops, drivers, and capacity planning land on us. One box is not HA. 24 GB is tight if STT, a 7B+ LLM, and TTS all want the GPU at once — the first design should pin budgets (for example: a small streaming STT, a 3B–8B instruct model, a light TTS) and **measure** contention. Data can stay on the box, which is the point of this tier.

### Tier C — Managed streaming STT / TTS (and optional hosted LLM)

**What.** Keep the LiveKit worker and the same tools; swap local speech for a streaming vendor already represented as a config change in this repo (`LIVEKIT_STT` / `LIVEKIT_TTS`, OpenAI-audio-shaped). LiveKit Inference list rates already used in [`src/costs.json`](../src/costs.json): Deepgram Nova-3 **$0.0048/min**, Deepgram Aura-2 **$0.018/min**, Gemini 3.8 Flash **$0.0029/min**, [LiveKit pricing](https://livekit.com/pricing). Deepgram's own pay-as-you-go card lists Nova-3 monolingual **streaming** at **$0.0048/min** as promo pricing (list **$0.0077/min**), [Deepgram pricing](https://deepgram.com/pricing), fetched 2026-12-04.

**Expected gains (estimate).** Streaming partials enable speculative tool calls (section 4) and should cut the measured **0.4–0.9 s** STT tail the same way a local streaming decoder would, without a GPU project. Hosted TTS typically publishes first-byte times in the tens of milliseconds; **not measured here**. A hosted small LLM at $0.0029/min is a way off the **3.5 s** CPU 3B plan, but **time-to-first-token on a restaurant prompt is unverified** in this repo.

**Cost per minute (list, voice only, no phone line).** STT + TTS ≈ **$0.0228/min** at the rates above (or **$0.0257/min** if Nova-3 reverts to the $0.0077 list). Plus **$0.0029/min** if the LiveKit Inference LLM is on. Plus existing hosting and Twilio inbound. At 1,000 min that is about **$23–$29** of speech/LLM APIs before the number and the VPS — the same order of magnitude already shown for Gemini Live audio in the unit-economics table.

**Tradeoffs.** Audio leaves the box. Vendor p95, studio-noise accuracy, and Spanish “Sí” are **unverified** on this eval set (the hard misses today are exactly those conditions). Promo STT rates may change (Deepgram's page presents $0.0048 as a reduced rate). You still have to get EOU and barge-in right; a faster transcriber does not fix a 1.6 s endpoint cap or a 10 s Gemini interruption.

### Tier D — Speech-to-speech models

**What.** An audio-in, audio-out model holds the turn and calls the same tools. This repo already runs **Gemini Live** (`gemini-2.5-flash-native-audio-latest` / `gemini-3.1-flash-live-preview`) on that path.

**Expected gains (measured first).** On this box, Gemini Live p50 is **1.5–1.8 s**, not sub-second, and is **slower** than the warm rules planner. Direct Live API, no tools, no LiveKit: **~1.2 s**. Reliability is a measured issue: short replies never heard (3 of 24 turns in one 8-call set), a ~15 s near-silent wait, a 16.8 s stall, and the 10.2 s barge-in miss above. A future, faster speech-to-speech model *could* beat a cascade if it emits audio in a few hundred milliseconds and interrupts cleanly — that is an **estimate** and would have to be measured with the same clock and the same hard scenarios.

**Cost per minute (list).** Google paid-tier Live audio **$0.005/min in + $0.018/min out = $0.023/min**, both directions billed for every call minute (upper bound: the agent does not talk the whole call). Text tokens for the prompt and tool results are not counted (**unverified**). Free tier: $0, but Google may use the data. [Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing). Plus hosting and the Twilio line.

**Tradeoffs.** Less control over when tools fire and when audio starts. Interruption and “did the model actually hear the yes?” have to be tested, not assumed — we already have one unsafe Gemini barge-in on the tape. A cascade (Tier B or C) plus the rules fallback is the safety net; speech-to-speech should degrade into that net, not replace it on day one.

---

## 4. Techniques that apply across tiers

**Streaming and speculative tool calls.** Today, the worker posts the caller's text when STT **finalizes**, then the planner runs (`src/voice/worker.ts`). With partial transcripts, a conservative add (item name + size already stable for N milliseconds) can start `add_item` or a menu lookup **before** EOU, and commit only if the final transcript still supports it. Wrong partials must roll back the same way the model-fallback path already rolls back a bad turn. **Not built; expected gain is an estimate:** tens to a couple of hundred milliseconds on add-item turns, more if it hides a slow LLM. Do not speculate `submit_order`.

**Prefetch and caching.** **Measured** to work: Kokoro cached lead-ins are 3–5 ms TTFA versus ~290–400 ms uncached. Extend the cache to read-back openers, confirm questions, and “I didn't catch that.” Prefetch TTS for the likely next state (size question, read-back) after `add_item` returns. Menu embeddings or compiled rules stay in process memory; they are already cheap.

**Semantic EOU.** Already on by default (LiveKit multilingual turn detector, min 250 ms, max 1600 ms). The measured demo EOU p50 of **~0.9 s** says the max and the silence floor still dominate. The work is to **tune and measure**: shorter max on short yes/no, longer max mid-order, and an explicit budget (section 2) rather than hoping the default lands under 800 ms. `TURN_DETECTOR=vad` is the A/B.

**Interruption handling.** Local barge-in is **measured** at ~1.8 s with “one word” confirmation; Gemini at 10.2 s. The target path: stop playout on VAD overlap, keep synthesizing into a discarded buffer, resume if the overlap was not a word, otherwise run a new turn. Jitter-buffer flush has to be part of the stop, or the caller still hears 50–100 ms of leftover agent audio.

**Jitter buffers.** Keep them short on the forward path (caller → agent) so EOU is not sitting on a long queue, and flush on barge-in. Size is environment-specific; **not measured** here. A 20–60 ms buffer is a common starting point to **measure** on a real SIP hop; it must fit in the 150 ms transport budget.

**Colocation and region.** Everything in this demo shares one box, so transport is not the story. A production worker, STT/TTS (or GPU), LiveKit, and the SIP egress should sit in the **same region** as the phone number. Crossing a continent twice will spend the 150 ms transport budget before any model runs. **Estimate**, not measured.

**SIP / PSTN.** Not run. The honest phone-line cost is already in the unit-economics table (Twilio US local $1.15/mo + $0.0034/min inbound). The latency work is: one region, one jitter budget, comfort-noise / PLC so a 20 ms gap is not a mid-word dropout (the audio QA gate already fails mid-speech digital zeros on the demo mix). Load-test the trunk at the planned calls-per-second, not only at 14 scripted scenarios.

---

## 5. Reliability for real-time

The tool layer already refuses a submit without a read-back and a yes, and it already hands a bad model to the rules planner. Real-time reliability is that plus **time**.

- **Timeouts.** `LLM_TURN_TIMEOUT_MS` exists (default 60 s; the demo has used 4 s). For a phone line, a plan timeout in the **1–2 s** range (and a first-audio timeout not much over the 800 ms SLO) is the one that matters. If it fires, play a filler or a short “one sec” (already supported at `FILLER_MS` 400) and fall back.
- **Fallbacks (measured).** qwen2.5:3b alone: 4/10 eval scenarios. With rules fallback: 6/10, and the gain was the two Spanish calls the 3B answered in English. Fallbacks must stay **sticky for the rest of the call** (they already are) and must roll back a half-finished turn (they already do).
- **Degradation ladder (proposed, not built as a single switch):** speech-to-speech → cascaded streaming STT + small LLM + streaming TTS → rules planner + local or cached TTS. Each step keeps the same tools. Drop down on timeout, error rate, or a circuit open — never drop **up** mid-call without a new greeting.
- **Circuit breakers.** If Gemini, a hosted STT, or a GPU worker error rate or p95 crosses a threshold, open the circuit for new calls (or for the rest of the current call) and send them down the ladder. Close only after a probe succeeds. **Not built.**
- **HA / multi-region workers.** State is one JSON file; the README already calls this out as not HA. The path is: Postgres (or equivalent) for call/order state, stateless app replicas, LiveKit as its own unit, regional workers next to SIP, and sticky dispatch so a mid-call failover is rare. Mid-call region failover is hard; design for **call-level** retry first.
- **Load and soak tests.** The hard evals are 14 (or 6) scripted calls, not a load test. Before a real trunk: soak for hours at expected peak CPS, with the noise beds we already have, and fail the run on p95/p99 SLO, unanswered-turn rate, or any unsafe commit. The audio QA gate ([`scripts/audio-qa.py`](../scripts/audio-qa.py)) should stay on every published take.

---

## 6. Observability

**Already in the repo.** Every turn can record STT / plan / tool / TTS / total. The dashboard shows p50/p95 per stage, SLO breaches, recent tool traces, and LiveKit's EOU / STT / LLM TTFT / TTS TTFB. Hard evals score order, safety, and voice-to-voice. CI runs `npm test` and the local `npm run eval` on every push.

**What would have to be added (no code in this change):**

- Treat **voice-to-voice p50/p95/p99** and **barge-in stop time** as first-class SLOs, not only `TURN_SLO_MS` on text turns.
- A p99 dashboard, not only p95 — the hard-eval tail (4.79 s local, 15.23 s Gemini) is the number a phone line will feel.
- Export the same traces to whatever is on call in production (the shape is already there).
- Eval gates: keep the local text eval in CI; run the **hard voice set** on a scheduled or pre-release box that has `livekit-server`, the speech server, and (when spend is accepted) Gemini. Do not pretend a free GitHub-hosted runner can do that. Fail a release on unsafe commits, on unanswered-turn rate, or on p95 over the 800 ms budget once the path is supposed to meet it.
- Alert on circuit-open, fallback rate, and STT “didn't catch that” loops (several hard-eval misses end that way).

---

## 7. Prioritized rollout

Order is “prove the budget on the path we already have,” then spend money only where the measurements say the leftover time is.

1. **Write the SLOs down and start reporting them** — voice-to-voice p50/p95/p99 and barge-in stop, next to the traces we already log. No new vendor required.
2. **Tier A on this CPU** — retune EOU min/max (especially short confirms), VAD-first barge-in with word confirmation after the stop, more TTS phrase cache, keep fillers and the rules fallback. Re-run the clean three-line bench and the 14 hard evals. **Stop and measure.** If clean p95 is still ≫ 800 ms, the leftover is almost certainly still EOU + batch STT.
3. **Streaming STT** — local (CPU or the Tier B GPU) or managed (Tier C, Nova-3 list/promo rates above). This is the first change that can overlap transcription with the caller's last words. Add speculative, rollback-safe tool calls only after partials are stable in the hard evals (noise is where partials will lie).
4. **Plan path under 200 ms p95** — stay on the rules planner for menu-bound turns where it is already correct; put a **GPU** small model (Tier B) or a hosted low-latency LLM (Tier C, $0.0029/min list via LiveKit Inference) behind the same tools, with the existing fallback. Do not put qwen2.5:3b on CPU on a live trunk (measured plan p50 3.5 s).
5. **TTS first audio under 150 ms even on new read-backs** — Piper, a GPU TTS, or managed Aura-2 ($0.018/min list). Keep the Kokoro cache where it already wins.
6. **Speech-to-speech as an A/B, not a cutover** — Gemini Live is already the adapter; it must beat the cascade on **this** clock and **these** hard scenarios, including barge-in, before it takes default traffic. Degrade down the ladder on stall or unsafe-tool rate.
7. **SIP in one region** — enable the Twilio (or equivalent) trunk next to the worker, measure transport and jitter for real, and confirm the unit-economics line against invoices. Soak-test CPS. Then, and only then, multi-region workers and HA state.

The acceptance test for “we met hard real-time” is not a single clean call at 0.81 s p50. It is the **hard eval set** (and a soak) with voice-to-voice **p95 < 800 ms**, barge-in **p95 < 200 ms**, **no unsafe commits**, and an unanswered-turn rate we are willing to publish.
