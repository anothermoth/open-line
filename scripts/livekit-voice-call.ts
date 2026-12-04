// Spoken caller for the LiveKit path. Synthesizes each line with a second local voice (Kokoro by default), publishes it as a
// microphone track, and records the agent's audio. Measures voice-to-voice latency: end of caller audio to the
// first audible agent audio. Writes a call recording (both sides on one timeline) to CALL_WAV.
//   LOCAL_SPEECH_URL=http://localhost:8000/v1 CALL_WAV=call.wav node scripts/livekit-voice-call.ts "a large margherita" "that's all" "yes"
import { AccessToken, AgentDispatchClient } from "livekit-server-sdk";
import { Room, RoomEvent, AudioSource, AudioFrame, AudioStream, LocalAudioTrack, TrackPublishOptions, TrackSource, TrackKind } from "@livekit/rtc-node";
import { writeFileSync, readFileSync, readdirSync, existsSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";

const url = process.env.LIVEKIT_URL ?? "ws://127.0.0.1:7880";
const key = process.env.LIVEKIT_API_KEY ?? "devkey", secret = process.env.LIVEKIT_API_SECRET ?? "secret";
const speech = process.env.LOCAL_SPEECH_URL ?? "http://localhost:8000/v1";
const voiceName = process.env.CALLER_VOICE ?? "am_michael";
const agentVoice = process.env.AGENT_VOICE ?? "auto";
// RAW_AGENT=1: keep the agent's own audio (e.g. Gemini Live's voice); only the caller is re-rendered. If GEMINI_AUDIO_DUMP
// points at the worker's dump dir, the agent's audio is Gemini's native 24 kHz PCM from the model stream (no LiveKit/Opus);
// otherwise it is the room audio as received.
const AUDIO_DUMP = process.env.GEMINI_AUDIO_DUMP;
const RAW_AGENT = process.env.RAW_AGENT === "1";
const agentTrack = new Float32Array(48000 * 600);
let agentEnd = 0;
function mixAgent(pcm: Int16Array, start: number) { for (let i = 0; i < pcm.length && start + i < agentTrack.length; i++) agentTrack[start + i] += pcm[i] / 32768; agentEnd = Math.max(agentEnd, start + pcm.length); }
// Piper only (TTS_ENGINE=piper): the demo soundtrack used high-quality Piper voices. Kokoro has one quality tier, so the live voice is the soundtrack voice.
const HIGH: Record<string, string> = {
  "en_US-ryan-medium": "en_US-ryan-high", "en_US-lessac-medium": "en_US-lessac-high",
  "es_MX-ald-medium": "es_MX-claude-high", auto: "auto-high",
};
function soundtrackVoice(live: string, text = "") {
  if (process.env.SOUNDTRACK_VOICE) return process.env.SOUNDTRACK_VOICE;
  if (process.env.TTS_ENGINE !== "piper") return live;
  if (live === "auto" || live === "auto-high") {
    const es = /[¿¡ñáéíóúü]/i.test(text) || (text.toLowerCase().match(/(hola|quisiera|pedido|gracias|correcto|todo|grande)/g)?.length ?? 0) >= 1;
    return es ? "es_MX-claude-high" : "en_US-lessac-high";
  }
  return HIGH[live] ?? live;
}
// Lines come from argv, or from SCENARIO=<file.json> {"lines":[{"id","text","voice?","speed?","bargeInMs?"}]} for the hard evals.
//   voice: a Kokoro voice for this line (accents, other speakers); speed: >1 = a fast talker (ffmpeg atempo);
//   bargeInMs: start this line that long after the agent starts its previous reply, talking over it.
// CALLER_WAV_DIR=<dir>: a recorded <dir>/<id>.wav (any rate; see docs/caller-script.md) replaces the Kokoro line.
// NOISE=restaurant|car|kitchen|<file.pcm> (48 kHz s16 mono loop, scripts/make-noise.py) + SNR_DB: a continuous noise bed under
// everything the caller's phone sends, silence included, at that speech-to-noise ratio.
type CallerLine = { id?: string; text: string; voice?: string; speed?: number; bargeInMs?: number };
const scenario: { lines: CallerLine[] } | null = process.env.SCENARIO ? JSON.parse(readFileSync(process.env.SCENARIO, "utf8")) : null;
const spec: CallerLine[] = scenario ? scenario.lines : process.argv.slice(2).map((text, i) => ({ id: `line-${i + 1}`, text }));
const lines = spec.map((l) => l.text);
const SR = 48000, me = "guest-15550100123";
const timeline = new Float32Array(SR * 600);
console.log("T0", Date.now());
const t0 = performance.now(), at = () => Math.floor(((performance.now() - t0) / 1000) * SR);
let end = 0, lastAgentAudio = 0, firstAgentAfter = Infinity, markEnd = 0, firstAnyAgent = 0;
const loudTimes: number[] = [];

// Everything is brought to 48 kHz with ffmpeg's swr resampler (windowed-sinc), not by sample-and-hold: the old nearest-sample
// upsampling of 22.05 kHz speech added audible imaging/aliasing.
function to48k(pcm: Int16Array, rate: number): Int16Array {
  if (rate === SR) return pcm;
  const out = execFileSync("ffmpeg", ["-loglevel", "error", "-f", "s16le", "-ar", String(rate), "-ac", "1", "-i", "-", "-af", "aresample=48000", "-f", "s16le", "-ar", "48000", "-ac", "1", "-"],
    { input: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), maxBuffer: 1 << 28 });
  return new Int16Array(out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength));
}
/** Synthesize with the local speech server; returns 48 kHz PCM (the server reports its native rate in x-sample-rate). */
async function synth(text: string, voice = voiceName): Promise<Int16Array> {
  const r = await fetch(`${speech}/audio/speech`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "tts", voice, input: text, response_format: "pcm", stream: false }) });
  const rate = Number(r.headers.get("x-sample-rate") ?? 22050);
  const b = Buffer.from(await r.arrayBuffer());
  return to48k(new Int16Array(b.buffer, b.byteOffset, b.byteLength >> 1), rate);
}
function readWav48k(path: string): Int16Array {
  const out = execFileSync("ffmpeg", ["-loglevel", "error", "-i", path, "-af", "aresample=48000", "-ac", "1", "-f", "s16le", "-ar", "48000", "-"], { maxBuffer: 1 << 28 });
  return new Int16Array(out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength));
}
function tempo(pcm: Int16Array, speed: number): Int16Array {
  if (!speed || speed === 1) return pcm;
  const out = execFileSync("ffmpeg", ["-loglevel", "error", "-f", "s16le", "-ar", "48000", "-ac", "1", "-i", "-", "-af", `atempo=${speed}`, "-f", "s16le", "-ar", "48000", "-ac", "1", "-"],
    { input: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), maxBuffer: 1 << 28 });
  return new Int16Array(out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength));
}
const WAV_DIR = process.env.CALLER_WAV_DIR;
const callerSource: string[] = [];
/** One caller line at 48 kHz: the human recording if CALLER_WAV_DIR has <id>.wav, else Kokoro (line voice, speed). */
async function callerLine(l: CallerLine, i: number, voice?: string): Promise<Int16Array> {
  const wav = WAV_DIR && l.id ? `${WAV_DIR}/${l.id}.wav` : "";
  if (wav && existsSync(wav)) { callerSource[i] = `recorded ${l.id}.wav`; return readWav48k(wav); }
  const v = voice ?? l.voice ?? voiceName;
  callerSource[i] = `kokoro ${v}${l.speed && l.speed !== 1 ? ` x${l.speed}` : ""}`;
  return tempo(await synth(l.text, v), l.speed ?? 1);
}
const activeRms = (pcm: Int16Array) => { let a = 0, n = 0; for (const v of pcm) if (Math.abs(v) > 500) { a += (v / 32768) ** 2; n++; } return Math.sqrt(a / Math.max(1, n)); };
let noise: Float32Array | null = null, noiseGain = 0, noisePos = 0;
function loadNoise(speechRms: number) {
  const n = process.env.NOISE; if (!n || n === "none") return;
  const path = n.includes("/") ? n : `${process.env.NOISE_DIR ?? "noise-cache"}/${n}.pcm`;
  const b = readFileSync(path); const i16 = new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  noise = Float32Array.from(i16, (v) => v / 32768);
  let acc = 0; for (const v of noise) acc += v * v; const nRms = Math.sqrt(acc / noise.length);
  const snr = Number(process.env.SNR_DB ?? 10);
  noiseGain = speechRms / nRms / 10 ** (snr / 20);
  console.log(`noise ${n} at ${snr} dB SNR (speech active RMS ${speechRms.toFixed(3)}, noise RMS after gain ${(nRms * noiseGain).toFixed(3)})`);
}
/** The phone's mic: speech (or silence) plus the noise bed, sample-aligned to the call clock. */
function withNoise(part: Int16Array): Int16Array {
  if (!noise) return part;
  const o = new Int16Array(part.length);
  for (let i = 0; i < part.length; i++) { o[i] = Math.max(-32768, Math.min(32767, Math.round(part[i] + noise[(noisePos + i) % noise.length] * noiseGain * 32767))); }
  noisePos = (noisePos + part.length) % noise.length;
  return o;
}
function mix(pcm: Int16Array, start: number) {
  for (let i = 0; i < pcm.length && start + i < timeline.length; i++) timeline[start + i] += pcm[i] / 32768;
  end = Math.max(end, start + pcm.length);
}

