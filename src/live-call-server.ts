// Live call bridge: a phone browser calls the agent over the internet.
// The box has no inbound ports and no outbound UDP, so WebRTC media can't reach livekit-server from outside, and free quick
// tunnels (cloudflared) only carry HTTP and WebSockets. So the browser streams mic audio over a WebSocket to this server,
// which joins the LiveKit room as the caller (rtc-node), publishes that audio, and streams the agent's audio back.
// The agent side is unchanged: a normal LiveKit dispatch to the worker (local or Gemini path).
// Only this server is exposed through the tunnel (not the core app or livekit-server). It serves /call and /live (ws).
//   LIVE_CALL_CODE=<secret> PORT_LIVE=8797 node src/live-call-server.ts
// Recordings go to LIVE_CALL_DIR (default /workspace/open-line-demo/live-calls): <room>-caller.wav (browser mic as sent,
// before any codec), <room>-agent.wav (agent audio as the caller heard it), <room>-mix.wav (stereo: caller L, agent R),
// <room>.json (transcript, order, timings).
import { createServer } from "node:http";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { AccessToken, AgentDispatchClient } from "livekit-server-sdk";
import { Room, RoomEvent, AudioSource, AudioFrame, AudioStream, LocalAudioTrack, TrackPublishOptions, TrackSource, TrackKind } from "@livekit/rtc-node";
import { ROOT } from "./app.ts";

const PORT = Number(process.env.PORT_LIVE ?? 8797);
const CODE = process.env.LIVE_CALL_CODE ?? "";
const LK = process.env.LIVEKIT_URL ?? "ws://127.0.0.1:7880";
const KEY = process.env.LIVEKIT_API_KEY ?? "devkey", SECRET = process.env.LIVEKIT_API_SECRET ?? "secret";
const AGENT = process.env.LIVE_AGENT_NAME ?? "open-line-gemini";
const CORE = process.env.OWNER_CLONE_URL ?? "http://localhost:8787";
const DIR = process.env.LIVE_CALL_DIR ?? "/workspace/open-line-demo/live-calls";
const OUT_SR = 48000;

