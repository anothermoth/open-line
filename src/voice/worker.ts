// LiveKit Agents worker. Joins a dispatched room, opens a call on the core app over HTTP,
// and runs a voice.AgentSession whose tools call the same tool layer as the local agent.
//   OWNER_CLONE_URL=http://localhost:8787 LIVEKIT_URL=ws://localhost:7880 LIVEKIT_API_KEY=devkey \
//   LIVEKIT_API_SECRET=secret LLM_BASE_URL=http://localhost:11434/v1 LLM_MODEL=qwen2.5:3b node src/voice/worker.ts dev
// Without LIVEKIT_STT/LIVEKIT_TTS/LOCAL_SPEECH_URL the session runs text-only (lk.chat in, transcription out).
// LOCAL_SPEECH_URL=http://localhost:8000/v1 uses voice-local/server.py: faster-whisper STT and Kokoro (or Piper) TTS, free and offline,
// behind the OpenAI audio API shape, so a hosted STT/TTS is a config change.
import { cli, defineAgent, ServerOptions, voice, type JobContext } from "@livekit/agents";
import * as openai from "@livekit/agents-plugin-openai";
import * as silero from "@livekit/agents-plugin-silero";
import * as livekitPlugin from "@livekit/agents-plugin-livekit";
import { runGeminiLive } from "./gemini-live.ts";
import { GEMINI_RULES } from "./rules.ts";
import { fileURLToPath } from "node:url";
import { buildLiveKitAgent, CoreBrainAgent } from "./livekit-agent.ts";
import { LocalSpeechTTS, localSpeechInfo } from "./local-tts.ts";
import { systemPrompt } from "../local-agent.ts";
import { toolSpecs } from "../tools.ts";

const API = process.env.OWNER_CLONE_URL ?? "http://localhost:8787";
const post = (path: string, body: unknown) =>
  fetch(API + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());



