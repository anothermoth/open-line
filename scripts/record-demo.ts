// Records the captioned demo video: headless Chrome (DevTools protocol) screenshots of the live dashboard,
// a real spoken LiveKit call's audio, and ffmpeg. No narration. Needs the core server, livekit-server, the worker
// (OPEN_LINE_BRAIN=core LOCAL_SPEECH_URL=...), and voice-local/server.py running.
//   OUT_DIR=/workspace/open-line-demo node scripts/record-demo.ts
import { spawn, execFileSync } from "node:child_process";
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

// 1. Title
await go(card("Open Line", `<p>Self-hosted AI phone ordering for restaurants: menu import, a voice agent on LiveKit, POS tickets, pay-by-text.</p><p style="color:#9aa">Open source · runs offline on one box · github.com/anothermoth/open-line</p>`));
await cap("Demo restaurant <b>Ember &amp; Elm Kitchen</b> is fictional. No narration; everything shown is a live run on one CPU box.");
await sleep(7000);

// 2. Real menu URL → approved menu → phone order, timed
await go(APP + "/");
await into("src"); await js(`src.value=${JSON.stringify(REAL_MENU)}`);
await cap("Onboarding a <b>real public menu page</b> (Hearth Pizzeria, Needham MA). Public sample used only to demo import. <b>Not affiliated.</b>");
await sleep(4500);
const tImport = Date.now();
await js("window.__timer(true)"); await js("onb()"); await sleep(1500);
await cap("Local extractor, no LLM tokens: sections, items, Small/Medium/Large price ladders. Review flags anything odd before it goes live.");
await js("document.getElementById('draft').scrollIntoView({block:'start'})"); await sleep(5000);
await into("src"); await js("approve()"); await sleep(800);
await cap("Approved. The phone agent now answers from this menu. A typed caller orders:");
await js("callId=null"); await into("say");
for (const line of ["Hi, a large margherita and a key lime pie please", "That's all", "Yes, that's right"]) {
  await js(`$('say').value=${JSON.stringify(line)}`); await sleep(900); await js("send()"); await sleep(1700);
}
await js("window.__timer(false)");
const importSecs = ((Date.now() - tImport) / 1000).toFixed(1);
await cap(`URL → approved menu → order in the kitchen: <b>${importSecs} s</b>, including this video's pauses. Prices come from the imported menu: $23 + $9 = $32.`);
await into("tickets"); await sleep(6500);
await js("window.__hideTimer()");

// 3. Spoken call on the fictional demo restaurant, with LiveKit metrics updating live
await post("/api/onboarding", { source: "fixtures/ember-and-elm.menu.html" }); await post("/api/onboarding/approve", {});
await go(APP + "/");
await js("callId=null"); await into("tr");
await cap("Back to fictional <b>Ember &amp; Elm Kitchen</b>. Next: a real <b>spoken</b> call over LiveKit. Caller voice is synthesized (Piper). Agent: Silero VAD → faster-whisper → Open Line core → Piper TTS. All local, $0.");
await sleep(5000);
const caller = spawn("node", ["scripts/livekit-voice-call.ts", "Hi, can I get a large margherita with pepperoni and a tiramisu?", "That's everything.", "Yes, that's right."], {
  cwd: "/workspace/owner-clone", env: { ...process.env, LOCAL_SPEECH_URL: "http://localhost:8000/v1", CALL_WAV: join(OUT, "call-demo.wav") } });
let out = ""; caller.stdout.on("data", (d) => (out += d)); caller.stderr.on("data", () => {});
const done = new Promise((r) => caller.on("exit", r));
const steps: [number, string, string][] = [
  [9000, "tr", "Listen: the caller speaks, VAD detects the end of speech, whisper transcribes, the core decides, Piper answers."],
  [16000, "lat", "Latency panel, updating live from LiveKit's own metrics: end of utterance, STT, TTS first byte."],
  [14000, "tr", "Nothing is charged until the agent reads the order back and the caller says yes. The core commits, not the model."],
  [14000, "tickets", "Ticket in the kitchen (mock Square), pay link texted. Same flow on a real Square/Twilio/Stripe account is a config change."],
];
for (const [ms, id, text] of steps) { await into(id, id === "lat" ? "center" : "start"); await cap(text); await Promise.race([sleep(ms), done]); }
await done; await sleep(1500);
const T0 = Number(out.match(/^T0 (\d+)/m)?.[1] ?? rec0);
const v2v = [...out.matchAll(/voice-to-voice (\d+) ms/g)].map((m) => Number(m[1]));
await into("lat", "center");
await cap(`Voice-to-voice per turn (end of caller audio → first agent audio): <b>${v2v.map((x) => (x / 1000).toFixed(1) + " s").join(" · ")}</b>, on CPU. About 1 s of that is the VAD waiting for silence.`);
await sleep(8000);

