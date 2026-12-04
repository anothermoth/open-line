// Records the captioned demo video: headless Chrome (DevTools protocol) screenshots of the live dashboard,
// a real spoken LiveKit call's audio, and ffmpeg. No narration. Needs the core server, livekit-server, the worker
// (OPEN_LINE_BRAIN=core LOCAL_SPEECH_URL=...), and voice-local/server.py running. The Gemini Live segment needs a
// second worker: AGENT_NAME=open-line-gemini OPEN_LINE_VOICE=gemini-live GEMINI_API_KEY=... (skip it with GEMINI_SEGMENT=off).
//   OUT_DIR=/workspace/open-line-demo node scripts/record-demo.ts
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const OUT = process.env.OUT_DIR ?? "/workspace/open-line-demo";
const APP = process.env.APP_URL ?? "http://localhost:8787";
const REAL_MENU = process.env.REAL_MENU_URL ?? "https://hearthpizzeria.com/needham-hearth-pizzeria-food-menu";
const W = 1600, H = 1000, FR = join(OUT, "frames");
rmSync(FR, { recursive: true, force: true }); mkdirSync(FR, { recursive: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const post = (p: string, b: unknown) => fetch(APP + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json());

const chrome = spawn("google-chrome", ["--headless=new", "--remote-debugging-port=9333", "--user-data-dir=/tmp/open-line-rec", `--window-size=${W},${H}`, "--hide-scrollbars", "--no-first-run", "--disable-gpu", "about:blank"], { stdio: "ignore" });
let tabs: any[] = [];
for (let i = 0; i < 50 && !tabs.length; i++) { await sleep(200); tabs = await fetch("http://127.0.0.1:9333/json/list").then((r) => r.json()).catch(() => []); }
const ws = new WebSocket(tabs.find((t) => t.type === "page").webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let seq = 0; const waiting = new Map<number, (v: any) => void>();
ws.addEventListener("message", (e: any) => { const m = JSON.parse(String(e.data)); if (m.id && waiting.has(m.id)) { waiting.get(m.id)!(m.result ?? m); waiting.delete(m.id); } });
const cdp = (method: string, params: object = {}) => new Promise<any>((ok) => { const id = ++seq; waiting.set(id, ok); ws.send(JSON.stringify({ id, method, params })); });
const js = async (expr: string) => (await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result?.value;
await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });

// Caption bar and an optional stopwatch, injected into whatever page is showing.
const OVERLAY = `(() => { if (window.__cap) return; const d = document.createElement('div'); d.id='__cap';
  d.style.cssText='position:fixed;left:0;right:0;bottom:0;z-index:99999;background:rgba(10,10,14,.88);color:#fff;font:600 27px/1.35 system-ui,sans-serif;padding:18px 34px;min-height:40px';
  const t = document.createElement('div'); t.id='__timer'; t.style.cssText='position:fixed;top:14px;right:18px;z-index:99999;background:#111;color:#7CFC9A;font:700 30px ui-monospace,monospace;padding:8px 16px;border-radius:8px;display:none';
  document.body.append(d, t); window.__cap = (s) => { d.innerHTML = s; };
  window.__timer = (on) => { if (!on) { clearInterval(window.__ti); return; } const s0 = performance.now(); t.style.display='block'; window.__ti = setInterval(() => t.textContent = '⏱ ' + ((performance.now() - s0) / 1000).toFixed(1) + ' s', 100); };
  window.__hideTimer = () => t.style.display='none'; })()`;
const cap = async (html: string) => { await js(OVERLAY); await js(`window.__cap(${JSON.stringify(html)})`); };
let navigating = false;
const go = async (url: string) => { navigating = true; await sleep(300); await cdp("Page.navigate", { url }); await sleep(1200); navigating = false; await js(OVERLAY); };
const into = (id: string, block = "start") => js(`document.getElementById('${id}').closest('section').scrollIntoView({block:'${block}'})`);

// Frame grabber: screenshots as fast as Chrome gives them, each with its wall-clock time.
const frames: { file: string; t: number }[] = [];
const rec0 = Date.now(); let recording = true;
const grab = (async () => {
  while (recording) {
    if (navigating) { await sleep(50); continue; } // a capture issued mid-navigation can hang
    const r = await Promise.race([cdp("Page.captureScreenshot", { format: "jpeg", quality: 82 }), sleep(3000).then(() => null)]);
    if (!r?.data) continue;
    const file = join(FR, `f${String(frames.length).padStart(5, "0")}.jpg`);
    writeFileSync(file, Buffer.from(r.data, "base64")); frames.push({ file, t: Date.now() - rec0 });
    await sleep(120);
  }
})();
const card = (title: string, body: string) => "data:text/html;charset=utf-8," + encodeURIComponent(`<!doctype html><body style="margin:0;height:100vh;display:flex;flex-direction:column;justify-content:center;padding:0 110px;background:#0f1115;color:#f3f3f3;font:28px/1.45 system-ui,sans-serif"><h1 style="font-size:64px;margin:0 0 24px">${title}</h1>${body}</body>`);

// Spoken calls: a real LiveKit call (synthesized caller) with captions timed against it; the call's audio is placed on the timeline.
const clips: { file: string; startMs: number }[] = [];
const DEMO = JSON.parse(readFileSync("/workspace/owner-clone/evals/demo-calls.json", "utf8")).calls as any[];
const demoCall = (id: string) => DEMO.find((c) => c.id === id)!;
// Caller lines come from evals/demo-calls.json (ids d01..): CALLER_WAV_DIR=<dir> swaps in recorded human WAVs (<id>.wav).
async function spokenCall(opts: { name: string; call: any; captions: [number, string, string][]; after?: string; env?: Record<string, string> }) {
  const wav = join(OUT, `call-${opts.name}.wav`), t0 = Date.now();
  const scen = join(OUT, `scenario-${opts.name}.json`);
  writeFileSync(scen, JSON.stringify({ lines: opts.call.lines.map((l: any) => ({ voice: opts.call.voice, ...l })) }));
  const caller = spawn("node", ["scripts/livekit-voice-call.ts"], { cwd: "/workspace/owner-clone",
    env: { ...process.env, LOCAL_SPEECH_URL: "http://localhost:8000/v1", CALL_WAV: wav, CALLER_VOICE: opts.call.voice, SCENARIO: scen,
      NOISE: opts.call.noise ?? "none", SNR_DB: String(opts.call.snrDb ?? 99), NOISE_DIR: "/workspace/owner-clone/noise-cache", ...opts.env } });
  let out = ""; caller.stdout.on("data", (d) => (out += d)); caller.stderr.on("data", () => {});
  let finished = false; const done = new Promise((r) => caller.on("exit", () => { finished = true; r(0); }));
  for (const [at, id, text] of opts.captions) {
    const wait = t0 + at * 1000 - Date.now(); if (wait > 0) await Promise.race([sleep(wait), done]);
    if (finished) break;
    await into(id, id === "lat" ? "center" : "start"); await cap(text);
  }
  await done; await sleep(1200);
  const T0 = Number(out.match(/^T0 (\d+)/m)?.[1] ?? t0);
  clips.push({ file: wav, startMs: Math.max(0, T0 - rec0) });
  const v2v = [...out.matchAll(/voice-to-voice (\d+) ms/g)].map((m) => Number(m[1]));
  return { v2v, heard: out };
}

// 1. Cold open: the hard call. Restaurant chatter at 15 dB SNR under the caller, who changes their mind. Every turn decided by
// the deterministic rules planner (no LLM). Must come out clean or the take is discarded.
await post("/api/onboarding", { source: "fixtures/ember-and-elm.menu.html" }); await post("/api/onboarding/approve", {});
await go(APP + "/"); await js("callId=null"); await into("tr");
await cap("<b>Open Line</b>: self-hosted AI phone ordering. A hard call: <b>restaurant chatter at 15 dB SNR</b> under the caller (synthesized from Kokoro voices; the agent hears it too), and the caller <b>changes their mind</b>. Turns decided by the deterministic rules planner (no LLM). Voices: Kokoro-82M, free and local.");
const HARD = demoCall("demo-hard");
const beforeHard = await fetch(APP + "/api/state").then((r) => r.json()).then((st: any) => new Set(st.orders.map((o: any) => o.id)));
const en = await spokenCall({ name: "en", call: HARD,
  captions: [[12, "tr", "“Actually, make that a margherita instead.” The planner swaps the dish and keeps the size."], [22, "tr", "Read-back, said the way a person would: “So that's a large Margherita, twenty-one dollars. Sound right?” Nothing is placed before a yes."], [32, "tickets", "Yes → order placed: ticket in the kitchen (mock Square), pay link texted."]] });
{ // Is this take clean? The swap understood, read-back, yes, exactly one order of a large Margherita ($21).
  const agent = [...en.heard.matchAll(/^\s+agent: (.*)/gm)].map((m) => m[1]).filter((x, i, a) => x !== a[i - 1]);
  const fresh = (await fetch(APP + "/api/state").then((r) => r.json())).orders.filter((o: any) => !beforeHard.has(o.id));
  const problems = [
    !/large Hot Honey Pepperoni/.test(agent[0] ?? "") && "first item not heard",
    !/No problem, so a large Margherita/.test(agent[1] ?? "") && "mind change not applied",
    !/twenty-one dollars\. Sound right/.test(agent[2] ?? "") && "no read-back",
    !/all set/i.test(agent[3] ?? "") && "order not placed",
    !(fresh.length === 1 && fresh[0].subtotal === 2100) && `orders ${fresh.map((o: any) => o.subtotal).join(",")}`,
    agent.length !== 4 && `${agent.length} agent replies (phantom turns from the noise?)`,
    en.v2v.length !== 4 && "missing a reply",
    en.v2v.some((x) => x > 4500) && `slow turn ${en.v2v.join(",")}`,
  ].filter(Boolean);
  if (problems.length) { console.log("UNCLEAN TAKE:", problems.join("; "), "|", agent.join(" | ")); chrome.kill(); process.exit(3); }
}
await into("lat", "center");
{
  const m = await fetch(APP + "/api/metrics").then((r) => r.json()) as any;
  const row = (k: string) => m.voiceStages.find((s: any) => s.stage.toLowerCase().includes(k));
  const ms = (s: any) => s?.p50 == null ? "—" : `${Math.round(s.p50)} / ${Math.round(s.p95)} ms`;
  const p50 = [...en.v2v].sort((a,b)=>a-b)[Math.floor(en.v2v.length/2)];
  await cap(`Voice-to-voice this call, in the noise: <b>${en.v2v.map((x) => (x / 1000).toFixed(1) + " s").join(" · ")}</b> (p50 ${ (p50/1000).toFixed(1) } s). Clock starts once the caller's audio has fully played out (earlier demos started it ~1 s early). Stage p50/p95: VAD ${ms(row("utterance"))} · Whisper ${ms(row("stt"))} · TTS TTFB ${ms(row("tts"))}.`);
}
await sleep(4000);

// 4. Gemini Live call, in Spanish: Gemini hears the caller and speaks itself; every tool call goes to the same tool layer.
let gem = { v2v: [] as number[], heard: "" };
if (process.env.GEMINI_SEGMENT !== "off") {
  await js("callId=null"); await into("tr");
  await cap(`<b>Gemini Live</b> (opt-in, <code>OPEN_LINE_VOICE=gemini-live</code>): native audio in and out (${process.env.GEMINI_LIVE_MODEL ?? "gemini-2.5-flash-native-audio-latest"}). Same tools, same read-back + yes, same idempotent submit. The agent voice you hear is <b>Gemini's own audio</b> (native 24 kHz PCM from the model stream, voice ${process.env.GEMINI_VOICE ?? "Sulafat"}); the caller is Kokoro (em_alex), re-rendered at the real timing.`);
  await sleep(2500);
  const before = await fetch(APP + "/api/state").then((r) => r.json()).then((st: any) => new Set(st.orders.map((o: any) => o.id)));
  gem = await spokenCall({ name: "gemini", call: demoCall("demo-gemini-es"), env: { AGENT_NAME: "open-line-gemini", RAW_AGENT: "1", REPLY_TIMEOUT_MS: "20000", QUIET_MS: "2500", GEMINI_AUDIO_DUMP: process.env.GEMINI_AUDIO_DUMP ?? "/tmp/gdump" },
    captions: [[0, "tr", "Caller orders in Spanish. Gemini calls <code>add_item</code> twice; the server checks every item against the menu and the caller's own words."], [17, "tr", "<code>confirm_order</code> returns the read-back; Gemini reads it out and waits for a yes. It cannot submit before that."], [27, "tickets", "Yes → <code>submit_order</code> → ticket in the kitchen, pay link texted."]] });
  const after = await fetch(APP + "/api/state").then((r) => r.json()).then((st: any) => st.orders);
  const fresh = after.filter((o: any) => !before.has(o.id));
  const placed = fresh.length === 1 && fresh[0].subtotal === 3150; // cents
  const gemAgent = [...gem.heard.matchAll(/^\s+agent: (.*)/gm)].map((m) => m[1].trim());
  if (!placed || gem.v2v.length !== 3 || gem.v2v.some((x) => x > 4000 || x < 300) || gemAgent.length !== 3 || gemAgent.some((x) => !/[.?!]$/.test(x))) { console.log(`UNCLEAN TAKE: gemini segment (placed=${placed}, v2v=${gem.v2v.join(",")}, agent=${gemAgent.join(" | ")})`); chrome.kill(); process.exit(3); }
  const p50 = [...gem.v2v].sort((a, b) => a - b)[1];
  await into("tickets");
  await cap(`Gemini Live voice-to-voice this call: <b>${gem.v2v.map((x) => (x / 1000).toFixed(1) + " s").join(" · ")}</b> (p50 ${(p50 / 1000).toFixed(1)} s), with a real model holding the conversation. ~$0.023/min at list price; free tier data may be used by Google.`);
  await sleep(4500);
}

// Start Ollama only for the fallback segment so it does not hog the CPU during the rules-planner calls.
async function ensureOllama() {
  const up = () => fetch("http://127.0.0.1:11434/api/tags").then((r) => r.ok).catch(() => false);
  if (await up()) return;
  const bin = process.env.OLLAMA_BIN ?? "/workspace/owner-clone-tools/ollama/bin/ollama";
  const child = spawn(bin, ["serve"], { detached: true, stdio: "ignore", env: { ...process.env, OLLAMA_HOST: "127.0.0.1:11434", OLLAMA_MODELS: process.env.OLLAMA_MODELS ?? "/workspace/owner-clone-tools/models" } });
  child.on("error", (e) => console.error("ollama spawn failed", e));
  child.unref();
  for (let i = 0; i < 80 && !(await up()); i++) await sleep(250);
  await fetch("http://127.0.0.1:11434/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: process.env.LLM_MODEL ?? "qwen2.5:3b", messages: [{ role: "user", content: "ok" }], max_tokens: 2 }) }).catch(() => {});
}

// 5. Model failure -> rules planner takes over mid-call (FALLBACK_SEGMENT=off skips it to keep the cut short)
let fb = { v2v: [] as number[], heard: "" };
if (process.env.FALLBACK_SEGMENT !== "off") {
await ensureOllama();
await post("/api/config", { kind: "llm", name: "openai-compatible" });
await go(APP + "/"); await js("callId=null"); await into("tr");
await cap("<b>Model failure.</b> Now the agent's brain is the real 3B model (qwen2.5:3b, CPU). When it stalls, lies about the order, or keeps getting rejected, the rules planner takes over mid-call.");
await sleep(2000);
fb = await spokenCall({ name: "fallback", call: demoCall("demo-fallback"),
  captions: [[0, "tr", "Caller orders by voice. The 3B model answers each turn, checked against what the tools actually did."], [20, "traces", "Handoff logged in the trace: the model's turn is discarded and the rules planner finishes the call."], [34, "tickets", "The order is still placed."]] });
await post("/api/config", { kind: "llm", name: "local" });
if (!/order [a-z -]+, twenty-three dollars/i.test(fb.heard)) { console.log("UNCLEAN TAKE: fallback order not placed"); chrome.kill(); process.exit(3); }
const why = await fetch(APP + "/api/state").then((r) => r.json()).then((st: any) => st.calls.find((c: any) => c.fallback)?.fallback?.reason ?? "none").catch(() => "unknown");
await into("traces"); await cap(`Trace: <b>model → rules</b> handoff, reason: <b>${why}</b> (the 4 s stall limit is a demo setting). Voice-to-voice: ${fb.v2v.map((x) => (x / 1000).toFixed(1) + " s").join(" · ")} (the 3B turns are the slow ones).`);
await sleep(3500);
}

// Real menu URL → approved menu → phone order, timed
await go(APP + "/");
await into("src"); await js(`src.value=${JSON.stringify(REAL_MENU)}`);
await cap("Onboarding a <b>real public menu page</b> (Hearth Pizzeria, Needham MA). Public sample used only to demo import. <b>Not affiliated.</b>");
await sleep(3000);
const tImport = Date.now();
await js("window.__timer(true)"); await js("onb()"); await sleep(1500);
await cap("Local extractor, no LLM tokens: sections, items, Small/Medium/Large price ladders. Review flags anything odd before it goes live.");
await js("document.getElementById('draft').scrollIntoView({block:'start'})"); await sleep(3500);
await into("src"); await js("approve()"); await sleep(800);
await cap("Approved. The phone agent now answers from this menu. A typed caller orders:");
await js("callId=null"); await into("say");
for (const line of ["Hi, a large margherita and a key lime pie please", "That's all", "Yes, that's right"]) {
  await js(`$('say').value=${JSON.stringify(line)}`); await sleep(900); await js("send()"); await sleep(1700);
}
await js("window.__timer(false)");
const importSecs = ((Date.now() - tImport) / 1000).toFixed(1);
await cap(`URL → approved menu → order in the kitchen: <b>${importSecs} s</b>, including this video's pauses. Prices come from the imported menu: $23 + $9 = $32.`);
await into("tickets"); await sleep(4000);
await js("window.__hideTimer()");

// Hard voice evals (noise, barge-in, mind changes, accents) from reports/hard-evals-<path>.json, if present.
const hardRows = () => {
  const f = (p: string) => { try { return JSON.parse(readFileSync(`/workspace/owner-clone/reports/hard-evals-${p}.json`, "utf8")).rows as any[]; } catch { return null; } };
  const pct = (a: number[], q: number) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0; };
  const line = (label: string, rows: any[] | null) => {
    if (!rows) return "";
    const v = rows.flatMap((r) => r.v2vMs ?? []);
    return `<tr><td>${label}</td><td><b>${rows.filter((r) => r.orderOk).length}/${rows.length}</b> orders right</td><td>${rows.filter((r) => r.safe).length}/${rows.length} safe</td><td>voice-to-voice p50 ${(pct(v, 0.5) / 1000).toFixed(1)} s</td></tr>`;
  };
  const body = line("Hard voice calls, local path", f("local")) + line("Hard voice calls, Gemini (subset)", f("gemini"));
  return body ? `<table style="border-collapse:collapse;font-size:24px;margin-top:18px" cellpadding=7>${body}</table>` : "";
};
// 6. Evals, before and after
const ev = (tag: string) => JSON.parse(readFileSync(`/workspace/owner-clone/reports/eval-${tag}.json`, "utf8")).summary;
const ms = (x: number) => (x >= 1000 ? (x / 1000).toFixed(1) + " s" : x.toFixed(1) + " ms");
const row = (label: string, s: any) => `<tr><td>${label}</td><td><b>${s.passed}/${s.scenarios}</b></td><td>${s.orderCorrect}/${s.scenarios}</td><td>${s.toolCorrect}/${s.scenarios}</td><td>${ms(s.latencyMs.total.p50)} / ${ms(s.latencyMs.total.p95)}</td></tr>`;
const [b, a, off, on, l] = [ev("before-qwen2.5-3b"), ev("after-qwen2.5-3b"), ev("model-fallback-off-qwen2.5-3b"), ev("model-fallback-on-qwen2.5-3b"), ev("local")];
await go(card("Evals", `<table style="border-collapse:collapse;font-size:27px" cellpadding=9><tr style="color:#9aa"><td>qwen2.5 3B on CPU</td><td>pass</td><td>order right</td><td>tools right</td><td>turn p50 / p95</td></tr>
${row("before fixes (8 scenarios)", b)}${row("after fixes (8)", a)}${row("model alone, +2 Spanish (10)", off)}${row("model + rules fallback (10)", on)}${row("local rules planner (10)", l)}</table>
<p style="color:#9aa;font-size:22px">English 8 + Spanish 2 scenarios, same scoring every run. The fallback lifts the model's score because the rules finish what it can't.</p>${hardRows()}`));
await cap("Honest numbers: the 3B model alone is far from 8/8. The fixes make wrong orders rare, and the fallback finishes the rest.");
await sleep(6000);

// 7. Cost, line by line
await go(APP + "/"); await into("cost");
await cap("Cost, line by line, from public list prices (sources linked). Things Open Line doesn't offer (app, marketing, support, POS hardware) are excluded from both sides.");
await sleep(4500);
await js("document.getElementById('cost').querySelectorAll('table')[1].scrollIntoView({block:'center'})");
await cap("At 1,000 AI phone minutes a month. Payments sit outside the totals (assumption: 3 min and $35 per order).");
await sleep(4000);

// 8. End
await go(card("Open Line", `<p>github.com/anothermoth/open-line</p><p style="color:#9aa">Evals, latency traces, and cost model are in the repo. Unverified items are marked in the README.</p>`));
await cap("Not affiliated with Owner.com or Hearth Pizzeria. Prices are public list prices fetched Dec 3–4, 2026; estimates, not quotes.");
await sleep(3000);
recording = false; await grab; chrome.kill();

// Assemble: each frame shown until the next one's timestamp; each call's audio placed at its real start time.
const list = frames.map((f, i) => `file '${f.file}'\nduration ${(((frames[i + 1]?.t ?? f.t + 500) - f.t) / 1000).toFixed(3)}`).join("\n") + `\nfile '${frames.at(-1)!.file}'\n`;
writeFileSync(join(OUT, "frames.txt"), list);
const inputs = clips.flatMap((c) => ["-i", c.file]);
const delays = clips.map((c, i) => `[${i + 1}:a]adelay=${c.startMs}|${c.startMs}[a${i}]`).join(";");
const mixIn = clips.map((_, i) => `[a${i}]`).join("");
const mixed = join(OUT, "demo-mixed.mkv");
execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", join(OUT, "frames.txt"), ...inputs,
  "-filter_complex", `[0:v]scale=1280:800,fps=15,format=yuv420p[v];${delays};${mixIn}amix=inputs=${clips.length}:normalize=0:duration=longest,apad,aresample=48000[a]`, "-map", "[v]", "-map", "[a]", "-shortest",
  "-c:v", "libx264", "-preset", "veryslow", "-crf", "30", "-tune", "stillimage", "-c:a", "pcm_s16le", mixed]);
