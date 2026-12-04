// LiveKit Agents worker. Joins a dispatched room, opens a call on the core app over HTTP,
// and runs a voice.AgentSession whose tools call the same tool layer as the local agent.
//   OWNER_CLONE_URL=http://localhost:8787 LIVEKIT_URL=ws://localhost:7880 LIVEKIT_API_KEY=devkey \
//   LIVEKIT_API_SECRET=secret LLM_BASE_URL=http://localhost:11434/v1 LLM_MODEL=qwen2.5:3b node src/voice/worker.ts dev
// Without LIVEKIT_STT/LIVEKIT_TTS the session runs text-only (lk.chat in, transcription out).
import { cli, defineAgent, ServerOptions, voice, type JobContext } from "@livekit/agents";
import * as openai from "@livekit/agents-plugin-openai";
import { fileURLToPath } from "node:url";
import { buildLiveKitAgent } from "./livekit-agent.ts";
import { systemPrompt } from "../local-agent.ts";

const API = process.env.OWNER_CLONE_URL ?? "http://localhost:8787";
const post = (path: string, body: unknown) =>
  fetch(API + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());

export default defineAgent({
  entry: async (ctx: JobContext) => {
    await ctx.connect();
    const { callId, reply } = await post("/api/calls", { from: `livekit:${ctx.room.name}` });
    const { menu } = await fetch(API + "/api/state").then((r) => r.json());
    const agent = buildLiveKitAgent(systemPrompt(menu), (name, args) => post(`/api/calls/${callId}/tools/${name}`, args));
    const env = process.env;
    const session = new voice.AgentSession({
      llm: new openai.LLM({ model: env.LLM_MODEL ?? "qwen2.5:3b", baseURL: env.LLM_BASE_URL ?? "http://localhost:11434/v1", apiKey: env.LLM_API_KEY ?? "none" }),
      ...(env.LIVEKIT_STT ? { stt: env.LIVEKIT_STT as any } : {}),
      ...(env.LIVEKIT_TTS ? { tts: env.LIVEKIT_TTS as any } : {}),
    });
    // LiveKit's own per-stage metrics (STT, LLM TTFT, TTS TTFB, end-of-utterance) go to the dashboard.
    session.on(voice.AgentSessionEventTypes.MetricsCollected, (ev: any) => void post(`/api/calls/${callId}/metrics`, ev.metrics).catch(() => {}));
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev: any) => {
      const item = ev.item;
      if (item?.type === "message") void post(`/api/calls/${callId}/transcript`, { who: item.role === "user" ? "guest" : "agent", text: item.textContent ?? "" }).catch(() => {});
    });
    // Text-only when no TTS is configured: don't wait on audio playout to release transcripts.
    const textOnly = !env.LIVEKIT_TTS;
    await session.start({
      agent, room: ctx.room,
      ...(textOnly ? { inputOptions: { audioEnabled: !!env.LIVEKIT_STT }, outputOptions: { audioEnabled: false, syncTranscription: false } } : {}),
    });
    console.log(`[worker] call ${callId} live in room ${ctx.room.name}; greeting: ${reply}`);
  },
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  cli.runApp(new ServerOptions({ agent: fileURLToPath(import.meta.url), agentName: "owner-clone" }));
}