// 4. Evals, before and after
const ev = (tag: string) => JSON.parse(readFileSync(`/workspace/owner-clone/reports/eval-${tag}.json`, "utf8")).summary;
const ms = (x: number) => (x >= 1000 ? (x / 1000).toFixed(1) + " s" : x.toFixed(1) + " ms");
const row = (label: string, s: any) => `<tr><td>${label}</td><td><b>${s.passed}/${s.scenarios}</b></td><td>${s.orderCorrect}/${s.scenarios}</td><td>${s.toolCorrect}/${s.scenarios}</td><td>${ms(s.latencyMs.total.p50)} / ${ms(s.latencyMs.total.p95)}</td></tr>`;
const [b, c1, a, l] = [ev("before-qwen2.5-3b"), ev("after-confirm-only-qwen2.5-3b"), ev("after-qwen2.5-3b"), ev("local")];
await go(card("Evals: 8 scripted callers", `<table style="border-collapse:collapse;font-size:30px" cellpadding=12><tr style="color:#9aa"><td>run (qwen2.5 3B, CPU)</td><td>pass</td><td>order right</td><td>tools right</td><td>turn p50 / p95</td></tr>
${row("before", b)}${row("+ read-back step only", c1)}${row("+ grounded cart, commit guard", a)}${row("local rules planner", l)}</table>
<p style="color:#9aa;font-size:24px">Same scoring every run. Happy path, missing size, sold-out, correction, press-0, duplicate submit, off-menu, prompt injection.</p>`));
await cap("Not 8/8 on a 3B model, and we say so. The fixes made wrong orders rare (order right 7/8); the misses left are the model asking instead of calling a tool, and one strict reply check.");
await sleep(12000);

// 5. Cost, line by line
await go(APP + "/"); await into("cost");
await cap("Cost, line by line, from public list prices (sources linked). Things Open Line doesn't offer (app, marketing, support, POS hardware) are excluded from both sides.");
await sleep(10000);
await js("document.getElementById('cost').querySelectorAll('table')[1].scrollIntoView({block:'center'})");
await cap("At 1,000 AI phone minutes a month. Payments are shown outside the totals because they depend on order volume (our assumption: 3 min and $35 per order).");
await sleep(9000);

// 6. End
await go(card("Open Line", `<p>github.com/anothermoth/open-line</p><p style="color:#9aa">Evals, latency traces, and cost model are in the repo. Unverified items are marked in the README.</p>`));
await cap("Not affiliated with Owner.com or Hearth Pizzeria. Prices are public list prices fetched Dec 3–4, 2026; estimates, not quotes.");
await sleep(5000);
recording = false; await grab; chrome.kill();

// Assemble: each frame shown until the next one's timestamp; call audio placed at its real start time.
const list = frames.map((f, i) => `file '${f.file}'\nduration ${(((frames[i + 1]?.t ?? f.t + 500) - f.t) / 1000).toFixed(3)}`).join("\n") + `\nfile '${frames.at(-1)!.file}'\n`;
writeFileSync(join(OUT, "frames.txt"), list);
const delay = Math.max(0, T0 - rec0);
execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", join(OUT, "frames.txt"), "-i", join(OUT, "call-demo.wav"),
  "-filter_complex", `[0:v]scale=1280:800,fps=15,format=yuv420p[v];[1:a]adelay=${delay}|${delay},apad[a]`, "-map", "[v]", "-map", "[a]", "-shortest",
  "-c:v", "libx264", "-preset", "veryslow", "-crf", "30", "-tune", "stillimage", "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", join(OUT, "demo.mp4")]);
console.log(JSON.stringify({ frames: frames.length, seconds: frames.at(-1)!.t / 1000, importSecs, v2v, audioDelayMs: delay }));
process.exit(0);