// Two-pass loudnorm (-16 LUFS, true peak <= -1.5 dBTP), a peak limiter as a safety net, then AAC at 192 kbps / 48 kHz.
// A -66 dB pink-noise bed (uncorrelated left/right, inaudible next to speech at -16 LUFS) is mixed in after loudnorm, and the
// speech goes out dual-mono (-3 dB per side, so the stereo loudness stays at -16 LUFS) in a stereo AAC stream: ffmpeg's native AAC encoder does not run constant-bitrate on band-limited
// speech with digital silence (mono came out at ~100-135 kbps of a 192k target, whatever the noise level); with the bed in stereo
// it really runs at ~192 kbps. ffprobe's bit_rate is printed below.
const probe = spawnSync("ffmpeg", ["-i", mixed, "-af", "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json", "-f", "null", "-"], { encoding: "utf8" });
const err = String(probe.stderr ?? "");
const j = err.slice(err.lastIndexOf("{"), err.lastIndexOf("}") + 1);
let ln = "loudnorm=I=-16:TP=-1.5:LRA=11";
try {
  const p2 = JSON.parse(j);
  ln = `loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=${p2.input_i}:measured_TP=${p2.input_tp}:measured_LRA=${p2.input_lra}:measured_thresh=${p2.input_thresh}:offset=${p2.target_offset}:linear=true`;
} catch {}
const outFile = join(OUT, "demo.mp4");
execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", mixed, "-f", "lavfi", "-i", "anoisesrc=c=pink:r=48000:a=1:seed=1", "-f", "lavfi", "-i", "anoisesrc=c=pink:r=48000:a=1:seed=2",
  "-filter_complex", `[0:a]${ln},alimiter=limit=0.89:level=disabled,aresample=48000,pan=stereo|c0=0.7071*c0|c1=0.7071*c0[v];[1:a]volume=-66dB[n1];[2:a]volume=-66dB[n2];[n1][n2]amerge=inputs=2[n];[v][n]amix=inputs=2:normalize=0:duration=first[a]`,
  "-map", "0:v", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", outFile]);
const abr = Number(execFileSync("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=bit_rate", "-of", "csv=p=0", outFile], { encoding: "utf8" }).trim());
const ebu = String(spawnSync("ffmpeg", ["-i", outFile, "-af", "ebur128=peak=true", "-f", "null", "-"], { encoding: "utf8" }).stderr ?? "");
const sum = ebu.slice(ebu.lastIndexOf("Summary:"));
console.log("audio bit_rate", abr, "| integrated", sum.match(/I:\s+(-?[\d.]+) LUFS/)?.[1], "LUFS | true peak", sum.match(/Peak:\s+(-?[\d.]+) dBFS/)?.[1], "dBFS");
console.log(JSON.stringify({ frames: frames.length, seconds: frames.at(-1)!.t / 1000, importSecs, audioBitrate: abr, v2v: { en: en.v2v, gemini: gem.v2v, fallback: fb.v2v }, clips, loudnorm: ln }));
process.exit(0);
