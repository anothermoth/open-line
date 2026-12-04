// Simulated phone browser for the live call page: speaks Kokoro lines into /live over the WebSocket exactly as the page
// does (start message, 20 ms Int16 frames at 48 kHz, real-time pace, then silence), and prints the transcript it gets back.
//   node scripts/live-call-client.ts wss://<tunnel>/live?k=<code> "line 1" "line 2" ...
import WebSocket from "ws";
import { execFileSync } from "node:child_process";
const [url, ...lines] = process.argv.slice(2);
const speech = process.env.LOCAL_SPEECH_URL ?? "http://localhost:8000/v1";
const voice = process.env.CALLER_VOICE ?? "am_michael";
async function synth(text: string) {
  const r = await fetch(`${speech}/audio/speech`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ voice, input: text, response_format: "pcm", stream: false }) });
  const rate = Number(r.headers.get("x-sample-rate")); const b = Buffer.from(await r.arrayBuffer());
  const o = execFileSync("ffmpeg", ["-loglevel", "error", "-f", "s16le", "-ar", String(rate), "-ac", "1", "-i", "-", "-af", "aresample=48000", "-f", "s16le", "-"], { input: b, maxBuffer: 1 << 26 });
  return new Int16Array(o.buffer.slice(o.byteOffset, o.byteOffset + o.byteLength));
}
const pcms = await Promise.all(lines.map(synth));
const ws = new WebSocket(url);
let lastAgent = 0, firstAfter = 0, markEnd = 0, ready = false, agentBytes = 0;
const v2v: number[] = [];
ws.on("message", (d: Buffer, bin: boolean) => {
  if (!bin) { const m = JSON.parse(d.toString()); if (m.type === "ready") ready = true; if (m.type === "transcript") console.log(`  ${m.who}: ${m.text}`); return; }
  agentBytes += d.length;
  const p = new Int16Array(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));
  let loud = false; for (let i = 0; i < p.length; i += 4) if (Math.abs(p[i]) > 600) { loud = true; break; }
  if (loud) { const now = Date.now(); if (markEnd && !firstAfter && now - lastAgent > 400) firstAfter = now; lastAgent = now; }
});
await new Promise((ok, bad) => { ws.on("open", ok); ws.on("error", bad); });
for (let i = 0; i < 100 && !ready; i++) await new Promise((r) => setTimeout(r, 100));
if (!ready) { console.error("no ready from the live server"); process.exit(2); }
ws.send(JSON.stringify({ type: "start", sampleRate: 48000 }));
const N = 960; let t = Date.now(), sent = 0;
const frame = async (p: Int16Array) => { ws.send(Buffer.from(p.buffer, p.byteOffset, p.byteLength)); sent++; const w = t + sent * 20 - Date.now(); if (w > 0) await new Promise((r) => setTimeout(r, w)); };
const silence = async (ms: number) => { for (let i = 0; i < ms / 20; i++) await frame(new Int16Array(N)); };
await silence(4000); // the greeting plays first
for (const [i, p] of pcms.entries()) {
  console.log(`caller: ${lines[i]}`);
  firstAfter = 0; markEnd = 0;
  for (let k = 0; k < p.length; k += N) { const f = new Int16Array(N); f.set(p.subarray(k, k + N)); await frame(f); }
  markEnd = Date.now();
  const s = Date.now();
  while (Date.now() - s < 20000 && !(firstAfter && Date.now() - lastAgent > Number(process.env.QUIET_MS ?? 2000))) await silence(100);
  if (firstAfter) v2v.push(firstAfter - markEnd);
  console.log(`  [voice-to-voice through the tunnel: ${firstAfter ? firstAfter - markEnd : "no reply"} ms]`);
}
await silence(1000);
ws.close();
console.log(JSON.stringify({ v2v, agentAudioSec: +(agentBytes / 96000).toFixed(1) }));
setTimeout(() => process.exit(0), 1500);
