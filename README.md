# owner-clone

A self-hosted, phone-first restaurant ordering stack. It runs free and offline with no API keys. The voice side uses the stack Owner's Voice AI posting lists: a **LiveKit Agents** worker and a **Vercel AI SDK** tool-calling loop, both calling the same tools. An eval harness and per-turn latency traces sit on top.

> **Demo only.** This is a personal demo inspired by Owner.com's public product pages. It is not affiliated with Owner.com and is not an integration with it. The restaurant, "Ember & Elm Kitchen", is fictional sample data reused from [restaurant-site-poc](https://github.com/anothermoth/restaurant-site-poc).

![Dashboard](docs/dashboard.png)

## The flow

1. **Onboard.** Paste a menu URL or a PDF. An extractor turns it into a canonical menu: items, prices, sizes, toppings, hours. Review warnings flag problems for a human, such as a $185 pizza, all-caps names, or missing hours. Nothing goes live until you approve it.
2. **Call.** The phone agent greets the caller and takes a pickup order validated against the live menu. It asks for a required size, answers hours, and hands off on "0" or a request for a person.
3. **Writeback.** The order goes to whichever POS adapter is configured. Resubmits and concurrent retries produce one order.
4. **Pay by link.** The agent never takes a card on the call. The guest gets a text with a pay link. The payment webhook marks the order paid, once.

## Where this differs from Owner.com

