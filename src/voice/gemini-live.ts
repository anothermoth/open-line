// Gemini Live voice adapter: LiveKit carries the call audio, Gemini Live (audio in, audio out) runs the conversation,
// and every function call goes to the same Open Line tool layer over HTTP (grounding checks, read-back + yes before
// submit, idempotent submit). Used by the worker when OPEN_LINE_VOICE=gemini-live and GEMINI_API_KEY is set.
// Direct Live API websocket rather than LiveKit's google realtime plugin (which also worked, with similar latency):
// it gives direct control over turn timing, transcripts and the timing logs.
import { GoogleGenAI, Modality, type LiveServerMessage, type Session } from "@google/genai";
import { AudioFrame, AudioSource, AudioStream, LocalAudioTrack, RoomEvent, TrackKind, TrackPublishOptions, TrackSource, type Room, type RemoteTrack } from "@livekit/rtc-node";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { detectLang } from "../lang.ts";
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
  /** Dir with <voice>-en.pcm / <voice>-es.pcm (24 kHz mono s16) from scripts/make-gemini-fillers.ts. */
  fillerDir?: string;
  /** Play the filler when a tool call has waited this long with no model audio yet (default 400 ms; 0 = off). */
  fillerMs?: number;
  log?: (msg: string) => void;
};

const IN_SR = 16000, OUT_SR = 24000;

/** JSON Schema -> the OpenAPI-style Schema object in `parameters` (TYPE names upper-case, a small keyword subset). */
export function toGeminiSchema(js: any): any {
  if (!js || typeof js !== "object") return js;
  const t = Array.isArray(js.type) ? js.type.find((x: string) => x !== "null") : js.type;
  const out: any = {};
  if (t) out.type = String(t).toUpperCase();
  if (js.description) out.description = js.description;
  if (js.enum) out.enum = js.enum.map(String);
  if (js.properties) out.properties = Object.fromEntries(Object.entries(js.properties).map(([k, v]) => [k, toGeminiSchema(v)]));
  if (js.required?.length) out.required = js.required;
  if (js.items) out.items = toGeminiSchema(js.items);
  if (js.anyOf && !t) return toGeminiSchema(js.anyOf.find((x: any) => x.type !== "null") ?? js.anyOf[0]);
  return out;
}

/** Function declarations from the shared zod tool specs. 3.x Live models take JSON Schema (`parametersJsonSchema`);
 * the 2.5 native-audio models ignored it in testing (they invented arg names like item_id / option_choices), so they get
 * the classic `parameters` Schema. */
export function declarations(tools: GeminiLiveOptions["tools"], style: "json" | "openapi" = "json") {
  return Object.entries(tools).map(([name, t]) => {
    const js: any = z.toJSONSchema(t.schema, { io: "input" });
    delete js.$schema; delete js.additionalProperties;
    if (!Object.keys(js.properties ?? {}).length) return { name, description: t.description };
    return style === "openapi" ? { name, description: t.description, parameters: toGeminiSchema(js) } : { name, description: t.description, parametersJsonSchema: js };
  });
}

/** Live models this adapter has been run with. Native audio (gemini-2.5-flash-native-audio-*) speaks with the model's
 * own voice end to end; 3.1 flash live is the half-cascade preview. Both support function calling. */
export const DEFAULT_LIVE_MODEL = "gemini-2.5-flash-native-audio-latest";
export const isNativeAudio = (model: string) => /native-audio/.test(model);

