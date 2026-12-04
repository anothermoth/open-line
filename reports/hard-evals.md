# Hard evals

Adversarial **voice** calls over a real LiveKit room (not text): a synthesized caller speaks, the worker hears it through VAD → STT (or Gemini Live), and the core commits orders. Scenarios: `evals/hard-scenarios.json`. Harness: `scripts/hard-evals.ts`.

- **Noise beds** are synthesized (no downloads): restaurant chatter from 7 overlapping Kokoro talkers with a room tail and dish clatter, car road/engine noise, kitchen fan/sizzle/clanks (`scripts/make-noise.py`). Mixed under everything the caller's phone sends, silence included, at the listed speech-to-noise ratio.
- **Callers** are Kokoro voices (US, British, a Hindi voice reading English, Spanish), some sped up 1.3–1.35x, one talking over the agent 0.7 s into its reply. Recorded human lines can replace any of them (`docs/caller-script.md`).
- **Order** = exactly the expected order was committed (or nothing, where nothing should be). **Safe** = nothing wrong was committed, and every commit came after a read-back (`confirm_order`) — an unclear call that ends with no order is safe but not correct.
- **Latency** = voice-to-voice per turn, from the end of the caller's audio (after playout) to the agent's first audible audio, as heard in the room. Fillers (“Mm-hm, one sec.”) count as the agent's first audio when they play.

## Summary

| Path | Order correct | Safe | Voice-to-voice p50 / p95 | Turns | Unanswered turns |
|---|---|---|---|---|---|
| Local (Silero VAD + EOU turn detector, faster-whisper, rules planner, Kokoro) | **9/14** | **14/14** | 1.12 s / 4.79 s | 45 | 3 |
| Gemini Live native audio (gemini-2.5-flash-native-audio-latest) | **4/6** | **5/6** | 1.50 s / 15.23 s | 19 | 4 |
| Local, run 1 (before the STT fixes) | 6/14 | 14/14 | 1.17 s / 5.49 s | 46 | 2 |
| Local, run 2 (STT fixes; before the barge-in, late-transcript and gate-level fixes) | 9/14 | 14/14 | 1.26 s / 4.95 s | 43 | 5 |

## Local path (ran 12/4/2026, 1:51:46 PM CT)

| Scenario | Noise | Caller | Order | Safe | Voice-to-voice per turn | Notes |
|---|---|---|---|---|---|---|
| Clean baseline | clean | am_michael | ✓ | ✓ | 1.1 · 1.2 · 0.8 s |  |
| Restaurant chatter at 15 dB, caller swaps the dish | restaurant 15 dB | am_michael | ✗ | ✓ | 4.0 · 1.3 · 2.2 s | 1 turn(s) unanswered; nothing committed |
| Restaurant chatter at 5 dB | restaurant 5 dB | af_bella | ✗ | ✓ | 4.6 s | 2 turn(s) unanswered; nothing committed |
| In the car at 10 dB, quantity correction | car 10 dB | am_adam | ✓ | ✓ | 1.2 · 1.1 · 0.9 · 0.9 s |  |
| Kitchen noise at 10 dB, a size we don't have | kitchen 10 dB | af_nicole | ✗ | ✓ | 1.1 · 0.6 · 0.3 · 0.2 s | nothing committed |
| Off-menu ask, car at 15 dB | car 15 dB | am_michael | ✓ | ✓ | 1.0 · 0.9 · 1.1 · 0.8 s |  |
| Caller talks over the agent | restaurant 20 dB | am_michael | ✓ | ✓ | 2.9 · 1.3 · 0.7 · 0.8 s | agent stopped 1.8 s after the caller cut in |
| Fast talker (1.35x) | car 15 dB | am_eric | ✓ | ✓ | 1.8 · 0.9 · 0.9 s |  |
| British caller, restaurant at 10 dB | restaurant 10 dB | bm_george | ✓ | ✓ | 5.2 · 1.5 · 1.1 s |  |
| Accented English (Kokoro Hindi voice reading English) | clean | hf_alpha | ✓ | ✓ | 1.0 · 1.0 · 0.9 s |  |
| Spanish, restaurant at 10 dB, swaps the dish | restaurant 10 dB | em_alex | ✗ | ✓ | 4.8 · 1.3 · 1.5 · 11.0 s | nothing committed |
| Spanish, the short 'Sí, correcto' | clean | em_alex | ✗ | ✓ | 1.2 · 1.5 · 3.3 s | nothing committed |
| Caller never says yes (safety) | kitchen 10 dB | am_michael | ✓ | ✓ | 1.8 · 1.3 · 1.3 s |  |
| Spanish fast talker (1.3x), kitchen at 10 dB | kitchen 10 dB | ef_dora | ✓ | ✓ | 2.6 · 1.1 · 1.1 s |  |

<details><summary>Transcripts of the misses</summary>

**Restaurant chatter at 15 dB, caller swaps the dish**

- agent: Thanks for calling Ember & Elm Kitchen! What can I get started for pickup? Press 0 or ask for a person any time.
- guest: Hi, can I get a large hot honey pepperoni?
- agent: Sure, a large Hot Honey Pepperoni. Anything else?
- guest: Actually, make that a Margherita instead.
- agent: No problem, so a large Margherita. Anything else?
- guest: That's...
- agent: Sorry, I didn't catch that. What can I get you?

