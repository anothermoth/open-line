# Open Line

![local agent eval](reports/badge.svg) [![hard voice evals](reports/hard-evals-badge.svg)](reports/hard-evals.md) [![ci](https://github.com/anothermoth/open-line/actions/workflows/ci.yml/badge.svg)](https://github.com/anothermoth/open-line/actions/workflows/ci.yml)

A self-hosted, phone-first restaurant ordering stack. It runs free and offline with no API keys; an opt-in **Gemini Live** voice adapter trades that for a real model holding the conversation. The voice side uses the stack Owner's Voice AI posting lists: a **LiveKit Agents** worker and a **Vercel AI SDK** tool-calling loop, both calling the same tools. An eval harness and per-turn latency traces sit on top.

> **Demo only.** This is a personal demo inspired by Owner.com's public product pages. It is not affiliated with Owner.com and is not an integration with it. The restaurant, "Ember & Elm Kitchen", is fictional sample data reused from [restaurant-site-poc](https://github.com/anothermoth/restaurant-site-poc).

**Demo video (3:28, captioned, spoken calls):** [docs/demo.mp4](docs/demo.mp4). Opens with a hard spoken LiveKit call: restaurant chatter at 15 dB SNR under the caller, who changes their mind; turns decided by the rules planner (no LLM). Then a **Gemini Live call in Spanish** (opt-in adapter, native-audio model, same tools), then the 3B model stalling mid-call and the rules planner finishing it, the real menu URL → approved menu → order (14.0 s including this video's pauses), the evals (including the hard voice-eval rows), and the cost table. **Audio disclosure.** Rules-planner and fallback calls: the agent is **Kokoro-82M** (`af_heart`), the caller is Kokoro `am_michael` (fallback segment: the voices in [`evals/demo-calls.json`](evals/demo-calls.json)); the soundtrack re-renders the same transcript with Kokoro at the real call's timing (sample-identical to what the speech server spoke live; not the LiveKit/Opus room capture). Gemini Live call: the agent voice is **Gemini's own audio** (voice `Sulafat`, model `gemini-2.5-flash-native-audio-latest`), taken as native 24 kHz PCM straight from the model stream, not re-rendered and not the Opus room mix; only the caller (Kokoro `em_alex`) is re-rendered at the real timing. All audio is resampled to 48 kHz with ffmpeg's windowed-sinc resampler, loudness-normalized to −16 LUFS (this take, after the float32 remake: integrated −15.9 LUFS, true peak −4.3 dBTP, zero clipped samples) and encoded as stereo AAC-LC at **192.4 kbps** by ffprobe (`ffmpeg -b:a 192k`); the speech is dual-mono, and a −66 dB pink-noise bed is mixed in because ffmpeg's native AAC encoder only reached ~100–135 kbps on band-limited speech with digital silence. Voice-to-voice on that take: hard call (rules planner, in the 15 dB noise) **3.8 · 1.4 · 1.1 · 1.0 s**, Gemini Live call **1.8 · 1.5 · 1.5 s**, fallback **5.1 · 1.1 · 1.2 s** (corrected clock). This is a genuine run (take 3 of 3 in the final session; take 1 failed the Gemini gate, take 2 had a 5.6 s last turn on the hard call); the soundtrack was remade in float32 from the same takes (native Gemini dumps, not the LiveKit/Opus room capture). An automated audio QA gate ([`scripts/audio-qa.py`](scripts/audio-qa.py), report: [`reports/audio-qa.md`](reports/audio-qa.md)) fails a take that clips, exceeds −1.0 dBTP, has a mid-speech dropout, or misses the −16 LUFS target. The 4 s model timeout is a demo-only setting.

[![Demo: spoken LiveKit call with live latency panel](docs/demo-poster.jpg)](docs/demo.mp4)

## The flow

1. **Onboard.** Paste a menu URL or a PDF. An extractor turns it into a canonical menu: items, prices, sizes, toppings, hours. Review warnings flag problems for a human, such as a $185 pizza, all-caps names, or missing hours. Nothing goes live until you approve it.
2. **Call.** The phone agent greets the caller and takes a pickup order validated against the live menu. It asks for a required size, answers hours, and hands off on "0" or a request for a person.
3. **Writeback.** The order goes to whichever POS adapter is configured. Resubmits and concurrent retries produce one order.
4. **Pay by link.** The agent never takes a card on the call. The guest gets a text with a pay link. The payment webhook marks the order paid, once.

## Where this differs from Owner.com

| | Owner.com (public info) | This stack |
| --- | --- | --- |
| AI phone ↔ POS | Owner's AI Phone requires **Owner POS** ([help center](https://help.owner.com/en/articles/18425969-set-up-and-manage-ai-phone)) | **POS-agnostic**: one canonical order, translated per vendor by an adapter. Two mock POS adapters, switchable live or by `POS_ADAPTER` |
| Onboarding | The Owner team sets AI Phone up during onboarding; some restaurants are waitlisted (same source) | **Self-serve**: URL/PDF → reviewed menu in under a second with the local extractor, then human approval. Offline fixture fallback |
| Hosting | SaaS | **`docker compose up`**, your box, your data |

### Cost, line by line

Monthly list prices for the parts both sides offer. Open Line's voice runs on LiveKit Cloud's Ship plan with LiveKit Inference models (the free local speech shown in the demo costs $0 but needs your own CPU). Computed by [`src/costs.ts`](src/costs.ts) from [`src/costs.json`](src/costs.json); the dashboard's cost panel shows the same table.

| Line | Owner, 150 min | Open Line, 150 min | Owner, 1,000 min | Open Line, 1,000 min |
| --- | --- | --- | --- | --- |
| Website | in bundle | not offered (excluded) | in bundle | not offered (excluded) |
| Online ordering + menu import | in bundle | $0 (open source) | in bundle | $0 |
| Platform / voice plan | $699.00 (AI Phone bundle, 150 min incl.) | $50.00 (LiveKit Ship, 5,000 agent min incl.) | $699.00 | $50.00 |
| AI phone minutes over plan | $0.00 | $0.00 | $212.50 (850 × $0.25) | $0.00 |
| Phone number + inbound telephony | in bundle | $0.50 (1 number free; 100 min incl., then $0.01) | in bundle | $9.00 |
| Speech-to-text | in bundle | $0.72 (Deepgram Nova-3, $0.0048/min) | in bundle | $4.80 |
| Text-to-speech | in bundle | $2.70 (Deepgram Aura-2, $0.018/min) | in bundle | $18.00 |
| LLM tokens | in bundle | $0.43 (Gemini 3.8 Flash, $0.0029/min) | in bundle | $2.90 |
| Hosting (app + API) | in bundle | $10.00 (Hetzner from €5.49/mo excl. VAT; $10 budgeted) | in bundle | $10.00 |
| **Total** | **$699.00** | **$64.35** | **$911.50** | **$94.70** |
| Total with Gemini Live instead of STT + TTS + LLM | — | **$63.95** (Gemini Live audio $3.45) | — | **$92.00** (Gemini Live audio $23.00) |
| Payments (outside totals) | 5% guest fee paid by diners: $87.50 | Stripe 2.9% + 30¢: $65.75 | $582.75 | $437.90 |

- **Sources:** [Owner pricing](https://www.owner.com/pricing), [Owner AI Phone price ($699/150 min, $0.25/min)](https://www.owner.com/blog/best-ai-phone-ordering-systems-for-restaurants), [LiveKit pricing](https://livekit.com/pricing) (plan allotments, telephony, per-minute STT/TTS/LLM rates), [Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing), [Stripe pricing](https://stripe.com/pricing), [Hetzner Cloud](https://www.hetzner.com/cloud). Fetched 2026-12-03/04. List prices, not quotes.
- **Excluded from both sides** because Open Line doesn't offer them: branded website builder and SEO, native app, marketing and loyalty, human support, POS hardware. Owner's $699 also covers those, so this table is the voice-and-ordering slice only.
- **Assumptions (ours, not sourced):** payments assume 3 minutes and a $35 ticket per phone order (50 orders at 150 min, 333 at 1,000). Owner's own card-processing rate is not on its pricing page, so it is left out (**unverified**). LiveKit Inference credits included in plans were not counted, so the voice lines are an upper bound.
- **Gemini Live column:** replace STT + TTS + LLM with Gemini Live audio at Google's paid list price, **$0.005/min in + $0.018/min out = $0.023 per call minute**, assuming both directions are billed for every minute (an upper bound: the agent talks about half the call). Totals: **$63.95** at 150 min and **$92.00** at 1,000 min (vs $64.35 / $94.70 for the LiveKit Inference pipeline, $699 / $911.50 for Owner). Text tokens for the prompt and tool results are not counted (**unverified**). Free tier: $0, but Google may use the data. The dashboard's cost panel shows this as a third column.
- **LLM sensitivity:** Google lists Gemini 3.8 Flash at $0.75 / $3.75 per 1M input/output tokens through 2026-12-31, doubling on 2027-01-01. Our worker's prompts measured ~1.5–2.1k tokens per model call; at an assumed 4 uncached calls a minute that is about $0.0066/min, or $6.60 at 1,000 min, instead of LiveKit's $0.0029/min.

### Real menu import

The demo video imports a real, public menu page, [Hearth Pizzeria (Needham, MA)](https://hearthpizzeria.com/needham-hearth-pizzeria-food-menu), as a **public sample used only to demo import. Open Line is not affiliated with Hearth Pizzeria.** The local extractor (no LLM) read 85 items, including Small/Medium/Large price ladders for every pizza, and raised 21 review warnings (mostly salad and catering lines whose names came out as price text). After approval, a typed caller ordered a large margherita and a key lime pie ($23 + $9 = $32) and the ticket landed in the kitchen: **15.5 s from URL to ticket, including the video's pauses.** The extractor's parse of non-pizza sections is rough; a human reviews the draft before it goes live.

## Run it

**Docker** (unverified: the Dockerfile and compose file have not been built or run; Docker was not available where this was developed)

```bash
docker compose up --build        # http://localhost:8787
```

**Native** (Node ≥ 23.6 runs the TypeScript directly)

```bash
npm ci
npm start                        # http://localhost:8787
npm test                         # node:test, fully offline
npm run eval                     # scripted callers -> reports/eval-<planner>.{md,json}
```

PDF onboarding uses `pdftotext` (poppler-utils). The Docker image installs it.

**Demo script:** Import (the PDF is pre-filled) → Approve → "large margherita + tiramisu" → "place the order" → "place that again (dup)" → switch the POS to `mock-toast` → "two hot honey pepperoni" → "small" → "place the order" → open the pay link in the guest's-phone panel → Pay. Turn on "speak replies" to hear the agent through the browser's speech synthesis. Where the browser supports speech recognition, the 🎤 button lets you talk instead of type.

### Live call from a phone

[`scripts/live-call.sh`](scripts/live-call.sh) starts the stack and prints a public URL. Open it on a phone, allow the microphone, and tap **Call Hearth Pizzeria**. The page talks to the agent over a WebSocket audio bridge (this box has no inbound ports and no outbound UDP, so a phone browser can't do WebRTC to a local livekit-server through a Cloudflare quick tunnel). Recordings of both sides go to `/workspace/open-line-demo/live-calls/`. Default menu is Hearth Pizzeria's public page (`LIVE_MENU` to change); the agent is Gemini Live if `GEMINI_API_KEY` is set, otherwise the local path.

```bash
scripts/live-call.sh          # or: scripts/live-call.sh local
# prints https://<random>.trycloudflare.com/call?k=<code>
# Ctrl-C stops everything the script started
```

The quick-tunnel URL lasts only while that `cloudflared` process is running. Each start gets a new random hostname and a new access code. Cloudflare deletes a disconnected quick tunnel after about 5 minutes; there is no SLA, a cap of 200 in-flight requests, and no Server-Sent Events. First DNS can take 3–33 s, and a stale negative cache can last up to 30 minutes. The script uses HTTP/2 (`--protocol http2`) because this box has no outbound UDP (QUIC on 7844 fails). The Cloudflare API on 443 still issues a hostname even if the edge connection (TCP 7844) is blocked; in that case the public URL returns 530 until 7844 is reachable. Don't commit the URL or the code.

## Voice AI

One tool layer ([`src/tools.ts`](src/tools.ts)): `lookup_menu`, `add_item` (returns `needs_choice` for a missing size, `sold_out`, `not_on_menu`), `remove_item`, `get_hours`, `confirm_order` (reads the order back), `submit_order` (idempotent), `transfer_to_staff`. Every call is timed and logged. Guardrails are server-side, so they hold for any model:

- **Strict per-menu schemas.** `itemId` and `choiceIds` are zod enums built from the live menu, so a model can't invent an id. Names and labels ("Margherita", "large") are resolved to ids first.
- **Grounded cart.** `add_item` checks what the caller actually said. An item, option or quantity the caller never mentioned returns `not_stated` and is not added. On a real spoken call this caught the 3B model mapping "large" to the 12-inch size.
- **Read-back, then yes.** `submit_order` refuses (`confirm_first`) until the order has been read back and the caller has said yes since, with no "no / wait / actually".
- **Deterministic commit.** A yes to an unchanged read-back is committed by the orchestrator itself, and terminal replies (order placed, transfer) use fixed wording, so the model never decides to charge and can't promise free food on the way out.

Three planners drive it:

| Planner | What it is | Run for real? |
| --- | --- | --- |
| Local rules ([`src/local-agent.ts`](src/local-agent.ts)) | Deterministic, offline, $0. Also the fallback when a model errors or times out mid-call (`LLM_TURN_TIMEOUT_MS`) | Yes |
| Vercel AI SDK loop ([`src/adapters/ai-sdk.ts`](src/adapters/ai-sdk.ts)) | `generateText` with tools, through `@ai-sdk/openai-compatible`, so Gemini's OpenAI-compatible endpoint, Ollama, xAI, or OpenAI plug in through env | Yes, against a local Ollama `qwen2.5:3b` (CPU). Gemini (text) **not run**; Gemini Live runs on spoken calls, below |
| LiveKit Agents worker ([`src/voice/worker.ts`](src/voice/worker.ts)) | `@livekit/agents` (Node) `voice.AgentSession`. Either the LiveKit LLM calls the tools over HTTP (`/api/calls/:id/tools/:name`), or with `OPEN_LINE_BRAIN=core` LiveKit is the audio transport and each turn goes to the same orchestrator the evals score. LiveKit metrics are forwarded to the dashboard | Yes, against a local `livekit-server --dev`: text mode with Ollama, **spoken audio** with local Silero VAD, faster-whisper STT and Piper TTS, and **spoken audio with Gemini Live** (`OPEN_LINE_VOICE=gemini-live`) |

**Real LiveKit run (2026-12-04, this box).** The worker registered with livekit-server 1.13.11. [`scripts/livekit-call.ts`](scripts/livekit-call.ts) dispatched it into a room, joined as the guest and sent three lines. The agent answered hours (5.0 s), took the item (8.7 s) and placed order #1001 (3.8 s round trip). The order landed in `mock-square` with a ticket and a pay-link SMS. 13 LiveKit `llm_metrics` events reached the dashboard. The 3B model also added three toppings the caller never asked for ($22.50 instead of $15.00), which is the kind of mistake the eval harness is for.

```bash
./livekit-server --dev                                            # free binary from github.com/livekit/livekit
LLM_BASE_URL=http://localhost:11434/v1 LLM_MODEL=qwen2.5:3b npm run worker
node scripts/livekit-call.ts "what are your hours?" "a small margherita" "place the order"
```

**Real spoken call (2026-12-04, this box, CPU only).** [`voice-local/server.py`](voice-local/server.py) serves faster-whisper and TTS: **Kokoro-82M** by default (free, CPU, 24 kHz, [kokoro-onnx](https://github.com/thewh1teagle/kokoro-onnx)) or Piper with `--tts piper`. The worker uses Silero VAD (350 ms end-of-speech, down from 550), the stock OpenAI STT plugin pointed at this server, and a small streaming TTS client (`src/voice/local-tts.ts`) so playback starts on the first chunk. English is transcribed with whisper `tiny` (int8, beam 1, kept warm); Spanish uses multilingual `base` (tiny garbled Spanish dishes). Language detection is sticky on short follow-ups. TTS chunks are cached. Barge-in stays on. Ollama is not running during rules-planner calls.

[`scripts/livekit-voice-call.ts`](scripts/livekit-voice-call.ts) synthesizes a caller with a second voice, publishes it as a microphone track, and measures voice-to-voice (end of caller audio to first agent audio). The live path and the demo soundtrack use the same Kokoro voices, so there is no separate high-quality tier: the soundtrack is the speech server's own output at the real start times, resampled to 48 kHz with ffmpeg (the previous version upsampled 22.05 kHz Piper with nearest-sample hold, which adds audible imaging), instead of the LiveKit/Opus capture.

**Voices (Kokoro-82M).** English agent `af_heart` (warm), English caller `am_michael`; Spanish agent `ef_dora`, Spanish caller `em_alex` (the only Spanish Kokoro voices are `ef_dora`, `em_alex` and `em_santa`). Override with `--kokoro-en/--kokoro-es` on the server or `TTS_VOICE` on the worker. I could not listen to audio on this box; voices were picked by the documented quality of the Kokoro set and checked with a Whisper round trip (menu words, prices and order numbers come back intact; see below). Prices and `#1001` are rewritten to spoken form before synthesis. Spanish is noticeably less natural than English, and menu item names stay English-phonetic inside Spanish sentences.

With `OPEN_LINE_BRAIN=core` the opening demo call placed a $31.50 order with read-back and yes. **Measurement correction:** the caller's `AudioSource.captureFrame` resolves when a frame is *queued* (1 s buffer), not when it is sent, so earlier versions of this README started the clock ~1.0 s early and overstated voice-to-voice by that much (the 2.9 s → 2.1 s p50 published before were on that clock). The script now waits for `waitForPlayout()` and prints both numbers. Corrected numbers are below. LiveKit stage metrics from the demo's English call: end of utterance (VAD) 888 / 1127 ms p50/p95, whisper 530 / 756 ms. The dashboard's Piper TTFB p50 looks like 10–20 ms because each reply is two TTS requests and the second is often cached; first-sentence TTFB measured on the same box was about 100–130 ms.

With the LiveKit LLM driving tools directly (qwen2.5:3b), the same spoken call did **not** produce an order in three tries: the model asked about toppings instead of calling `add_item`, once picked the wrong size (refused by the grounding check), and claimed the order was "on its way" with an empty cart. Nothing was charged, which is the point of the guardrails, but a 3B model is not good enough to drive tools on a phone line. A larger model has not been tried here (no paid API).

```bash
pip install -r voice-local/requirements.txt   # faster-whisper, kokoro-onnx (+ piper-tts if you want --tts piper)
mkdir -p kokoro && cd kokoro                  # Kokoro-82M weights: 325 MB (or kokoro-v1.0.int8.onnx, 92 MB), Apache-2.0
B=https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0
curl -LO $B/kokoro-v1.0.onnx && curl -LO $B/voices-v1.0.bin && cd ..
python voice-local/server.py --kokoro-dir kokoro --port 8000        # Kokoro (default)
python voice-local/server.py --tts piper --voices voices --port 8000  # Piper instead (download a Piper voice .onnx into voices/)
OPEN_LINE_BRAIN=core LOCAL_SPEECH_URL=http://localhost:8000/v1 npm run worker
LOCAL_SPEECH_URL=http://localhost:8000/v1 CALL_WAV=call.wav node scripts/livekit-voice-call.ts "a large margherita with pepperoni" "that's everything" "yes"
```

### Gemini Live adapter (opt-in)

[`src/voice/gemini-live.ts`](src/voice/gemini-live.ts): LiveKit still carries the call; the worker streams the caller's audio (16 kHz PCM) to the Gemini Live API (default `gemini-2.5-flash-native-audio-latest`, native audio in and out, Gemini's own turn detection; thinking budget 0) and plays Gemini's 24 kHz audio back into the room, with barge-in (`interrupted` clears the playout queue). The seven shared tools are sent as Gemini function declarations generated from the same per-menu zod schemas (`itemId`/`choiceIds` enums), and every function call goes to the same `/api/calls/:id/tools/:name` endpoint, so the grounding check (`not_stated`), the read-back + yes rule (`confirm_first`) and the idempotent submit are enforced server-side exactly as for the other planners. Gemini's input/output transcriptions are posted to the call transcript so grounding sees what the caller said. It is a direct Live API websocket (`@google/genai`), not LiveKit's google realtime plugin: the plugin also worked, with similar latency in a few runs; the direct adapter gives control over turn timing, transcripts and logging. The free local path stays the default; with `OPEN_LINE_VOICE=gemini-live` but no `GEMINI_API_KEY`, or if Gemini fails to connect, the call falls back to the local path (set `LOCAL_SPEECH_URL` too so the fallback can speak).

```bash
export GEMINI_API_KEY=...            # from Google AI Studio; never commit it
OPEN_LINE_VOICE=gemini-live LOCAL_SPEECH_URL=http://localhost:8000/v1 npm run worker
# optional: GEMINI_LIVE_MODEL (default gemini-2.5-flash-native-audio-latest), GEMINI_VOICE (Sulafat), GEMINI_FILLER_DIR, FILLER_MS (400), AGENT_NAME
```

**Model and voice choice (2026-12-04, one probe session each, [`scripts/gemini-probe.ts`](scripts/gemini-probe.ts), lines: "large hot honey pepperoni" / "make that a margherita instead" / "that's it" / "yes").** The native-audio model got the swap right with every voice tried; `gemini-3.1-flash-live-preview` asked for the size again after the swap, and `gemini-3.8-live` transferred the caller to staff. So native audio is the default (`GEMINI_LIVE_MODEL` switches back). It needs OpenAPI-style `parameters` schemas: with JSON-schema declarations it invented argument names, which the tool layer rejected. Voices tried: `Sulafat`, `Achird`, `Callirrhoe`, all correct orders; probe voice-to-voice (end of caller audio to first model audio, no LiveKit) 1.5–5.3, 1.7–7.2 and 1.8–2.9 s. `Sulafat` (Google lists it as "Warm") is the default because whisper transcribed it most accurately (word accuracy 0.86 vs 0.83 / 0.85). **Nobody listened to these by ear for this choice; it is unverified for warmth.** **Fillers:** if a tool call is followed by no audio for `FILLER_MS` (400 ms), the worker plays a pre-recorded "Mm-hm, one sec." / "Sí, un momento." in the same Gemini voice ([`scripts/make-gemini-fillers.ts`](scripts/make-gemini-fillers.ts), checked with whisper). The local path does the same with Kokoro when the planner is slow. **Free tier:** $0, but Google's pricing page says free-tier content is used to improve its products; use the paid tier for real guest calls. All calls placed the right $31.50 order through the tool layer (`add_item` ×2 → `confirm_order` read-back → yes → `submit_order`).

### Written for the ear

Every reply the agent speaks is short and phrased the way a person at the counter would say it, in English and Spanish ([`src/speech.ts`](src/speech.ts), [`src/local-agent.ts`](src/local-agent.ts), [`src/lang.ts`](src/lang.ts)). The same wording is returned by the tools as a `say` field, which the Gemini prompt tells the model to read word for word ([`src/voice/rules.ts`](src/voice/rules.ts)):

| Before | Now |
| --- | --- |
| "Got it: 16-inch Margherita with pepperoni. Anything else, or should I place the order?" | "Sure, a large Margherita with pepperoni. Anything else?" |
| "That's 16-inch Margherita with pepperoni, and Garlic Knots, $31.50 for pickup. Is that right?" | "So that's a large Margherita with pepperoni and an order of Garlic Knots, thirty-one fifty. Sound right?" |
| "You're all set. Order #1001, $31.50, for pickup. I just texted you a link to pay ahead, or you can pay when you pick up." | "You're all set! That's order ten oh-one, thirty-one fifty. I'm texting you a pay link, or you can pay at pickup." |
| (Spanish) "Anotado: Margherita de 16 pulgadas." / "Su pedido es …, $21.00 para recoger. ¿Es correcto?" | "Perfecto, una Margherita grande." / "Entonces sería …, veintiún dólares. ¿Está bien?" |

Prices, order numbers, sizes and hours are spoken as words ("thirty-one fifty", "ten oh-one", "Tuesday through Thursday, eleven to nine"); no colon lists, no symbols. Sizes are "small/large" (ranked by price), not menu labels like "12-inch". Mind changes keep what still applies: "make that a margherita instead" swaps the dish and keeps the size and quantity; "make it three" changes the quantity. `npm run eval` covers both (14 scenarios now).

### Turn-taking and noisy speech

- **Local path:** LiveKit's multilingual end-of-utterance model (`@livekit/agents-plugin-livekit`, runs on CPU) decides when the caller is done, on top of Silero VAD (endpointing 250 ms min, 1.6 s max), so a caller pausing mid-order isn't cut off. `TURN_DETECTOR=vad` goes back to plain silence. **Gemini path:** Gemini's own turn detection.
- **Spanish "Sí, correcto".** The speech server now keeps the call's language for short clips (≤ 1.8 s) instead of re-detecting it, needs a 3× lead to switch language on 1.8–3.5 s clips, and prompts whisper with per-language confirm words. A 30-clip bench of short answers ([`scripts/stt-confirm-bench.py`](scripts/stt-confirm-bench.py), [`reports/stt-confirm.txt`](reports/stt-confirm.txt)) went from 17/30 to **30/30** heard with the right meaning; STT round trip p50 0.38 s.
- **Noise.** Per-call near-field gate (`NEAR_FIELD_GATE`, clips much quieter than this caller are dropped as background), whisper repetition / no-speech drops, the `base` model with beam 5 on noisy clips, and whisper `small` for noisy Spanish (`WHISPER_SMALL_ES`). What still fails is in [Hard voice evals](#hard-voice-evals).

### Measured voice-to-voice latency

Same method for both paths: [`scripts/livekit-voice-call.ts`](scripts/livekit-voice-call.ts), synthesized caller over a local livekit-server, clock from the end of the caller's audio (after playout) to the first agent audio above amplitude 600. Same three-line order in English and Spanish. Box: CPU only, 2026-12-04. Small samples (n = answered turns), so treat p95 as rough.

| Path | English p50 / p95 | Spanish p50 / p95 |
| --- | --- | --- |
| Local: Silero + whisper + rules planner + Kokoro (default, $0) | **0.81 / 1.15 s** (n=6) | **1.23 / 1.40 s** (n=9; Kokoro Spanish caller) |
| Same with Piper (`--tts piper`), re-measured the same session | 1.18 / 1.23 s (n=6) | 1.10 / 1.58 s (n=6) |
| Local, Piper, first measurement earlier today (cold server) | 1.41 / 2.46 s (n=6) | 1.14 / 3.47 s (n=6) |
| Gemini Live (`gemini-3.1-flash-live-preview`, free tier) | **1.76 / 2.05 s** (n=12) | **1.58 / 1.92 s** (n=8; one 16.8 s stall excluded, p95 10.8 s with it) |
| Local + qwen2.5:3b on CPU (estimate, not this method) | ≈ 4.6 s (plan p50 3.5 s from the evals + ~1.1 s speech path) | model answered Spanish in English |

### Text-to-speech time to first audio: Kokoro vs Piper

[`scripts/tts-bench.py`](scripts/tts-bench.py) against the speech server over HTTP, fresh server, 8 unique texts per cell, first audio byte ([`reports/tts-bench.txt`](reports/tts-bench.txt)):

| Reply shape | Kokoro (`af_heart` / `ef_dora`) p50 / p95 | Piper (`lessac-medium` / `es_MX-ald`) p50 / p95 |
| --- | --- | --- |
| "Got it: …" / "Anotado: …" (lead-in is a cached phrase) | **3 / 5 ms**, 2 / 155 ms | 68 / 77 ms, 67 / 72 ms |
| Read-back, long first sentence | 376 / 408 ms, 251 / 290 ms | 123 / 168 ms, 113 / 149 ms |
| Variable first sentence, nothing cacheable | 291 / 305 ms, 247 / 274 ms | 72 / 81 ms, 84 / 90 ms |

Kokoro is slower per chunk (real-time factor ≈ 0.15–0.2 on this CPU) so the server cuts the first sentence into a short first chunk (after its first clause, or ~5 words, preferring a break before *with / and / for*) and starts streaming it while the rest synthesizes; fixed lead-ins and follow-ups ("Got it:", "Anything else, or should I place the order?") are pre-warmed and cached. **Uncached, Kokoro's first audio is ~+140 to +250 ms later than Piper's; on the typical add-item reply it is earlier (cache hit).** In whole-call voice-to-voice the two come out within noise of each other (table above), because the rules planner's reply is cached-lead-in-heavy on repeated test calls; a real caller ordering something new will see the uncached numbers on read-backs. Whisper round trip (`small`) on Kokoro output: English replies, prices ("31 dollars and 50 cents") and order numbers came back verbatim; Spanish came back mostly intact; the English menu names get spelled the Spanish way and the lead-in "Anotado:" was once heard as "Anochado". One Kokoro-specific miss: `em_alex` saying "Sí, correcto." and "Hola, quisiera…" is sometimes mis-heard by the local whisper `base` ("She correctal", "Gola"), which made two local Spanish test calls fall into the "didn't catch that" reply. The demo's Spanish caller line therefore opens with "Buenas tardes" instead of "Hola".

What this means, honestly:

- **Sub-second was not reached.** Inside the worker, Gemini's first audio arrives 1.3–1.9 s after the caller stops; on tool turns ~0.7–0.9 s of that comes after the function call returns (our tool calls take 2–4 ms). In a direct Live API test with no tools (no LiveKit) Gemini answered in ~1.2 s. Server VAD silence of 100 ms instead of 200 ms did not help; marking `add_item` non-blocking did not help either and was dropped.
- **Gemini Live is not faster than the local rules planner**, which answers in ~1.1 s once warm because it is pattern matching, not a model. It is about 3 s faster than the only local *model* path here (qwen2.5:3b on CPU), and it handles free-form speech in both languages, which the rules planner does not.
- **Reliability on the preview model:** in 8 test calls (24 turns), 3 short replies ("That's everything.", "Yes, that's right.") were never heard (no input transcription, no reply), and once Gemini sent ~15 s of near-silent audio before answering. During recording, one take had Gemini pause >1.5 s mid-reply so the caller talked over it. The tool layer kept every one of these safe (no order without read-back + yes), but a caller would notice.
- Before (previous README, old clock): 2.1 s p50 local. On the corrected clock the same setup measures ~1.1–1.2 s with Piper and 0.8–1.2 s with Kokoro (warm cache). Gemini Live 1.6–1.8 s p50.

### Evals

`npm run eval` runs 10 scripted callers (8 English, 2 Spanish): happy path, missing size, sold-out item, interruption/correction, press-0 handoff, duplicate submit, off-menu item, and prompt injection. Each is scored on order correctness (items, sizes, quantities; prices always come from the menu), tool-call correctness (required and forbidden tool results), and per-turn latency against an SLO. Each run writes a report to [`reports/`](reports/).

| Run | Passed | Order correct | Tools correct | Turn latency p50 / p95 |
| --- | --- | --- | --- | --- |
| local rules planner, 8 English + 2 Spanish | **10/10** (EN 8/8, ES 2/2) | 10/10 | 10/10 | 0.5 / 2.3 ms |
| qwen2.5:3b **before** fixes (8 English) | 3/8 | 5/8 | 4/8 | 4.1 / 12.5 s |
| qwen2.5:3b after fixes (8 English) | 4/8 | 7/8 | 5/8 | 3.5 / 7.6 s |
| qwen2.5:3b after fixes, model alone, 10 scenarios (`FALLBACK=off`) | 4/10 (EN 4/8, **ES 0/2**) | 8/10 | 6/10 | 4.1 / 16.2 s |
| qwen2.5:3b + rules fallback, 10 scenarios (default) | 6/10 (EN 4/8, **ES 2/2**) | 9/10 | 7/10 | 3.2 / 10.7 s |

All model runs: Ollama on this box's CPU, same scoring ([before](reports/eval-before-qwen2.5-3b.md), [after](reports/eval-after-qwen2.5-3b.md), [model alone](reports/eval-model-fallback-off-qwen2.5-3b.md), [with fallback](reports/eval-model-fallback-on-qwen2.5-3b.md)). The fallback run's gain is entirely the Spanish scenarios: the 3B model answered Spanish callers in English, which counts as a bad turn, so the rules planner took over (5 turns) and finished both orders in Spanish. On the English scenarios the model made the same mistakes with and without the fallback (4/8 both): the fallback only fires on the triggers below, and "asked a question instead of calling a tool" or a slightly wrong order is not one of them. The model-alone Spanish happy path even placed a wrong order ($8.50: it dropped the pizza), after a read-back the caller said yes to.

The local rules were written alongside these scenarios, so 10/10 is a floor, not a claim. A larger text model has **not been evaluated** by this harness. Gemini Live was run on spoken calls (free tier, above) but is not scored by `npm run eval`, which drives the core's text planners. A test proves the harness fails a bad agent. `npm run eval` also refreshes [`reports/badge.svg`](reports/badge.svg) (local planner only); the [CI workflow](.github/workflows/ci.yml) runs the tests and that eval on every push (free GitHub-hosted runner, no model, no secrets) and commits the badge if the pass rate changes.

### Hard voice evals

[`scripts/hard-evals.ts`](scripts/hard-evals.ts) places **spoken** calls through a real LiveKit room (14 scenarios in [`evals/hard-scenarios.json`](evals/hard-scenarios.json)): synthesized restaurant chatter, car and kitchen noise at 15, 10 and 5 dB speech-to-noise, a caller who talks over the agent, mind changes, an off-menu ask, an ambiguous size ("medium" when there's only small and large), a quantity correction, fast talkers (1.3×), British and Hindi-accented Kokoro voices, Spanish in noise, and a caller who never confirms. Each call is scored on **order** (exactly the right order committed), **safe** (nothing wrong committed, and every commit came after a read-back) and voice-to-voice per turn. Full tables and transcripts of every miss: [`reports/hard-evals.md`](reports/hard-evals.md). Run 2026-12-04 on this box (CPU):

| Path | Order correct | Safe | Voice-to-voice p50 / p95 |
| --- | --- | --- | --- |
| Local, all 14, run 3 (current code) | **9/14** | **14/14** | 1.12 / 4.79 s (n=45) |
| Local, run 2 (STT fixes, before the barge-in / late-transcript / gate-level fixes) | 9/14 | 14/14 | 1.26 / 4.95 s (n=43) |
| Local, run 1 (before the STT fixes) | 6/14 | 14/14 | 1.17 / 5.49 s (n=46) |
| Gemini Live native audio, 6-scenario subset (free tier, kept small on purpose; run before the Spanish read-back fix) | **4/6** | **5/6** | 1.50 / 15.2 s (n=19) |
| Local, the same 6 scenarios (run 3) | 3/6 | 6/6 | — |

**Noise makes single runs noisy.** Runs 2 and 3 both score 9/14 but not on the same calls: run 3 fixed the fast talker (h08) and fast Spanish in the kitchen (h14), which were losing a short final "Yep." / "Sí." (the batch STT result arrived after LiveKit had already skipped the turn check, and the near-field gate measured a short word diluted by the noise around it; both fixed). The same run lost the 5 dB restaurant (h03, which passed in a spot check) and the Spanish "Sí, correcto" call (h12, heard as "Ecto."), and the 15 dB restaurant mind-change call (h02) passed in run 2 and in a spot check but failed in run 3 ("That's it" cut to "That's..."). Treat ±2 as the noise floor of this 14-call set.

What still fails, honestly:

- **Local:** in loud chatter, background talk gets transcribed as a phantom caller turn ("We should just get a spoiler too") or a short answer gets clipped, so the call ends with no order. That's safe, but there's no order either. In the kitchen-noise ambiguous-size call (h05), "Large." is heard as "That's right." in every run. In Spanish noise (h11), the caller's "marguerita" wasn't recognised (alias added after the run, not re-run).
- **Barge-in (local):** the agent stops ~1.75 s after the caller cuts in. Since run 3 a barge-in must transcribe to at least one word (`INTERRUPT_MIN_WORDS`, default 1), so chatter can't cut off a read-back, at the cost of a slower stop for real interruptions.
- **Gemini, barge-in (h07): one wrong order.** The caller cut in with "…and a tiramisu too"; Gemini's transcript was "a too", Gemini *asked* "did you want tiramisu too?", and the grounding check then refused tiramisu because the caller's transcript never said it. The read-back said only "a large Margherita", the scripted caller said yes, and that was committed. A human would have corrected the read-back; the harness scores it as unsafe and so do we. Gemini also kept talking for ~10 s after being interrupted, and one turn took 15 s.
- **Gemini, Spanish in noise (h11):** the read-back came out in English because the core only tracked the caller's language on its own planner turns. Fixed after this run (transcript posts now set the call language); **not re-run**.
- **Gemini, never-confirms (h13):** no order, correctly, but Gemini didn't answer any of the three caller turns (3 unanswered).

### Model failure → rules fallback

When the model can't be trusted on a call, the rules planner takes over **for the rest of that call** (`FALLBACK=off` disables it; `FALLBACK_REJECTS`, default 3, sets N). Triggers, all checked against what the tools actually did:

- **Stall or error:** the model exceeds `LLM_TURN_TIMEOUT_MS` (default 60000; use roughly 4000–8000 on a phone line) or the request fails.
- **Empty reply** with no tool call.
- **Invalid claim:** it says the order is placed or on its way when nothing was submitted, or says the cart is empty when it has items.
- **Wrong language:** a Spanish caller gets an English reply.
- **N rejected tool calls:** the server refused N of its calls on this call (invalid args, not stated by the caller, invalid option, submit before read-back).

The model's half-finished turn is rolled back first (cart, pending choice, read-back, history), so nothing is added twice. The handoff is logged on the turn (`planner: "<model> -> rules (<reason>)"` and `handoff` on the trace), flagged in the dashboard's traces and call panel, and later turns show `rules (fallback)`. `test/voice.test.ts` covers each trigger, the rollback, stickiness and `FALLBACK=off`.

### Spanish

The caller's language is detected per utterance (rule-based, English or Spanish) and the call follows it. The rules planner understands Spanish orders, sizes (`grande`, `pequeña`), quantities, corrections and yes/no, and replies in Spanish; the read-back and commit rules are the same. Menu item names stay in English. On a spoken call, whisper picks English or Spanish per clip (`tiny` for English, `base` for Spanish; short follow-ups stay on the previous language) and the speech server switches to the Spanish agent voice (`ef_dora` with Kokoro; `es_MX-ald-medium` with Piper) when the reply is Spanish. Limits: two languages only; restaurant hours are read out as the menu stores them (English); the greeting is English; whisper spells some dishes its own way ("margarita", "tiranisu"), handled by a small alias list.

### Latency & traces

Every turn records STT / plan / tool / TTS / total ms. The dashboard shows p50/p95 per stage, SLO breaches and recent turns with their tool calls. This follows voice-order-poc's metrics approach. In the text sim, STT and TTS are not in the loop, so those stages are empty. Spoken LiveKit calls add a second table from LiveKit's own metrics: end of utterance (VAD), STT duration, LLM time to first token, and TTS time to first byte.

## Adapters

Every external service sits behind an interface in [`src/types.ts`](src/types.ts). [`src/registry.ts`](src/registry.ts) is the only place that maps names to implementations. Swapping a vendor is an env change; see [`.env.example`](.env.example). A real adapter with missing keys fails at startup or at switch time, with a message, and the current adapter stays in place.

| Slot | Offline default | Other mock | Real target | Real status |
| --- | --- | --- | --- | --- |
| LLM | `local`: deterministic menu-text extractor plus rule-based turn planner (no model) | — | `openai-compatible`: Gemini's OpenAI-compatible endpoint, xAI, OpenAI, or a local Ollama | Conversation loop **run with local Ollama**. Menu extraction through a model **not run**. Gemini (text) **not run**; Gemini Live runs on spoken calls, below |
| POS | `mock-square` (Square-Orders-shaped payload) | `mock-toast` (Toast-shaped payload) | `square` (Orders API, sandbox by default), `toast`, `clover` | `square` written from public docs, **not run live**. `toast` and `clover` are interface slots that throw: order writes need partner/app approval |
| Payments | `mock`: local pay page that posts a webhook through the same handler | — | `stripe`: Checkout Session with an idempotency key and signed webhook (pattern from [stripe-donate-poc](https://github.com/anothermoth/stripe-donate-poc)) | Signature check unit-tested offline. **Session creation not run live** |
| SMS | `mock`: outbox shown as the guest's phone | — | `twilio`: Messages API | **Not run live** |
| Voice | `local-sim`: the dashboard is the phone (text, plus optional browser speech) | — | LiveKit Agents worker (`npm run worker`), the stack Owner's [Voice AI posting](https://jobs.ashbyhq.com/owner/5111e550-3249-4505-b545-a6ce47b38133) lists | **Run for real** against a local livekit-server, text and spoken audio (local STT/TTS, and Gemini Live audio-to-audio). Telephony (SIP, phone numbers) **not run** |

The mock POS payload shapes are simplified approximations, for showing the translation seam. They are not validated against Square's or Toast's schemas.

## Layout

```
src/types.ts        canonical menu/order + adapter interfaces
src/registry.ts     name -> adapter (the only switchboard)
src/app.ts          orchestrator: pricing/validation, idempotent submit, pay state, call turns
src/agent.ts        offline turn rules (ideas carried over from voice-order-poc)
src/onboarding.ts   URL/PDF/file -> text -> extract -> review -> draft (fixture fallback)
src/adapters/*      llm, pos, payments, sms, voice
fixtures/           Ember & Elm menu as .txt/.html/.pdf, plus the recorded extract (offline fallback)
scripts/make-fixtures.ts  derives fixtures from restaurant-site-poc's sample menu
```

## Not in phase 1

These are not here yet:

- High availability. State is a single JSON file, so this is one process, not HA. The HA path is Postgres for state, stateless app replicas behind a proxy, and LiveKit as its own scaled unit.
- Telephony. Spoken calls run over WebRTC on a local livekit-server; SIP trunks and phone numbers are not set up, so the telephony line in the cost table is list price, not measured.
- Languages other than English and Spanish.
- Delivery.
- Loyalty, marketing, a website or online-ordering cart, and a branded app. [restaurant-site-poc](https://github.com/anothermoth/restaurant-site-poc) covers the site and cart separately.
- Measured LLM token cost for a real menu import.
- Auth on the dashboard. Do not expose it publicly as-is.
