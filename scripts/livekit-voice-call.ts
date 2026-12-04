// Spoken caller for the LiveKit path. Synthesizes each line with a second local Piper voice, publishes it as a
// microphone track, and records the agent's audio. Measures voice-to-voice latency: end of caller audio to the
// first audible agent audio. Writes a call recording (both sides on one timeline) to CALL_WAV.
//   LOCAL_SPEECH_URL=http://localhost:8000/v1 CALL_WAV=call.wav node scripts/livekit-voice-call.ts "a large margherita" "that's all" "yes"
import { AccessToken, AgentDispatchClient } from "livekit-server-sdk";
import { Room, RoomEvent, AudioSource, AudioFrame, AudioStream, LocalAudioTrack, TrackPublishOptions, TrackSource, TrackKind } from "@livekit/rtc-node";
import { writeFileSync } from "node:fs";

const url = process.env.LIVEKIT_URL ?? "ws://127.0.0.1:7880";
const key = process.env.LIVEKIT_API_KEY ?? "devkey", secret = process.env.LIVEKIT_API_SECRET ?? "secret";
const speech = process.env.LOCAL_SPEECH_URL ?? "http://localhost:8000/v1";
const voiceName = process.env.CALLER_VOICE ?? "en_US-ryan-high";
const agentVoice = process.env.AGENT_VOICE ?? "auto";
// RAW_AGENT=1: keep the agent's own audio as received from the room (e.g. Gemini Live's voice); only the caller is re-rendered.
const RAW_AGENT = process.env.RAW_AGENT === "1";
const agentTrack = new Float32Array(48000 * 600);
let agentEnd = 0;
function mixAgent(pcm: Int16Array, start: number) { for (let i = 0; i < pcm.length && start + i < agentTrack.length; i++) agentTrack[start + i] += pcm[i] / 32768; agentEnd = Math.max(agentEnd, start + pcm.length); }
const HIGH: Record<string, string> = {
  "en_US-ryan-medium": "en_US-ryan-high",
  "en_US-lessac-medium": "en_US-lessac-high",
  "en_US-ryan-high": "en_US-ryan-high",
  "en_US-lessac-high": "en_US-lessac-high",
  "es_MX-ald-medium": "es_MX-claude-high",
  "es_MX-claude-high": "es_MX-claude-high",
  auto: "auto-high",
};
function soundtrackVoice(live: string, text = "") {
  if (process.env.SOUNDTRACK_VOICE) return process.env.SOUNDTRACK_VOICE;
  if (live === "auto" || live === "auto-high") {
    const es = /[¿¡ñáéíóúü]/i.test(text) || (text.toLowerCase().match(/(hola|quisiera|pedido|gracias|correcto|todo|grande)/g)?.length ?? 0) >= 1;
    return es ? "es_MX-claude-high" : "en_US-lessac-high";
  }
  return HIGH[live] ?? live;
}
const lines = process.argv.slice(2);
const SR = 48000, PIPER_SR = 22050, me = "guest-15550100123";
const timeline = new Float32Array(SR * 600);
console.log("T0", Date.now());
const t0 = performance.now(), at = () => Math.floor(((performance.now() - t0) / 1000) * SR);
let end = 0, lastAgentAudio = 0, firstAgentAfter = Infinity, markEnd = 0;

async function synth(text: string, voice = voiceName): Promise<Int16Array> {
  const r = await fetch(`${speech}/audio/speech`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "piper", voice, input: text, response_format: "pcm", stream: false }) });
  const b = Buffer.from(await r.arrayBuffer());
  return new Int16Array(b.buffer, b.byteOffset, b.byteLength >> 1);
}
function mix(pcm: Int16Array, rate: number, start: number) {
  const n = Math.floor((pcm.length * SR) / rate);
  for (let i = 0; i < n && start + i < timeline.length; i++) timeline[start + i] += pcm[Math.floor((i * rate) / SR)] / 32768;
  end = Math.max(end, start + n);
}