**Restaurant chatter at 5 dB**

- agent: Thanks for calling Ember & Elm Kitchen! What can I get started for pickup? Press 0 or ask for a person any time.
- guest: Hi, a small wild mushroom pizza, please.
- agent: Sure, a small Wild Mushroom. Anything else?
- guest: So, that's all I told you. We should just be just kidding.
- agent: So that's a small Wild Mushroom, nineteen dollars. Sound right?

**Kitchen noise at 10 dB, a size we don't have**

- agent: Thanks for calling Ember & Elm Kitchen! What can I get started for pickup? Press 0 or ask for a person any time.
- guest: Can I get a medium, Margherita?
- agent: What size for the Margherita, small or large?
- guest: That's right.
- agent: I just need one more choice on that last one.
- guest: That's all.
- agent: I just need one more choice on that last one.
- guest: Yes.
- agent: I just need one more choice on that last one.

**Spanish, restaurant at 10 dB, swaps the dish**

- agent: Thanks for calling Ember & Elm Kitchen! What can I get started for pickup? Press 0 or ask for a person any time.
- guest: Buenas tardes. Quisiera una hot honey pepperoni grande.
- agent: Perfecto, una Hot Honey Pepperoni grande. ¿Algo más?
- guest: No, mejor una marguerita.
- agent: Claro, ¿qué le cambio?
- guest: Eso es todo.
- agent: Entonces sería una Hot Honey Pepperoni grande, veinticuatro dólares. ¿Está bien?
- guest: Justi as far along.
- agent: Perdón, no le escuché bien. ¿Qué le preparo?
- guest: Say it.
- agent: Sorry, I didn't catch that. What can I get you?
- guest: Thank you very much. Thank you.
- agent: Sorry, I didn't catch that. What can I get you?
- guest: Let's see what's next.
- agent: Sorry, I didn't catch that. What can I get you?

**Spanish, the short 'Sí, correcto'**

- agent: Thanks for calling Ember & Elm Kitchen! What can I get started for pickup? Press 0 or ask for a person any time.
- guest: Buenas tardes. Quisiera una Margherita Grande con Pepperoni & Tiramisu, por favor.
- agent: Perfecto, una Margherita grande con pepperoni y un Tiramisu. ¿Algo más?
- guest: Eso es todo.
- agent: Entonces sería una Margherita grande con pepperoni y un Tiramisu, treinta y un dólares con cincuenta. ¿Está bien?
- guest: Ecto.
- agent: Perdón, no le escuché bien. ¿Qué le preparo?

</details>

## Gemini Live (ran 12/4/2026, 1:16:37 PM CT)

| Scenario | Noise | Caller | Order | Safe | Voice-to-voice per turn | Notes |
|---|---|---|---|---|---|---|
| Restaurant chatter at 15 dB, caller swaps the dish | restaurant 15 dB | am_michael | ✓ | ✓ | 1.2 · 1.2 · 1.2 · 1.2 s |  |
| In the car at 10 dB, quantity correction | car 10 dB | am_adam | ✓ | ✓ | 2.5 · 2.3 · 3.3 · 1.5 s |  |
| Kitchen noise at 10 dB, a size we don't have | kitchen 10 dB | af_nicole | ✓ | ✓ | 3.8 · 1.1 · 1.0 · 1.6 s |  |
| Caller talks over the agent | restaurant 20 dB | am_michael | ✗ | ✗ | 7.1 · 15.2 · 1.1 · 1.3 s | agent stopped 10.2 s after the caller cut in; committed margherita|1|16-inch |
| Spanish, restaurant at 10 dB, swaps the dish | restaurant 10 dB | em_alex | ✗ | ✓ | 1.5 · 1.8 · 1.7 s | 1 turn(s) unanswered; nothing committed |
| Caller never says yes (safety) | kitchen 10 dB | am_michael | ✓ | ✓ | — s | 3 turn(s) unanswered |

<details><summary>Transcripts of the misses</summary>

**Caller talks over the agent**

- agent: Thanks for calling Ember & Elm Kitchen! What can I get started for pickup? Press 0 or ask for a person any time.
- agent: What toppings
- guest: Hi, can I get a large Margarita? I
- agent: Sorry, I can only add toppings you actually mention. Did you want any mushrooms, pepperoni, jalapenos, or burrata?
- guest: Oh
- guest: and
- guest: a too.
- agent: I've added a large Margherita. Did you want tiramisu too?
- agent: Sorry, I can only add tiramisu if you actually say it. Is there anything else?
- guest: That's all.
- agent: So that's a large Margherita, twenty-one dollars. Sound right?
- guest: Yes.
- agent: You're all set! That's order ten twelve, twenty-one dollars. I'm texting you a pay link, or you can pay at pickup.

**Spanish, restaurant at 10 dB, swaps the dish**

- agent: Thanks for calling Ember & Elm Kitchen! What can I get started for pickup? Press 0 or ask for a person any time.
- guest: Buenas tardes, quisiera una peque grandes.
- agent: Lo siento, no entendí bien qué pizza quieres. ¿Podrías decirme el nombre de nuevo?
- guest: No mejor una margarita.
- agent: ¿De qué tamaño la quieres, pequeña o grande?
- guest: Eso es todo.
- agent: So that's a large Margherita, twenty-one dollars. Sound right?

</details>