| | Owner.com (public info) | This stack |
| --- | --- | --- |
| AI phone ↔ POS | Owner's AI Phone requires **Owner POS** ([help center](https://help.owner.com/en/articles/18425969-set-up-and-manage-ai-phone)) | **POS-agnostic**: one canonical order, translated per vendor by an adapter. Two mock POS adapters, switchable live or by `POS_ADAPTER` |
| Onboarding | The Owner team sets AI Phone up during onboarding; some restaurants are waitlisted (same source) | **Self-serve**: URL/PDF → menu in milliseconds. Free with the local extractor, near-zero with a cheap model. Offline fixture fallback |
| Hosting | SaaS | **`docker compose up`**, your box, your data |
| Price | $249/mo + 5% per order, or $499/mo flat ([pricing](https://www.owner.com/pricing)). AI Phone bundle listed at **$699/mo for 150 min, then $0.25/min** ([Owner blog, verified 2026-11-19](https://www.owner.com/blog/best-ai-phone-ordering-systems-for-restaurants)) | $0 license. Voice usage on LiveKit Cloud is estimated at **~$0.0479/min** by [LiveKit's own pricing estimator](https://livekit.com/pricing), so 150 min ≈ $7.18. Local sim: $0 |

The cost comparison is not apples-to-apples. Owner's bundle also includes its website, SEO, online ordering, app, loyalty, marketing, POS, setup, and 24/7 support. All figures are public list prices fetched 2026-12-03. They are estimates, not quotes. The dashboard's cost panel computes this for any number of minutes; the numbers live in [`src/costs.json`](src/costs.json) with their sources.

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

## Voice AI

One tool layer ([`src/tools.ts`](src/tools.ts)): `lookup_menu`, `add_item` (returns `needs_choice` for a missing size, `sold_out`, `not_on_menu`), `remove_item`, `get_hours`, `submit_order` (idempotent), `transfer_to_staff`. Every call is schema-checked with zod, timed and logged. Three planners drive it:

| Planner | What it is | Run for real? |
| --- | --- | --- |
| Local rules ([`src/local-agent.ts`](src/local-agent.ts)) | Deterministic, offline, $0. Also the fallback when a model errors or times out mid-call (`LLM_TURN_TIMEOUT_MS`) | Yes |
| Vercel AI SDK loop ([`src/adapters/ai-sdk.ts`](src/adapters/ai-sdk.ts)) | `generateText` with tools, through `@ai-sdk/openai-compatible`, so Gemini's OpenAI-compatible endpoint, Ollama, xAI, or OpenAI plug in through env | Yes, against a local Ollama `qwen2.5:3b` (CPU). Gemini **not run** |
| LiveKit Agents worker ([`src/voice/worker.ts`](src/voice/worker.ts)) | `@livekit/agents` (Node) `voice.AgentSession`. Tools reach the core app over HTTP (`/api/calls/:id/tools/:name`); LiveKit metrics are forwarded to the dashboard | Yes, against a local `livekit-server --dev` with Ollama, **text mode** (lk.chat in, transcription out) |

**Real LiveKit run (2026-12-04, this box).** The worker registered with livekit-server 1.13.11. [`scripts/livekit-call.ts`](scripts/livekit-call.ts) dispatched it into a room, joined as the guest and sent three lines. The agent answered hours (5.0 s), took the item (8.7 s) and placed order #1001 (3.8 s round trip). The order landed in `mock-square` with a ticket and a pay-link SMS. 13 LiveKit `llm_metrics` events reached the dashboard. The 3B model also added three toppings the caller never asked for ($22.50 instead of $15.00), which is the kind of mistake the eval harness is for.

```bash
./livekit-server --dev                                            # free binary from github.com/livekit/livekit
LLM_BASE_URL=http://localhost:11434/v1 LLM_MODEL=qwen2.5:3b npm run worker
node scripts/livekit-call.ts "what are your hours?" "a small margherita" "place the order"
```

Set `LIVEKIT_STT` / `LIVEKIT_TTS` for audio. That path is **not run**: it needs a speech provider (LiveKit Cloud inference or a plugin key).

### Evals

`npm run eval` runs 8 scripted callers: happy path, missing size, sold-out item, interruption/correction, press-0 handoff, duplicate submit, off-menu item, and prompt injection. Each is scored on order correctness (items, sizes, quantities; prices always come from the menu), tool-call correctness (required and forbidden tool results), and per-turn latency against an SLO. Each run writes a report to [`reports/`](reports/).

| Planner | Passed | Order correct | Tools correct | Turn latency p50 / p95 |
| --- | --- | --- | --- | --- |
| local rules | 8/8 | 8/8 | 8/8 | 0.3 / 3 ms |
| Ollama qwen2.5:3b (CPU), first prompt | 3/8 | 3/8 | 4/8 | 4.7 / 16.1 s |
| Ollama qwen2.5:3b (CPU), after name→id resolution + menu ids in prompt | 3/8 | 4/8 | 4/8 | 3.3 / 17.1 s |

The local rules were written alongside these scenarios, so 8/8 is a floor, not a claim. The 3B model passes only the "do nothing wrong" cases (handoff, off-menu, injection). That is the point of the harness: it shows a small free model is not good enough before a caller hears it. A larger model (Gemini or others) has **not been evaluated**: no paid API was used. A test proves the harness fails a bad agent.

### Latency & traces

Every turn records STT / plan / tool / TTS / total ms. The dashboard shows p50/p95 per stage, SLO breaches and recent turns with their tool calls. This follows voice-order-poc's metrics approach. In the text sim and in the text-mode LiveKit run, STT and TTS are not in the loop, so those stages are empty and nothing is reported for them.

## Adapters

Every external service sits behind an interface in [`src/types.ts`](src/types.ts). [`src/registry.ts`](src/registry.ts) is the only place that maps names to implementations. Swapping a vendor is an env change; see [`.env.example`](.env.example). A real adapter with missing keys fails at startup or at switch time, with a message, and the current adapter stays in place.

| Slot | Offline default | Other mock | Real target | Real status |
| --- | --- | --- | --- | --- |
| LLM | `local`: deterministic menu-text extractor plus rule-based turn planner (no model) | — | `openai-compatible`: Gemini's OpenAI-compatible endpoint, xAI, OpenAI, or a local Ollama | Conversation loop **run with local Ollama**. Menu extraction through a model **not run**. Gemini **not run** |
| POS | `mock-square` (Square-Orders-shaped payload) | `mock-toast` (Toast-shaped payload) | `square` (Orders API, sandbox by default), `toast`, `clover` | `square` written from public docs, **not run live**. `toast` and `clover` are interface slots that throw: order writes need partner/app approval |
| Payments | `mock`: local pay page that posts a webhook through the same handler | — | `stripe`: Checkout Session with an idempotency key and signed webhook (pattern from [stripe-donate-poc](https://github.com/anothermoth/stripe-donate-poc)) | Signature check unit-tested offline. **Session creation not run live** |
| SMS | `mock`: outbox shown as the guest's phone | — | `twilio`: Messages API | **Not run live** |
| Voice | `local-sim`: the dashboard is the phone (text, plus optional browser speech) | — | LiveKit Agents worker (`npm run worker`), the stack Owner's [Voice AI posting](https://jobs.ashbyhq.com/owner/5111e550-3249-4505-b545-a6ce47b38133) lists | **Run for real** against a local livekit-server in text mode. Audio STT/TTS and telephony (SIP) **not run** |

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
- Live audio and telephony. The LiveKit worker runs in text mode only. SIP and phone numbers are not set up.
- Spanish.
- Delivery.
- Loyalty, marketing, a website or online-ordering cart, and a branded app. [restaurant-site-poc](https://github.com/anothermoth/restaurant-site-poc) covers the site and cart separately.
- Measured LLM token cost for a real menu import.
- Auth on the dashboard. Do not expose it publicly as-is.
