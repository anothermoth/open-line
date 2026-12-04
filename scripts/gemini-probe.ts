// One Gemini Live session per run, no LiveKit: Kokoro caller lines (16 kHz) go in at real-time pace, the model's
// function calls run on the real tool layer (in-process app), and we time end-of-caller-audio -> first model audio.
// For picking a Live model / voice cheaply (one session each). Writes the model's audio as WAV per run.
//   GEMINI_API_KEY=... node scripts/gemini-probe.ts <model> <voice> <outDir> "line 1" "line 2" ...
import { GoogleGenAI } from "@google/genai";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createApp, FIXTURE } from "../src/app.ts";
import { liveConfig } from "../src/voice/gemini-live.ts";
import { systemPrompt } from "../src/local-agent.ts";
import { toolSpecs } from "../src/tools.ts";
import { GEMINI_RULES } from "../src/voice/rules.ts";

const [model, voiceName, outDir, ...lines] = process.argv.slice(2);
const caller = process.env.CALLER_VOICE ?? "am_michael";
const speech = process.env.LOCAL_SPEECH_URL ?? "http://localhost:8000/v1";
mkdirSync(outDir, { recursive: true });
const app = createApp({ dataDir: mkdtempSync(join(tmpdir(), "gp-")), env: {} });
const menu = JSON.parse(readFileSync(FIXTURE, "utf8")); app.useMenu(menu);
const { callId } = await app.handler.startCall("+15550100123");
async function synth16(text: string) {
  const r = await fetch(`${speech}/audio/speech`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ voice: caller, input: text, response_format: "pcm", stream: false }) });
  const rate = Number(r.headers.get("x-sample-rate")); const b = Buffer.from(await r.arrayBuffer());
  const o = execFileSync("ffmpeg", ["-loglevel", "error", "-f", "s16le", "-ar", String(rate), "-ac", "1", "-i", "-", "-af", "aresample=16000", "-f", "s16le", "-ar", "16000", "-ac", "1", "-"], { input: b, maxBuffer: 1 << 26 });
  return o;
}
const pcms = await Promise.all(lines.map(synth16));
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY!, httpOptions: { apiVersion: "v1beta" } });
let posted = 0;
let firstAudio = 0, turnDone = false, outBufs: Buffer[] = [], inT = "", outT = "", toolLog: string[] = [];
const transcript: string[] = [];
const session = await ai.live.connect({
  model, config: liveConfig({ model, voice: voiceName, instructions: systemPrompt(menu) + GEMINI_RULES, tools: toolSpecs(menu) }) as any,
  callbacks: {
    onmessage: (m: any) => {
      const sc = m.serverContent;
      if (sc?.inputTranscription?.text) inT += sc.inputTranscription.text;
      if (sc?.outputTranscription?.text) outT += sc.outputTranscription.text;
      for (const p of sc?.modelTurn?.parts ?? []) if (p.inlineData?.data) { if (!firstAudio) firstAudio = Date.now(); outBufs.push(Buffer.from(p.inlineData.data, "base64")); }
      if (sc?.turnComplete) turnDone = true;
      if (m.toolCall?.functionCalls?.length) void (async () => {
        // as the worker does: post what the caller said before the tools run (the grounding check reads it)
        const said = inT.slice(posted).trim(); posted = inT.length;
        if (said) app.calls.get(callId)!.transcript.push({ who: "guest", text: said });
        const functionResponses = [];
        for (const fc of m.toolCall.functionCalls) {
          const r: any = await app.runTool(callId, fc.name, fc.args ?? {});
          toolLog.push(`${fc.name}(${JSON.stringify(fc.args ?? {})}) -> ${r?.status}`);
          functionResponses.push({ id: fc.id, name: fc.name, response: { output: r } });
        }
        session.sendToolResponse({ functionResponses });
      })();
    },
    onerror: (e: any) => console.log("error", e?.message ?? e), onclose: (e: any) => console.log("closed", e?.code ?? "", String(e?.reason ?? "").slice(0, 200)),
  },
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sendChunk = (b: Buffer) => session.sendRealtimeInput({ audio: { data: b.toString("base64"), mimeType: "audio/pcm;rate=16000" } });
const silence = Buffer.alloc(640);
async function stream(b: Buffer) { const t = Date.now(); for (let i = 0; i < b.length; i += 640) { sendChunk(b.subarray(i, i + 640)); const due = t + (i / 640 + 1) * 20; const w = due - Date.now(); if (w > 0) await sleep(w); } }
const results: any[] = [];
await stream(Buffer.alloc(16000)); // half a second of room tone first
for (const [i, b] of pcms.entries()) {
  firstAudio = 0; turnDone = false; outBufs = []; toolLog = [];
  await stream(b);
  const end = Date.now();
  // keep streaming silence (a phone line never stops) until the model finishes its turn, or 15 s
  while (!(turnDone && firstAudio) && Date.now() - end < 15000) await stream(silence.subarray(0, 640 * 5));
  await stream(Buffer.alloc(32000 * 0.8)); // a beat before the caller answers
  const v2v = firstAudio ? firstAudio - end : null;
  const pcm = Buffer.concat(outBufs);
  writeFileSync(join(outDir, `turn-${i}.pcm`), pcm);
  results.push({ line: lines[i], heard: inT.trim(), said: outT.trim(), v2vMs: v2v, tools: toolLog, audioSec: +(pcm.length / 48000).toFixed(2) });
  console.log(`caller: ${lines[i]}\n  heard: ${inT.trim()}\n  agent (${v2v ?? "no reply"} ms): ${outT.trim()}\n  tools: ${toolLog.join("; ")}`);
  { const said = inT.slice(posted).trim(); if (said) app.calls.get(callId)!.transcript.push({ who: "guest", text: said }); }
  inT = ""; outT = ""; posted = 0;
}
session.close();
const orders = app.state().orders.map((o) => ({ subtotal: o.subtotal, lines: o.lines.map((l) => `${l.qty}x${l.itemId}[${l.choices.map((c) => c.id)}]`) }));
console.log("ORDERS", JSON.stringify(orders));
writeFileSync(join(outDir, "result.json"), JSON.stringify({ model, voice: voiceName, results, orders }, null, 2));
process.exit(0);
