// Gemini Live voice adapter: LiveKit carries the call audio, Gemini Live (audio in, audio out) runs the conversation,
// and every function call goes to the same Open Line tool layer over HTTP (grounding checks, read-back + yes before
// submit, idempotent submit). Used by the worker when OPEN_LINE_VOICE=gemini-live and GEMINI_API_KEY is set.
// Direct Live API websocket rather than LiveKit's google realtime plugin (which also worked, with similar latency):
// it gives direct control over turn timing, transcripts and the timing logs.
import { GoogleGenAI, Modality, type LiveServerMessage, type Session } from "@google/genai";
import { AudioFrame, AudioSource, AudioStream, LocalAudioTrack, RoomEvent, TrackKind, TrackPublishOptions, TrackSource, type Room, type RemoteTrack } from "@livekit/rtc-node";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export type GeminiLiveOptions = {
  room: Room;
  apiKey: string;
  model?: string;
  voice?: string;
  instructions: string;
  tools: Record<string, { description: string; schema: z.ZodTypeAny }>;
  callTool: (name: string, args: unknown) => Promise<unknown>;
  postTranscript: (who: "guest" | "agent", text: string) => Promise<unknown>;
  silenceMs?: number;
  /** Write each reply's native 24 kHz PCM (straight from the model stream, before LiveKit/Opus) to <dir>/<room>-turn-<n>.pcm. For demo recordings. */
  audioDumpDir?: string;
  log?: (msg: string) => void;
};

const IN_SR = 16000, OUT_SR = 24000;

export function declarations(tools: GeminiLiveOptions["tools"]) {
  return Object.entries(tools).map(([name, t]) => {
    const js: any = z.toJSONSchema(t.schema, { io: "input" });
    delete js.$schema; delete js.additionalProperties;
    const parametersJsonSchema = Object.keys(js.properties ?? {}).length ? js : undefined;
    return { name, description: t.description, ...(parametersJsonSchema ? { parametersJsonSchema } : {}) };
  });
}