export default defineAgent({
  prewarm: async (proc: any) => {
    const env = process.env;
    if (env.LOCAL_SPEECH_URL) proc.userData.vad = await silero.VAD.load({ minSilenceDuration: 350, prefixPaddingDuration: 300 });
  },
  entry: async (ctx: JobContext) => {
    await ctx.connect();
    const { callId, reply } = await post("/api/calls", { from: `livekit:${ctx.room.name}` });
    const { menu } = await fetch(API + "/api/state").then((r) => r.json());
    // OPEN_LINE_BRAIN=core: the core decides every turn (what the evals measure); otherwise the LiveKit LLM calls the tools itself.
    const env = process.env;
    // OPEN_LINE_VOICE=gemini-live: Gemini Live (audio in, audio out) runs the call; every function call goes to the
    // same tool layer over HTTP. Without GEMINI_API_KEY, or if Gemini can't connect, the call uses the local path below.
    if (env.OPEN_LINE_VOICE === "gemini-live") {
      if (!env.GEMINI_API_KEY) console.warn("[worker] OPEN_LINE_VOICE=gemini-live but GEMINI_API_KEY is empty: using the local path");
      else try {
        await runGeminiLive({
          room: ctx.room, apiKey: env.GEMINI_API_KEY, model: env.GEMINI_LIVE_MODEL, voice: env.GEMINI_VOICE,
          silenceMs: env.GEMINI_SILENCE_MS ? Number(env.GEMINI_SILENCE_MS) : undefined, audioDumpDir: env.GEMINI_AUDIO_DUMP,
          fillerDir: env.GEMINI_FILLER_DIR, fillerMs: env.FILLER_MS ? Number(env.FILLER_MS) : undefined,
          instructions: systemPrompt(menu) + GEMINI_RULES, tools: toolSpecs(menu),
          callTool: (name, args) => post(`/api/calls/${callId}/tools/${name}`, args),
          postTranscript: (who, text) => post(`/api/calls/${callId}/transcript`, { who, text }).catch(() => {}),
          log: (m) => console.log(`[worker] ${m}`),
        });
        console.log(`[worker] gemini-live call ${callId} live in room ${ctx.room.name}`);
        return;
      } catch (e) { console.warn(`[worker] gemini-live failed to start (${e}); using the local path`); }
    }
    const coreBrain = env.OPEN_LINE_BRAIN === "core";
    const agent = coreBrain
      ? new CoreBrainAgent(async (text) => (await post(`/api/calls/${callId}/say`, { text })).reply, { fillerMs: Number(env.FILLER_MS ?? 400) })
      : buildLiveKitAgent(systemPrompt(menu), (name, args) => post(`/api/calls/${callId}/tools/${name}`, args), toolSpecs(menu));
    const local = env.LOCAL_SPEECH_URL;
    const names = menu.items.map((i: any) => i.name).join(", ");
    // voice "auto": the speech server picks the Spanish voice when the reply text is Spanish.
    const speech = local ? {
      vad: ctx.proc.userData.vad as any,
      // Whisper is not streaming: the VAD cuts each utterance and the whole clip is transcribed. The prompt biases it to menu words.
      stt: new openai.STT({ baseURL: `${local}/call/${encodeURIComponent(ctx.room.name ?? "room")}`, apiKey: "none", model: "whisper-1", useRealtime: false, detectLanguage: true, prompt: `Pizza order. Pedido de pizza. Menu: ${names}.` } as any),
      // Local TTS (Kokoro-82M by default, Piper with `--tts piper` on the speech server). Chunks stream so playback
      // starts on the first bytes; TTS_VOICE overrides the server's per-language agent voice (e.g. af_bella).
      tts: new LocalSpeechTTS(local, env.TTS_VOICE ?? env.PIPER_VOICE ?? "auto", await localSpeechInfo(local)),
    } : {};
    const eou = !!local && (env.TURN_DETECTOR ?? "eou") === "eou";
    const session = new voice.AgentSession({
      ...speech,
      llm: new openai.LLM({ model: env.LLM_MODEL ?? "qwen2.5:3b", baseURL: env.LLM_BASE_URL ?? "http://localhost:11434/v1", apiKey: env.LLM_API_KEY ?? "none" }),
      ...(env.LIVEKIT_STT ? { stt: env.LIVEKIT_STT as any } : {}),
      ...(env.LIVEKIT_TTS ? { tts: env.LIVEKIT_TTS as any } : {}),
      // Explicit VAD turns: the default auto-provisions LiveKit's eot audio model, which added delay and CPU.
      // 350 ms endpointing matches the VAD silence; barge-in stays on (LiveKit default).
      // TURN_DETECTOR=eou (default with local speech): LiveKit's free multilingual end-of-utterance model reads the
      // transcript, so "I'd like a large..." waits for the rest (up to maxDelay) while a bare "yes" / "sí" ends the turn fast.
      // TURN_DETECTOR=vad: silence only (the earlier behaviour).
      turnHandling: {
        turnDetection: eou ? new livekitPlugin.turnDetector.MultilingualModel() : "vad",
        endpointing: eou ? { minDelay: 250, maxDelay: 1600 } : { minDelay: 350, maxDelay: 2000 },
        // Barge-in: a caller talking over the agent for 300 ms stops it; shorter blips (a cough, "mm") don't.
        // INTERRUPT_MIN_WORDS (default 1): the barge-in must also transcribe to a word, so background chatter the
        // speech server's near-field gate drops can't cut the agent off mid read-back; if no words arrive, it resumes.
        interruption: { enabled: true, mode: "vad", minDuration: 300, minWords: Number(env.INTERRUPT_MIN_WORDS ?? 1),
          resumeFalseInterruption: true, falseInterruptionTimeout: 1500 },
      },
    });
    // LiveKit's own per-stage metrics (STT, LLM TTFT, TTS TTFB, end-of-utterance) go to the dashboard.
    session.on(voice.AgentSessionEventTypes.MetricsCollected, (ev: any) => void post(`/api/calls/${callId}/metrics`, ev.metrics).catch(() => {}));
    // Post what the caller said as soon as STT finalizes, before the LLM runs: the tool layer checks the cart against it.
    const posted: string[] = [];
    session.on(voice.AgentSessionEventTypes.UserInputTranscribed, (ev: any) => {
      if (coreBrain) return; // the core records its own transcript
      if (!ev.isFinal || !ev.transcript?.trim()) return;
      posted.push(ev.transcript.trim());
      void post(`/api/calls/${callId}/transcript`, { who: "guest", text: ev.transcript.trim() }).catch(() => {});
    });
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev: any) => {
      const item = ev.item;
      if (coreBrain) return;
      if (item?.role === "user" && posted.some((p) => (item.textContent ?? "").includes(p))) return; // already sent
      if (item?.type === "message") void post(`/api/calls/${callId}/transcript`, { who: item.role === "user" ? "guest" : "agent", text: item.textContent ?? "" }).catch(() => {});
    });
    // Late-transcript watchdog (local speech server, EOU turn detector). Our STT is batch, so its final transcript can
    // land after VAD's end-of-speech; @livekit/agents 1.11 then skips the turn check ("skipping EOU detection") and
    // never re-runs it, leaving a short "Yep." unanswered. If a final transcript isn't followed by the agent thinking
    // or speaking within LATE_COMMIT_MS (default 2000, above the EOU max delay), commit the user turn ourselves.
    if (local) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const lateMs = Number(env.LATE_COMMIT_MS ?? 2000);
      const clear = () => { if (timer) clearTimeout(timer); timer = undefined; };
      session.on(voice.AgentSessionEventTypes.UserInputTranscribed, (ev: any) => {
        if (!ev.isFinal || !ev.transcript?.trim()) return;
        clear();
        timer = setTimeout(() => { timer = undefined; console.log(`[worker] late transcript, committing turn: ${ev.transcript.trim()}`); try { session.commitUserTurn(); } catch (e) { console.error("[worker] commitUserTurn failed", e); } }, lateMs);
      });
      session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev: any) => { if (ev.newState === "thinking" || ev.newState === "speaking") clear(); });
      session.on(voice.AgentSessionEventTypes.UserStateChanged, (ev: any) => { if (ev.newState === "speaking") clear(); });
      session.on(voice.AgentSessionEventTypes.Close, clear);
    }
    // Text-only when no TTS is configured: don't wait on audio playout to release transcripts.
    const textOnly = !env.LIVEKIT_TTS && !local;
    await session.start({
      agent, room: ctx.room,
      ...(textOnly ? { inputOptions: { audioEnabled: !!env.LIVEKIT_STT }, outputOptions: { audioEnabled: false, syncTranscription: false } } : {}),
    });
    console.log(`[worker] call ${callId} live in room ${ctx.room.name}; greeting: ${reply}`);
  },
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  cli.runApp(new ServerOptions({ agent: fileURLToPath(import.meta.url), agentName: process.env.AGENT_NAME ?? "owner-clone" }));
}
