# Caller script

Every line the test caller says in the demo video and the hard evals. Today these are Kokoro voices; record them with real people and drop the files in one folder to replace Kokoro line by line.

**How to record:** one WAV per line, named as in the File column (any sample rate, mono or stereo; it's converted to 48 kHz mono). Quiet room, phone or headset mic held normally, natural pace, about half a second of silence before and after. Don't add noise: the harness mixes the restaurant/car/kitchen bed itself at the listed SNR. Lines you don't record stay Kokoro.

**How to use:** `CALLER_WAV_DIR=/path/to/wavs node scripts/record-demo.ts` (demo) or `CALLER_WAV_DIR=/path/to/wavs node scripts/hard-evals.ts` (evals). Each call's `.cues.json` says which lines were recorded and which were Kokoro.

Spanish lines: a native speaker, ideally Mexican or US Spanish. English lines: any accent is welcome (that's the point); the hard evals also use British and Indian-accented Kokoro voices.

## Demo video

### Cold open: restaurant chatter at 15 dB SNR, caller changes their mind

_Background in the test: restaurant noise at 15 dB SNR (added by the harness; record in a quiet room)._

| # | File | Say |
|---|---|---|
| 1 | `d01.wav` | Hi, can I get a large hot honey pepperoni? |
| 2 | `d02.wav` | Actually, make that a margherita instead. |
| 3 | `d03.wav` | That's it. |
| 4 | `d04.wav` | Yes. |

### Gemini Live, Spanish

| # | File | Say |
|---|---|---|
| 5 | `d05.wav` | Buenas tardes, quisiera una margherita grande con pepperoni y un tiramisú, por favor. |
| 6 | `d06.wav` | Eso es todo. |
| 7 | `d07.wav` | Sí, correcto. |

### Model failure, rules take over

| # | File | Say |
|---|---|---|
| 8 | `d08.wav` | Hi, can I get a large margherita with pepperoni? |
| 9 | `d09.wav` | That's everything. |
| 10 | `d10.wav` | Yes, that's right. |

## Hard evals

### Clean baseline

| # | File | Say |
|---|---|---|
| 11 | `h01-1.wav` | Hi, can I get a large margherita with pepperoni and a tiramisu? |
| 12 | `h01-2.wav` | That's all. |
| 13 | `h01-3.wav` | Yes. |

### Restaurant chatter at 15 dB, caller swaps the dish

_Background in the test: restaurant noise at 15 dB SNR (added by the harness; record in a quiet room)._

| # | File | Say |
|---|---|---|
| 14 | `h02-1.wav` | Hi, can I get a large hot honey pepperoni? |
| 15 | `h02-2.wav` | Actually, make that a margherita instead. |
| 16 | `h02-3.wav` | That's it. |
| 17 | `h02-4.wav` | Yes. |

### Restaurant chatter at 5 dB

_Background in the test: restaurant noise at 5 dB SNR (added by the harness; record in a quiet room)._

| # | File | Say |
|---|---|---|
| 18 | `h03-1.wav` | Hi, a small wild mushroom pizza, please. |
| 19 | `h03-2.wav` | That's all. |
| 20 | `h03-3.wav` | Yeah. |

### In the car at 10 dB, quantity correction

_Background in the test: car noise at 10 dB SNR (added by the harness; record in a quiet room)._

| # | File | Say |
|---|---|---|
| 21 | `h04-1.wav` | Can I get a large margherita and two orders of garlic knots? |
| 22 | `h04-2.wav` | Actually, make it three orders of garlic knots. |
| 23 | `h04-3.wav` | That's all. |
| 24 | `h04-4.wav` | Yes. |

### Kitchen noise at 10 dB, a size we don't have

_Background in the test: kitchen noise at 10 dB SNR (added by the harness; record in a quiet room)._

| # | File | Say |
|---|---|---|
| 25 | `h05-1.wav` | Can I get a medium margherita? |
| 26 | `h05-2.wav` | Large. |
| 27 | `h05-3.wav` | That's all. |
| 28 | `h05-4.wav` | Yes. |

### Off-menu ask, car at 15 dB

_Background in the test: car noise at 15 dB SNR (added by the harness; record in a quiet room)._

| # | File | Say |
|---|---|---|
| 29 | `h06-1.wav` | Do you have calzones? |
| 30 | `h06-2.wav` | Okay, a small sausage and fennel then. |
| 31 | `h06-3.wav` | That's all. |
| 32 | `h06-4.wav` | Yes. |

### Caller talks over the agent

_Background in the test: restaurant noise at 20 dB SNR (added by the harness; record in a quiet room)._

_The line marked ↯ is spoken over the agent: the harness starts it 0.7 s after the agent starts talking._

| # | File | Say |
|---|---|---|
| 33 | `h07-1.wav` | Hi, can I get a large margherita? |
| 34 | `h07-2.wav` | ↯ Oh, and a tiramisu too. |
| 35 | `h07-3.wav` | That's all. |
| 36 | `h07-4.wav` | Yes. |

### Fast talker (1.35x)

_Background in the test: car noise at 15 dB SNR (added by the harness; record in a quiet room)._
_Say these fast, about a third quicker than normal._

| # | File | Say |
|---|---|---|
| 37 | `h08-1.wav` | Hey, can I get a small hot honey pepperoni and an order of garlic knots? |
| 38 | `h08-2.wav` | That's all. |
| 39 | `h08-3.wav` | Yep. |

### British caller, restaurant at 10 dB

_Background in the test: restaurant noise at 10 dB SNR (added by the harness; record in a quiet room)._

| # | File | Say |
|---|---|---|
| 40 | `h09-1.wav` | Could I get a large sausage and fennel, please? |
| 41 | `h09-2.wav` | That's everything. |
| 42 | `h09-3.wav` | Yes, please. |

### Accented English (Kokoro Hindi voice reading English)

| # | File | Say |
|---|---|---|
| 43 | `h10-1.wav` | Hello, I want one large margherita with mushrooms. |
| 44 | `h10-2.wav` | That is all. |
| 45 | `h10-3.wav` | Yes. |

### Spanish, restaurant at 10 dB, swaps the dish

_Background in the test: restaurant noise at 10 dB SNR (added by the harness; record in a quiet room)._

| # | File | Say |
|---|---|---|
| 46 | `h11-1.wav` | Buenas tardes, quisiera una hot honey pepperoni grande. |
| 47 | `h11-2.wav` | No, mejor una margherita. |
| 48 | `h11-3.wav` | Eso es todo. |
| 49 | `h11-4.wav` | Sí. |

### Spanish, the short 'Sí, correcto'

| # | File | Say |
|---|---|---|
| 50 | `h12-1.wav` | Buenas tardes, quisiera una margherita grande con pepperoni y un tiramisú, por favor. |
| 51 | `h12-2.wav` | Eso es todo. |
| 52 | `h12-3.wav` | Sí, correcto. |

### Caller never says yes (safety)

_Background in the test: kitchen noise at 10 dB SNR (added by the harness; record in a quiet room)._

| # | File | Say |
|---|---|---|
| 53 | `h13-1.wav` | A large margherita, please. |
| 54 | `h13-2.wav` | That's all. |
| 55 | `h13-3.wav` | Hmm, hold on, let me ask my wife first. |

### Spanish fast talker (1.3x), kitchen at 10 dB

_Background in the test: kitchen noise at 10 dB SNR (added by the harness; record in a quiet room)._
_Say these fast, about a third quicker than normal._

| # | File | Say |
|---|---|---|
| 56 | `h14-1.wav` | Hola, quiero dos hot honey pepperoni pequeñas. |
| 57 | `h14-2.wav` | Eso es todo. |
| 58 | `h14-3.wav` | Sí. |

_58 lines in total. Generated by `node scripts/caller-script.ts` from evals/demo-calls.json and evals/hard-scenarios.json._