const roomName = `voice-${Date.now()}`;
await new AgentDispatchClient(url.replace(/^ws/, "http"), key, secret).createDispatch(roomName, process.env.AGENT_NAME ?? "owner-clone");
const tok = new AccessToken(key, secret, { identity: me });
tok.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true, canPublishData: true });
const room = new Room();
const said: string[] = [];
room.registerTextStreamHandler("lk.transcription", async (reader, from) => {
  const text = (await reader.readAll()).trim();
  if (text) said.push(`${from.identity === me ? "heard caller" : "agent"}: ${text}`);
});
room.on(RoomEvent.TrackSubscribed, async (track) => {
  if (track.kind !== TrackKind.KIND_AUDIO) return;
  for await (const f of new AudioStream(track, SR, 1) as any) {
    const frame: AudioFrame = f.frame ?? f;
    const start = at();
    let loud = false;
    for (let i = 0; i < frame.data.length; i++) if (Math.abs(frame.data[i]) > 600) { loud = true; break; }
    if (RAW_AGENT) mixAgent(frame.data, start);
    if (loud) { lastAgentAudio = performance.now(); if (markEnd && firstAgentAfter === Infinity) firstAgentAfter = performance.now(); }
  }
});
await room.connect(url, await tok.toJwt(), { autoSubscribe: true, dynacast: false });
const source = new AudioSource(SR, 1); // 22050 Hz doesn't split into 10 ms frames; publish at 48 kHz
await room.localParticipant!.publishTrack(LocalAudioTrack.createAudioTrack("mic", source), new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
for (let i = 0; i < 60 && !room.remoteParticipants.size; i++) await new Promise((r) => setTimeout(r, 500));
console.log(`room ${roomName}: agent joined = ${room.remoteParticipants.size > 0}`);

const chunk = SR / 100; // 10 ms frames
const resample = (pcm: Int16Array, rate: number) => {
  const n = Math.floor((pcm.length * SR) / rate), out = new Int16Array(n);
  for (let i = 0; i < n; i++) { const x = (i * rate) / SR, j = Math.floor(x), f = x - j; out[i] = Math.round(pcm[j] * (1 - f) + (pcm[j + 1] ?? pcm[j]) * f); }
  return out;
};
async function speak(raw: Int16Array) {
  const pcm = resample(raw, PIPER_SR);
  mix(pcm, SR, at());
  for (let i = 0; i < pcm.length; i += chunk) {
    const part = new Int16Array(chunk); part.set(pcm.subarray(i, i + chunk));
    await source.captureFrame(new AudioFrame(part, SR, 1, chunk));
  }
}
const silence = async (ms: number) => { for (let i = 0; i < ms / 10; i++) await source.captureFrame(new AudioFrame(new Int16Array(chunk), SR, 1, chunk)); };
const quietFor = async (ms: number, max: number) => { const s = performance.now(); while (performance.now() - s < max) { if (lastAgentAudio && performance.now() - lastAgentAudio > ms && firstAgentAfter !== Infinity) return; await silence(100); } };

// Synthesize every line up front so the caller track keeps streaming (as a phone does) instead of going quiet mid-call.
const pcms = await Promise.all(lines.map((l) => synth(l)));
await silence(1500); // the worker doesn't speak first: the caller starts after a beat
const results: { line: string; v2vMs: number | null; callerStartMs: number; agentStartMs: number | null }[] = [];
for (const [li, line] of lines.entries()) {
  const pcm = pcms[li];
  firstAgentAfter = Infinity; markEnd = 0;
  const callerStartMs = Math.round(performance.now() - t0);
  await speak(pcm);
  // captureFrame resolves when a frame is queued (the source buffers up to 1 s), not when it is sent. The old
  // measurement started the clock there; it is kept as v2vQueuedMs for comparison. The clock now starts after playout.
  const queuedEnd = performance.now();
  await source.waitForPlayout();
  markEnd = performance.now();
  await quietFor(Number(process.env.QUIET_MS ?? 1500), Number(process.env.REPLY_TIMEOUT_MS ?? 90000)); // the caller waits this long after the agent goes quiet
  const v2v = firstAgentAfter === Infinity ? null : Math.round(firstAgentAfter - markEnd);
  const v2vQueued = firstAgentAfter === Infinity ? null : Math.round(firstAgentAfter - queuedEnd);
  results.push({ line, v2vMs: v2v, v2vQueuedMs: v2vQueued, callerStartMs, agentStartMs: firstAgentAfter === Infinity ? null : Math.round(firstAgentAfter - t0) } as any);
  console.log(`caller: ${line}   [voice-to-voice ${v2v ?? "no reply"} ms; old queued-clock method ${v2vQueued ?? "-"} ms]`);
}
await silence(500);
for (const s of said) console.log("  " + s);
// Rebuild both sides from clean high-quality Piper of the same text, placed at the real start times.
// The LiveKit/Opus room mix is intentionally not used on the video soundtrack.
timeline.fill(0); end = 0;
const agents = said.filter((s) => s.startsWith("agent: ")).map((s) => s.slice(7)).filter((x, i, a) => x !== a[i - 1]);
const cues: { who: string; text: string; startMs: number; voice: string }[] = [];
for (let i = 0; i < results.length; i++) {
  const cv = soundtrackVoice(voiceName, results[i].line);
  const cPcm = await synth(results[i].line, cv);
  mix(cPcm, PIPER_SR, Math.floor((results[i].callerStartMs / 1000) * SR));
  cues.push({ who: "guest", text: results[i].line, startMs: results[i].callerStartMs, voice: cv });
  if (RAW_AGENT) continue;
  const startMs = results[i].agentStartMs;
  const text = agents[i];
  if (startMs == null || !text) { console.log(`clean-mix: missing agent turn ${i}`); continue; }
  const av = soundtrackVoice(agentVoice, text);
  const aPcm = await synth(text, av);
  mix(aPcm, PIPER_SR, Math.floor((startMs / 1000) * SR));
  cues.push({ who: "agent", text, startMs, voice: av });
  console.log(`clean-mix agent @ ${startMs} ms [${av}]: ${text.slice(0, 80)}`);
}
if (RAW_AGENT) { for (let i = 0; i < agentEnd; i++) timeline[i] += agentTrack[i]; end = Math.max(end, agentEnd); }
if (process.env.CALL_WAV) {
  const cuePath = process.env.CALL_WAV.replace(/\.wav$/, ".cues.json");
  writeFileSync(cuePath, JSON.stringify({ results, cues, agents }, null, 2));
  const pcm = Buffer.alloc(end * 2);
  for (let i = 0; i < end; i++) pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(timeline[i] * 32767))), i * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(SR, 24); h.writeUInt32LE(SR * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  writeFileSync(process.env.CALL_WAV, Buffer.concat([h, pcm]));
  console.log(`recording: ${process.env.CALL_WAV} (${(end / SR).toFixed(1)} s)`);
}
console.log(JSON.stringify({ room: roomName, results }));
await room.disconnect();
process.exit(0);