function wav(pcm: Int16Array, rate: number, channels = 1): Buffer {
  const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2 * channels, 28); h.writeUInt16LE(2 * channels, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
/** A mono track written on the call's wall clock: gaps (no frames) become silence, so both sides line up. */
class Track {
  parts: Int16Array[] = []; n = 0; rate: number; t0: number;
  constructor(rate: number, t0: number) { this.rate = rate; this.t0 = t0; }
  push(pcm: Int16Array) {
    const due = Math.round(((Date.now() - this.t0) / 1000) * this.rate) - pcm.length;
    if (due - this.n > this.rate * 0.12) { const gap = new Int16Array(due - this.n); this.parts.push(gap); this.n += gap.length; }
    this.parts.push(pcm); this.n += pcm.length;
  }
  all() { const o = new Int16Array(this.n); let k = 0; for (const p of this.parts) { o.set(p, k); k += p.length; } return o; }
}
const resample = (x: Int16Array, from: number, to: number) => {
  if (from === to) return x;
  const n = Math.floor((x.length * to) / from), o = new Int16Array(n);
  for (let i = 0; i < n; i++) { const t = (i * from) / to, j = Math.floor(t), f = t - j; o[i] = Math.round((x[j] ?? 0) * (1 - f) + (x[j + 1] ?? x[j] ?? 0) * f); }
  return o;
};

async function bridge(ws: WebSocket, lang: string) {
  const room = `live-${Date.now()}`, me = `guest-web-${Date.now()}`, t0 = Date.now();
  const send = (o: unknown) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(o)); };
  const before = new Set(((await fetch(CORE + "/api/state").then((x) => x.json()).catch(() => ({ orders: [] }))).orders ?? []).map((o: any) => o.id));
  await new AgentDispatchClient(LK.replace(/^ws/, "http"), KEY, SECRET).createDispatch(room, AGENT);
  const tok = new AccessToken(KEY, SECRET, { identity: me, ttl: "30m" });
  tok.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true, canPublishData: true });
  const r = new Room();
  await r.connect(LK, await tok.toJwt(), { autoSubscribe: true, dynacast: false });
  let micRate = 48000, source: AudioSource | null = null, micRem = new Int16Array(0);
  const caller = new Track(48000, t0), agent = new Track(OUT_SR, t0);
  const timings: { callerEndMs?: number; agentStartMs?: number }[] = [];
  let lastLoudCaller = 0, lastLoudAgent = 0;
  r.on(RoomEvent.TrackSubscribed, async (track) => {
    if (track.kind !== TrackKind.KIND_AUDIO) return;
    for await (const f of new AudioStream(track, OUT_SR, 1) as any) {
      const frame: AudioFrame = f.frame ?? f;
      agent.push(frame.data);
      let loud = false; for (let i = 0; i < frame.data.length; i += 4) if (Math.abs(frame.data[i]) > 600) { loud = true; break; }
      if (loud) { const now = Date.now(); if (now - lastLoudAgent > 400 && lastLoudCaller) timings.push({ callerEndMs: lastLoudCaller - t0, agentStartMs: now - t0 }); lastLoudAgent = now; }
      if (ws.readyState === ws.OPEN) ws.send(Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength));
    }
  });
  // Transcript: the core's call record (both sides, both voice paths), polled and pushed to the page.
  let seen = 0, callId = "";
  const poll = setInterval(async () => {
    try {
      const st = await fetch(CORE + "/api/state").then((x) => x.json());
      const call = st.calls.find((c: any) => c.from === `livekit:${room}`);
      if (!call) return; callId = call.id;
      for (const l of call.transcript.slice(seen)) send({ type: "transcript", who: l.who, text: l.text });
      seen = call.transcript.length;
    } catch {}
  }, 600);
  // Register the handler before "ready": the client may send "start" as soon as the socket opens.
  ws.on("message", async (data: Buffer, isBinary: boolean) => {
    if (!isBinary) { const m = JSON.parse(data.toString()); if (m.type === "start") { micRate = m.sampleRate ?? 48000; source = new AudioSource(micRate, 1); await r.localParticipant!.publishTrack(LocalAudioTrack.createAudioTrack("mic", source), new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE })); } return; }
    if (!source) return;
    let pcm = new Int16Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    caller.push(resample(pcm, micRate, 48000));
    for (let i = 0; i < pcm.length; i += 8) if (Math.abs(pcm[i]) > 1200) { lastLoudCaller = Date.now(); break; }
    if (micRem.length) { const m = new Int16Array(micRem.length + pcm.length); m.set(micRem); m.set(pcm, micRem.length); pcm = m; }
    const n = micRate / 100; let i = 0;
    for (; i + n <= pcm.length; i += n) source.captureFrame(new AudioFrame(pcm.slice(i, i + n), micRate, 1, n)).catch(() => {});
    micRem = pcm.slice(i);
  });
  send({ type: "ready", room });
  ws.on("close", async () => {
    clearInterval(poll);
    await new Promise((x) => setTimeout(x, 700));
    await r.disconnect().catch(() => {});
    mkdirSync(DIR, { recursive: true });
    const c = caller.all(), a = agent.all(), n = Math.max(c.length, a.length), st = new Int16Array(n * 2);
    for (let i = 0; i < n; i++) { st[2 * i] = c[i] ?? 0; st[2 * i + 1] = a[i] ?? 0; }
    writeFileSync(join(DIR, `${room}-caller.wav`), wav(c, 48000));
    writeFileSync(join(DIR, `${room}-agent.wav`), wav(a, OUT_SR));
    writeFileSync(join(DIR, `${room}-mix.wav`), wav(st, 48000, 2));
    const s = await fetch(CORE + "/api/state").then((x) => x.json()).catch(() => null);
    const call = s?.calls.find((x: any) => x.from === `livekit:${room}`);
    writeFileSync(join(DIR, `${room}.json`), JSON.stringify({ room, agent: AGENT, lang, startedAt: new Date(t0).toISOString(), durationSec: (Date.now() - t0) / 1000, callId,
      transcript: call?.transcript ?? [], v2vMs: timings.map((t) => t.agentStartMs! - t.callerEndMs!).filter((x) => x > 0 && x < 15000),
      orders: s?.orders.filter((o: any) => !before.has(o.id)) ?? [] }, null, 2));
    console.log(`[live] ${room} ended, ${(n / 48000).toFixed(1)} s recorded to ${DIR}`);
  });
}

const page = () => readFileSync(join(ROOT, "public/call.html"), "utf8");
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname === "/" || url.pathname === "/call") {
    let name = process.env.LIVE_CALL_NAME;
    if (!name) name = await fetch(CORE + "/api/state").then((x) => x.json()).then((s) => s.menu?.restaurant?.name).catch(() => null) ?? "the restaurant";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    return res.end(page().replaceAll("{{NAME}}", name!.replace(/&/g, "&amp;").replace(/[<"]/g, "")));
  }
  if (url.pathname === "/healthz") { res.writeHead(200); return res.end("ok"); }
  res.writeHead(404); res.end("not found");
});
const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, sock, head) => {
  const url = new URL(req.url ?? "/", "http://x");
  // The tunnel URL is public: without the code, nobody can start a call (and spend the model quota).
  if (url.pathname !== "/live" || !CODE || url.searchParams.get("k") !== CODE) { sock.write("HTTP/1.1 403 Forbidden\r\n\r\n"); return sock.destroy(); }
  wss.handleUpgrade(req, sock, head, (ws) => { bridge(ws, url.searchParams.get("lang") ?? "auto").catch((e) => { console.error("[live]", e); ws.close(); }); });
});
server.listen(PORT, "127.0.0.1", () => console.log(`[live] call page on http://localhost:${PORT}/call  agent=${AGENT}`));