export function liveConfig(c: { model: string; voice?: string; instructions: string; tools: GeminiLiveOptions["tools"]; silenceMs?: number }) {
  return {
    responseModalities: [Modality.AUDIO],
    systemInstruction: c.instructions,
    tools: [{ functionDeclarations: declarations(c.tools, c.model.includes("2.5") ? "openapi" : "json") as any }],
    speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: c.voice ?? "Sulafat" } } },
    inputAudioTranscription: {}, outputAudioTranscription: {},
    temperature: 0.3,
    // Gemini's own turn detection (server VAD) decides when the caller is done; HIGH end sensitivity + short silence
    // ends the turn quickly, HIGH start sensitivity lets a short "yes" / "sí" open a turn at all.
    realtimeInputConfig: { automaticActivityDetection: { startOfSpeechSensitivity: "START_SENSITIVITY_HIGH" as any, endOfSpeechSensitivity: "END_SENSITIVITY_HIGH" as any, silenceDurationMs: c.silenceMs ?? 200 } },
    // Thinking off / minimal for speed where the model takes the setting (newer Live models reject thinkingLevel).
    ...(c.model.includes("2.5") ? { thinkingConfig: { thinkingBudget: 0 } } : c.model.includes("3.1") ? { thinkingConfig: { thinkingLevel: "MINIMAL" } as any } : {}),
  };
}

export async function runGeminiLive(o: GeminiLiveOptions): Promise<{ close: () => void }> {
  const log = o.log ?? (() => {});
  const model = o.model ?? DEFAULT_LIVE_MODEL;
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
  const fillerMs = o.fillerMs ?? 400;
  const fillers: Partial<Record<"en" | "es", Int16Array>> = {};
  for (const l of ["en", "es"] as const) {
    const f = o.fillerDir && join(o.fillerDir, `${o.voice ?? "Sulafat"}-${l}.pcm`);
    if (f && existsSync(f)) { const b = readFileSync(f); fillers[l] = new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); }
  }
  let fillerTimer: ReturnType<typeof setTimeout> | undefined, fillerPlayed = false, heardThisTurn = "";
  const playRaw = async (pcm: Int16Array) => {
    if (o.audioDumpDir) turnBytes.push(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    const n = OUT_SR / 100;
    for (let i = 0; i + n <= pcm.length; i += n) await source.captureFrame(new AudioFrame(pcm.slice(i, i + n), OUT_SR, 1, n));
  };
  let tIn = 0, tFirstAudio = 0, tTool = 0, tLoud = 0;
  const onmessage = (m: LiveServerMessage) => {
    const sc = m.serverContent;
    const now = Date.now();
    if (sc?.inputTranscription?.text) tIn = now;
    if (m.toolCall) {
      tTool = now; log(`timing: toolCall ${tIn ? now - tIn : "?"} ms after last input transcript`);
      // Filler: the model goes quiet while a tool runs and it composes the reply. If nothing has played ~400 ms after the
      // tool call, say "Mm-hm, one sec." in the agent's own voice (pre-recorded from the same Gemini voice).
      const lang = detectLang(heardThisTurn) === "es" ? "es" : "en";
      if (fillers[lang] && fillerMs > 0 && !tFirstAudio && !fillerPlayed) {
        clearTimeout(fillerTimer);
        fillerTimer = setTimeout(() => {
          if (tFirstAudio || fillerPlayed) return;
          fillerPlayed = true; log(`filler (${lang}) after ${Date.now() - tTool} ms waiting on the tool/model`);
          chain = chain.then(() => playRaw(fillers[lang]!));
        }, fillerMs);
      }
    }
    if (sc?.modelTurn?.parts?.some((p) => p.inlineData) && !tFirstAudio) { tFirstAudio = now; log(`timing: first audio ${now - tLoud} ms after caller audio ended (as received), ${tIn ? now - tIn : "?"} ms after last input transcript${tTool ? `, ${now - tTool} ms after toolCall` : ""}`); }
    if (sc?.modelTurn?.parts?.some((p) => p.inlineData)) clearTimeout(fillerTimer);
    if (sc?.turnComplete) { tFirstAudio = 0; tTool = 0; fillerPlayed = false; heardThisTurn = ""; clearTimeout(fillerTimer); }
    if (sc?.inputTranscription?.text) heardThisTurn += sc.inputTranscription.text;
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
    config: liveConfig({ model, voice: o.voice, instructions: o.instructions, tools: o.tools, silenceMs: o.silenceMs }),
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
