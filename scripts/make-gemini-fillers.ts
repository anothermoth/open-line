// One Gemini Live session: has the agent's voice say the short fillers once, saved as 24 kHz PCM for the worker to play
// while a tool call is running (GEMINI_FILLER_DIR). Not committed: run this once per voice.
//   GEMINI_API_KEY=... node scripts/make-gemini-fillers.ts <outDir> [voice] [model]
import { GoogleGenAI, Modality } from "@google/genai";
import { mkdirSync, writeFileSync } from "node:fs";
import { DEFAULT_LIVE_MODEL } from "../src/voice/gemini-live.ts";
import { FILLERS } from "../src/voice/fillers.ts";

const [outDir, voice = "Sulafat", model = DEFAULT_LIVE_MODEL] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY!, httpOptions: { apiVersion: "v1beta" } });
let bufs: Buffer[] = [], done = false;
const s = await ai.live.connect({
  model,
  config: { responseModalities: [Modality.AUDIO], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
    systemInstruction: "You are a friendly person answering the phone at a pizzeria. When asked to say a phrase, say exactly that phrase, casually, and nothing else." },
  callbacks: { onmessage: (m: any) => { for (const p of m.serverContent?.modelTurn?.parts ?? []) if (p.inlineData?.data) bufs.push(Buffer.from(p.inlineData.data, "base64")); if (m.serverContent?.turnComplete) done = true; } },
});
for (const [lang, text] of Object.entries(FILLERS)) {
  bufs = []; done = false;
  s.sendClientContent({ turns: [{ role: "user", parts: [{ text: `Say: "${text}"` }] }], turnComplete: true });
  for (let i = 0; i < 200 && !done; i++) await new Promise((r) => setTimeout(r, 100));
  let pcm = Buffer.concat(bufs);
  // trim leading/trailing silence
  const a = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length >> 1);
  let st = 0, en = a.length; while (st < en && Math.abs(a[st]) < 300) st++; while (en > st && Math.abs(a[en - 1]) < 300) en--;
  pcm = Buffer.from(a.slice(Math.max(0, st - 480), Math.min(a.length, en + 2400)).buffer);
  writeFileSync(`${outDir}/${voice}-${lang}.pcm`, pcm);
  console.log(`${voice}-${lang}.pcm: "${text}" ${(pcm.length / 48000).toFixed(2)} s`);
}
s.close(); process.exit(0);