export async function runGeminiLive(o: GeminiLiveOptions): Promise<{ close: () => void }> {
  const log = o.log ?? (() => {});
  const model = o.model ?? "gemini-3.1-flash-live-preview";
  const source = new AudioSource(OUT_SR, 1, 2000);
  const track = LocalAudioTrack.createAudioTrack("agent", source);
  await o.room.localParticipant!.publishTrack(track, new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
  const say = (text: string) => o.room.localParticipant!.sendText(text, { topic: "lk.transcription" }).catch(() => {});

  let guestBuf = "", agentBuf = "", guestFlush: Promise<unknown> = Promise.resolve();
  const flushGuest = () => {
    const t = guestBuf.trim(); guestBuf = "";
    if (t) guestFlush = o.postTranscript("guest", t);
    return guestFlush;
  };
  const flushAgent = () => { const t = agentBuf.trim(); agentBuf = ""; if (t) { void o.postTranscript("agent", t); void say(t); } };

  let session: Session;
  let outRem = new Int16Array(0);
  let turnBytes: Buffer[] = [], turnNo = 0;
  const dumpTurn = (tag = "") => {
    if (!o.audioDumpDir || !turnBytes.length) { turnBytes = []; return; }
    mkdirSync(o.audioDumpDir, { recursive: true });
    writeFileSync(join(o.audioDumpDir, `${o.room.name}-turn-${turnNo++}${tag}.pcm`), Buffer.concat(turnBytes));
    turnBytes = [];
  };
  const playPcm = async (b64: string) => {
    if (guestBuf) void flushGuest();
    const buf = Buffer.from(b64, "base64");
    if (o.audioDumpDir) turnBytes.push(buf);
    let pcm = new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    if (outRem.length) { const m = new Int16Array(outRem.length + pcm.length); m.set(outRem); m.set(pcm, outRem.length); pcm = m; }
    const n = OUT_SR / 100; // 10 ms frames
    let i = 0;
    for (; i + n <= pcm.length; i += n) await source.captureFrame(new AudioFrame(pcm.slice(i, i + n), OUT_SR, 1, n));
    outRem = pcm.slice(i);
  };
  let chain = Promise.resolve();
  let tIn = 0, tFirstAudio = 0, tTool = 0, tLoud = 0;
  const onmessage = (m: LiveServerMessage) => {
    const sc = m.serverContent;
    const now = Date.now();
    if (sc?.inputTranscription?.text) tIn = now;
    if (m.toolCall) { tTool = now; log(`timing: toolCall ${tIn ? now - tIn : "?"} ms after last input transcript`); }
    if (sc?.modelTurn?.parts?.some((p) => p.inlineData) && !tFirstAudio) { tFirstAudio = now; log(`timing: first audio ${now - tLoud} ms after caller audio ended (as received), ${tIn ? now - tIn : "?"} ms after last input transcript${tTool ? `, ${now - tTool} ms after toolCall` : ""}`); }
    if (sc?.turnComplete) { tFirstAudio = 0; tTool = 0; }
    if (sc?.inputTranscription?.text) guestBuf += sc.inputTranscription.text;
    if (sc?.outputTranscription?.text) agentBuf += sc.outputTranscription.text;
    if (sc?.interrupted) { source.clearQueue(); outRem = new Int16Array(0); flushAgent(); dumpTurn("-interrupted"); }
    for (const p of sc?.modelTurn?.parts ?? []) if (p.inlineData?.data) { const d = p.inlineData.data; chain = chain.then(() => playPcm(d)); }
    if (sc?.turnComplete) chain = chain.then(() => { flushAgent(); dumpTurn(); });
    if (m.toolCall?.functionCalls?.length) {
      const calls = m.toolCall.functionCalls;
      void (async () => {
        await flushGuest(); // the tool layer checks each call against what the caller said
        const functionResponses = [];
        for (const fc of calls) {
          const t0 = Date.now();
          const r = await o.callTool(fc.name!, fc.args ?? {}).catch((e) => ({ status: "error", detail: String(e) }));
          log(`tool ${fc.name} ${Date.now() - t0} ms -> ${(r as any)?.status}`);
          functionResponses.push({ id: fc.id, name: fc.name, response: { output: r } });
        }
        session.sendToolResponse({ functionResponses });
      })();
    }
  };
  const ai = new GoogleGenAI({ apiKey: o.apiKey, httpOptions: { apiVersion: "v1beta" } });
  session = await ai.live.connect({
    model,
    config: {
      responseModalities: [Modality.AUDIO],
      systemInstruction: o.instructions,
      tools: [{ functionDeclarations: declarations(o.tools) as any }],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: o.voice ?? "Puck" } } },
      inputAudioTranscription: {}, outputAudioTranscription: {},
      temperature: 0.3,
      realtimeInputConfig: { automaticActivityDetection: { startOfSpeechSensitivity: "START_SENSITIVITY_HIGH" as any, endOfSpeechSensitivity: "END_SENSITIVITY_HIGH" as any, silenceDurationMs: o.silenceMs ?? 200 } },
      thinkingConfig: model.includes("2.5") ? { thinkingBudget: 0 } : ({ thinkingLevel: "MINIMAL" } as any),
    },
    callbacks: { onmessage, onerror: (e: any) => log(`gemini error ${e?.message ?? e}`), onclose: (e: any) => log(`gemini closed ${e?.code ?? ""} ${String(e?.reason ?? "").slice(0, 160)}`) },
  });
  log(`gemini-live connected (${model})`);

  const send = (d: Int16Array) => session.sendRealtimeInput({ audio: { data: Buffer.from(d.buffer, d.byteOffset, d.byteLength).toString("base64"), mimeType: `audio/pcm;rate=${IN_SR}` } });
  const pump = async (t: RemoteTrack) => {
    for await (const f of new AudioStream(t, IN_SR, 1) as any) {
      const frame: AudioFrame = f.frame ?? f;
      const d = frame.data;
      for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i]) > 600) { tLoud = Date.now(); break; }
      send(d);
    }
  };
  const sub = (t: RemoteTrack) => { if (t.kind === TrackKind.KIND_AUDIO) void pump(t).catch((e) => log(`audio pump: ${e}`)); };
  for (const p of o.room.remoteParticipants.values()) for (const pub of p.trackPublications.values()) if (pub.track) sub(pub.track as RemoteTrack);
  o.room.on(RoomEvent.TrackSubscribed, sub);
  return { close: () => { try { session.close(); } catch {} } };
}
