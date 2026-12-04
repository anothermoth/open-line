// End-to-end test of the real call page (public/call.html) in headless Chrome: a fake microphone plays a WAV of caller
// lines (Kokoro, with gaps), the page taps "Call", and we read the live transcript off the page.
//   node scripts/live-call-browser-test.ts 'https://<tunnel>/call?k=<code>' "line 1" "line 2" ...
// LINE_GAP_S (default 9) = seconds of silence after each line for the agent to answer.
import { spawn, execFileSync } from "node:child_process";
import { writeFileSync, rmSync } from "node:fs";
const [url, ...lines] = process.argv.slice(2);
const speech = process.env.LOCAL_SPEECH_URL ?? "http://localhost:8000/v1";
const voice = process.env.CALLER_VOICE ?? "am_michael", gap = Number(process.env.LINE_GAP_S ?? 9);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Caller WAV: 6 s for the greeting, then each line followed by a gap.
const parts: Buffer[] = [];
const silence = (s: number) => Buffer.alloc(Math.round(s * 48000) * 2);
parts.push(silence(6));
for (const text of lines) {
  const r = await fetch(`${speech}/audio/speech`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ voice, input: text, response_format: "pcm", stream: false }) });
  const rate = Number(r.headers.get("x-sample-rate"));
  parts.push(execFileSync("ffmpeg", ["-loglevel", "error", "-f", "s16le", "-ar", String(rate), "-ac", "1", "-i", "-", "-af", "aresample=48000", "-f", "s16le", "-"], { input: Buffer.from(await r.arrayBuffer()), maxBuffer: 1 << 26 }));
  parts.push(silence(gap));
}
const pcm = Buffer.concat(parts), wav = "/tmp/live-call-fake-mic.wav", h = Buffer.alloc(44);
h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
h.writeUInt32LE(48000, 24); h.writeUInt32LE(96000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
writeFileSync(wav, Buffer.concat([h, pcm]));
const total = pcm.length / 96000;
rmSync("/tmp/live-call-chrome", { recursive: true, force: true });
const chrome = spawn("google-chrome", ["--headless=new", "--remote-debugging-port=9334", "--user-data-dir=/tmp/live-call-chrome", "--no-first-run",
  "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}%noloop`, "--autoplay-policy=no-user-gesture-required", "about:blank"], { stdio: "ignore" });
let tabs: any[] = [];
for (let i = 0; i < 50 && !tabs.length; i++) { await sleep(200); tabs = await fetch("http://127.0.0.1:9334/json/list").then((r) => r.json()).catch(() => []); }
const ws = new WebSocket(tabs.find((t) => t.type === "page").webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let seq = 0; const waiting = new Map<number, (v: any) => void>();
ws.addEventListener("message", (e: any) => { const m = JSON.parse(String(e.data)); if (m.id && waiting.has(m.id)) { waiting.get(m.id)!(m.result ?? m); waiting.delete(m.id); } });
const cdp = (method: string, params: object = {}) => new Promise<any>((ok) => { const id = ++seq; waiting.set(id, ok); ws.send(JSON.stringify({ id, method, params })); });
const js = async (expr: string) => (await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result?.value;
await cdp("Page.navigate", { url }); await sleep(3000);
console.log("page title:", await js("document.title"), "| button:", await js("document.getElementById('btn').textContent"));
await js("document.getElementById('btn').click()");
const t0 = Date.now(); let seen = 0;
while (Date.now() - t0 < (total + 8) * 1000) {
  await sleep(1000);
  const rows: string[] = await js("[...document.querySelectorAll('#log .l')].map(d => d.className.replace('l ','') + ': ' + d.textContent)") ?? [];
  for (const r of rows.slice(seen)) console.log("  " + r); seen = rows.length;
}
console.log("status:", await js("document.getElementById('status').textContent"));
await js("document.getElementById('btn').click()"); await sleep(2500);
console.log("after hang-up:", await js("document.getElementById('status').textContent"));
chrome.kill(); process.exit(0);