/** Pack a wall-clock agent buffer into contiguous turns, dropping mid-speech holes from late frames. */
function packTurns(buf: Float32Array, gapMs = 400): { pcm: Float32Array }[] {
  const gap = Math.floor((gapMs / 1000) * SR), turns: { pcm: Float32Array }[] = [];
  let i = 0;
  const loud = (k: number) => Math.abs(buf[k]) > 0.02;
  while (i < buf.length) {
    while (i < buf.length && !loud(i)) i++;
    if (i >= buf.length) break;
    let j = i, last = i;
    while (j < buf.length) {
      if (loud(j)) last = j;
      else if (j - last > gap) break;
      j++;
    }
    const slice = buf.subarray(i, last + 1);
    // Copy only the loud run, already contiguous in this slice — but the slice may still contain
    // short holes. Collapse runs of zeros longer than 2 ms by dropping them (don't insert silence).
    const out: number[] = [];
    const drop = Math.floor(0.002 * SR);
    let z = 0;
    for (let k = 0; k < slice.length; k++) {
      if (Math.abs(slice[k]) < 1e-8) { z++; if (z <= drop) out.push(0); }
      else { z = 0; out.push(slice[k]); }
    }
    turns.push({ pcm: Float32Array.from(out) });
    i = j;
  }
  return turns;
}
function floatToI16(x: Float32Array): Int16Array {
  const o = new Int16Array(x.length);
  for (let i = 0; i < x.length; i++) o[i] = Math.max(-32767, Math.min(32767, Math.round(x[i] * 32767)));
  return o;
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
    if (loud) {
      const now = performance.now();
      // Reply onset: the first loud frame after the caller finished that follows >=400 ms of agent quiet. An agent still
      // finishing its previous sentence (not interrupted by a barge-in) is not counted as a fast reply.
      const onset = now - lastAgentAudio > 400;
      loudTimes.push(now);
      lastAgentAudio = now;
      if (markEnd && firstAgentAfter === Infinity && onset) firstAgentAfter = now;
      if (!firstAnyAgent) firstAnyAgent = now;
    }
  }
});
await room.connect(url, await tok.toJwt(), { autoSubscribe: true, dynacast: false });
const source = new AudioSource(SR, 1); // publish at 48 kHz in 10 ms frames
await room.localParticipant!.publishTrack(LocalAudioTrack.createAudioTrack("mic", source), new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
for (let i = 0; i < 60 && !room.remoteParticipants.size; i++) await new Promise((r) => setTimeout(r, 500));
console.log(`room ${roomName}: agent joined = ${room.remoteParticipants.size > 0}`);

const chunk = SR / 100; // 10 ms frames
async function speak(pcm: Int16Array) {
  mix(pcm, at());
  for (let i = 0; i < pcm.length; i += chunk) {
    const part = new Int16Array(chunk); part.set(pcm.subarray(i, i + chunk));
    await source.captureFrame(new AudioFrame(withNoise(part), SR, 1, chunk));
  }
}
const silence = async (ms: number) => { for (let i = 0; i < ms / 10; i++) await source.captureFrame(new AudioFrame(withNoise(new Int16Array(chunk)), SR, 1, chunk)); };
const quietFor = async (ms: number, max: number) => { const s = performance.now(); while (performance.now() - s < max) { if (lastAgentAudio && performance.now() - lastAgentAudio > ms && firstAgentAfter !== Infinity) return; await silence(100); } };

// Synthesize every line up front so the caller track keeps streaming (as a phone does) instead of going quiet mid-call.
const pcms = await Promise.all(spec.map((l, i) => callerLine(l, i)));
loadNoise(pcms.reduce((a, p) => a + activeRms(p), 0) / Math.max(1, pcms.length));
await silence(1500); // the worker doesn't speak first: the caller starts after a beat
const results: { line: string; v2vMs: number | null; callerStartMs: number; agentStartMs: number | null; bargeIn?: any; source?: string }[] = [];
for (const [li, line] of lines.entries()) {
  const pcm = pcms[li];
  const callerStart = performance.now();
  firstAgentAfter = Infinity; markEnd = 0;
  const callerStartMs = Math.round(callerStart - t0);
  await speak(pcm);
  // captureFrame resolves when a frame is queued (the source buffers up to 1 s), not when it is sent. The old
  // measurement started the clock there; it is kept as v2vQueuedMs for comparison. The clock now starts after playout.
  const queuedEnd = performance.now();
  await source.waitForPlayout();
  markEnd = performance.now();
  const next = spec[li + 1];
  if (next?.bargeInMs != null) {
    // The next line talks over this reply: wait for the reply to start, then bargeInMs more, and go.
    const s0 = performance.now();
    while (firstAgentAfter === Infinity && performance.now() - s0 < Number(process.env.REPLY_TIMEOUT_MS ?? 90000)) await silence(20);
    await silence(next.bargeInMs);
  } else await quietFor(Number(process.env.QUIET_MS ?? 1500), Number(process.env.REPLY_TIMEOUT_MS ?? 90000)); // the caller waits this long after the agent goes quiet
  const v2v = firstAgentAfter === Infinity ? null : Math.round(firstAgentAfter - markEnd);
  const v2vQueued = firstAgentAfter === Infinity ? null : Math.round(firstAgentAfter - queuedEnd);
  let bargeIn: any;
  if (spec[li].bargeInMs != null) {
    // Did the agent stop talking when the caller cut in? Time from the caller starting to the agent's last loud frame
    // before a 400 ms gap (null = it kept talking for 3 s+ over the caller).
    const after = loudTimes.filter((t) => t >= callerStart);
    let stop: number | null = null, prev = callerStart;
    for (const t of after) { if (t - prev > 400) { stop = prev; break; } prev = t; }
    if (stop == null && performance.now() - prev > 400) stop = prev;
    const ms = stop == null ? null : Math.round(stop - callerStart);
    bargeIn = { agentStoppedAfterMs: ms, yielded: ms != null && ms < 1500 };
  }
  results.push({ line, v2vMs: v2v, v2vQueuedMs: v2vQueued, callerStartMs, agentStartMs: firstAgentAfter === Infinity ? null : Math.round(firstAgentAfter - t0), ...(bargeIn ? { bargeIn } : {}), source: callerSource[li] } as any);
  console.log(`caller: ${line}   [${callerSource[li]}; voice-to-voice ${v2v ?? "no reply"} ms; old queued-clock method ${v2vQueued ?? "-"} ms${bargeIn ? `; barge-in: agent stopped after ${bargeIn.agentStoppedAfterMs ?? "never"} ms` : ""}]`);
}
await silence(500);
for (const s of said) console.log("  " + s);
// Rebuild the soundtrack from clean TTS of the same text (Kokoro, 24 kHz, no Opus), placed at the real start times.
// The LiveKit/Opus room mix is intentionally not used on the video soundtrack.
timeline.fill(0); end = 0;
const agents = said.filter((s) => s.startsWith("agent: ")).map((s) => s.slice(7)).filter((x, i, a) => x !== a[i - 1]);
const cues: { who: string; text: string; startMs: number; voice: string }[] = [];
const agentPcms: { startMs: number; pcm: Int16Array }[] = [];
for (let i = 0; i < results.length; i++) {
  const recorded = callerSource[i]?.startsWith("recorded");
  const cv = recorded ? callerSource[i] : soundtrackVoice(spec[i].voice ?? voiceName, results[i].line);
  const cPcm = recorded || process.env.TTS_ENGINE !== "piper" ? pcms[i] : await callerLine(spec[i], i, cv);
  mix(cPcm, Math.floor((results[i].callerStartMs / 1000) * SR));
  cues.push({ who: "guest", text: results[i].line, startMs: results[i].callerStartMs, voice: cv });
  if (RAW_AGENT) continue;
  const startMs = results[i].agentStartMs;
  const text = agents[i];
  if (startMs == null || !text) { console.log(`clean-mix: missing agent turn ${i}`); continue; }
  const av = soundtrackVoice(agentVoice, text);
  const aPcm = await synth(text, av);
  mix(aPcm, Math.floor((startMs / 1000) * SR));
  agentPcms.push({ startMs, pcm: aPcm });
  cues.push({ who: "agent", text, startMs, voice: av });
  console.log(`clean-mix agent @ ${startMs} ms [${av}]: ${text.slice(0, 80)}`);
}
let agentSource = "none";
if (process.env.CALL_WAV) {
  const cuePath = process.env.CALL_WAV.replace(/\.wav$/, ".cues.json");
  // Float32 render (scripts/audio-mix.py): per-stem gain + true-peak limiter, no int16 until the WAV is written.
  const tmp = process.env.CALL_WAV.replace(/\.wav$/, ".stems");
  mkdirSync(tmp, { recursive: true });
  const stems: { role: string; startMs: number; rate: number; file: string; alignLead?: boolean; filler?: string; fillerRate?: number }[] = [];
  const writePcm = (name: string, pcm: Int16Array, rate = SR) => {
    const f = `${tmp}/${name}.pcm`; writeFileSync(f, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)); return { file: f, rate };
  };
  for (let i = 0; i < results.length; i++) {
    const { file, rate } = writePcm(`guest-${i}`, pcms[i]);
    stems.push({ role: "guest", startMs: results[i].callerStartMs, rate, file });
  }
  if (RAW_AGENT) {
    const dirs = [AUDIO_DUMP, process.env.GEMINI_AUDIO_DUMP, "/workspace/open-line-work/gdump", "/tmp/gdump"].filter((d): d is string => !!d);
    let files: string[] = [];
    for (const d of dirs) {
      if (!existsSync(d)) continue;
      const cand = readdirSync(d).filter((f) => f.startsWith(`${roomName}-turn-`) && f.endsWith(".pcm") && !f.includes("interrupted"))
        .sort((a, b) => Number(a.match(/turn-(\d+)/)![1]) - Number(b.match(/turn-(\d+)/)![1])).map((f) => `${d}/${f}`);
      if (cand.length) { files = cand; break; }
    }
    const replied = results.filter((r) => r.agentStartMs != null);
    const fillerEs = ["/workspace/open-line-work/fillers/Sulafat-es.pcm", "/workspace/open-line-demo/gemini-fillers/Sulafat-es.pcm"].find((f) => existsSync(f));
    const fillerEn = ["/workspace/open-line-work/fillers/Sulafat-en.pcm", "/workspace/open-line-demo/gemini-fillers/Sulafat-en.pcm"].find((f) => existsSync(f));
    const es = /[¿¡ñáéíóúü]|\b(hola|quisiera|pedido|gracias|correcto|todo|grande)\b/i.test(results[0]?.line ?? "");
    if (files.length && files.length === replied.length) {
      const filler = es ? fillerEs : fillerEn;
      files.forEach((f, k) => stems.push({ role: "agent", startMs: replied[k].agentStartMs!, rate: 24000, file: f, alignLead: true, ...(filler ? { filler, fillerRate: 24000 } : {}) }));
      agentSource = `gemini-native-24k (${files.length} replies)`;
    } else {
      if (AUDIO_DUMP || files.length) console.log(`warning: ${files.length} native Gemini audio files for ${replied.length} replies; packing room audio (no wall-clock zeros)`);
      // Pack received frames into contiguous turns (split on 400 ms of quiet). Placing by wall clock used to
      // insert mid-speech digital silence whenever a LiveKit frame arrived late.
      const packed = packTurns(agentTrack.subarray(0, agentEnd));
      packed.forEach((t, k) => {
        if (k >= replied.length) return;
        const { file, rate } = writePcm(`agent-room-${k}`, floatToI16(t.pcm), SR);
        stems.push({ role: "agent", startMs: replied[k].agentStartMs!, rate, file, alignLead: true });
      });
      agentSource = `livekit-room-audio-packed (${Math.min(packed.length, replied.length)} turns)`;
    }
    console.log(`agent audio source: ${agentSource}`);
  } else {
    agentPcms.forEach((t, k) => {
      const { file, rate } = writePcm(`agent-${k}`, t.pcm);
      stems.push({ role: "agent", startMs: t.startMs, rate, file });
    });
    agentSource = "kokoro-rerrender";
  }
  writeFileSync(cuePath, JSON.stringify({ results, cues, agents, agentSource, noise: process.env.NOISE ?? "none", snrDb: noise ? Number(process.env.SNR_DB ?? 10) : null, room: roomName }, null, 2));
  const job: any = { stems };
  if (noise) job.noise = { file: (process.env.NOISE ?? "").includes("/") ? process.env.NOISE : `${process.env.NOISE_DIR ?? "noise-cache"}/${process.env.NOISE}.pcm`, rate: 48000, gain: noiseGain };
  writeFileSync(`${tmp}/job.json`, JSON.stringify(job, null, 2));
  execFileSync("python3", ["scripts/audio-mix.py", "render-call", `${tmp}/job.json`, process.env.CALL_WAV], { stdio: "inherit" });
  console.log(`recording: ${process.env.CALL_WAV}`);
}

console.log(JSON.stringify({ room: roomName, results }));
await room.disconnect();
process.exit(0);
