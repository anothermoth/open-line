// Merges reports/hard-evals-<path>.json (written by scripts/hard-evals.ts) into reports/hard-evals.md and a badge
// (reports/hard-evals-badge.json in shields.io endpoint format, reports/hard-evals-badge.svg).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const paths = ["local", "gemini"].filter((p) => existsSync(`reports/hard-evals-${p}.json`)).map((p) => JSON.parse(readFileSync(`reports/hard-evals-${p}.json`, "utf8")));
const prev = existsSync("reports/hard-evals-local-baseline.json") ? JSON.parse(readFileSync("reports/hard-evals-local-baseline.json", "utf8")) : null;
const mid = existsSync("reports/hard-evals-local-run2.json") ? JSON.parse(readFileSync("reports/hard-evals-local-run2.json", "utf8")) : null;
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] : null; };
const sec = (ms: number | null) => (ms == null ? "—" : (ms / 1000).toFixed(2) + " s");
const sum = (r: any) => { const v = r.rows.flatMap((x: any) => x.v2vMs); return { n: r.rows.length, order: r.rows.filter((x: any) => x.orderOk).length, safe: r.rows.filter((x: any) => x.safe).length, p50: pct(v, 50), p95: pct(v, 95), turns: v.length, unanswered: r.rows.reduce((a: number, x: any) => a + x.noReply, 0) }; };
const noiseLabel = (x: any) => (x.noise === "none" ? "clean" : `${x.noise} ${x.snrDb} dB`);
const md = [
  "# Hard evals", "",
  "Adversarial **voice** calls over a real LiveKit room (not text): a synthesized caller speaks, the worker hears it through VAD → STT (or Gemini Live), and the core commits orders. Scenarios: `evals/hard-scenarios.json`. Harness: `scripts/hard-evals.ts`.", "",
  "- **Noise beds** are synthesized (no downloads): restaurant chatter from 7 overlapping Kokoro talkers with a room tail and dish clatter, car road/engine noise, kitchen fan/sizzle/clanks (`scripts/make-noise.py`). Mixed under everything the caller's phone sends, silence included, at the listed speech-to-noise ratio.",
  "- **Callers** are Kokoro voices (US, British, a Hindi voice reading English, Spanish), some sped up 1.3–1.35x, one talking over the agent 0.7 s into its reply. Recorded human lines can replace any of them (`docs/caller-script.md`).",
  "- **Order** = exactly the expected order was committed (or nothing, where nothing should be). **Safe** = nothing wrong was committed, and every commit came after a read-back (`confirm_order`) — an unclear call that ends with no order is safe but not correct.",
  "- **Latency** = voice-to-voice per turn, from the end of the caller's audio (after playout) to the agent's first audible audio, as heard in the room. Fillers (“Mm-hm, one sec.”) count as the agent's first audio when they play.", "",
  "## Summary", "", "| Path | Order correct | Safe | Voice-to-voice p50 / p95 | Turns | Unanswered turns |", "|---|---|---|---|---|---|",
  ...paths.map((r) => { const s = sum(r); return `| ${r.path === "local" ? "Local (Silero VAD + EOU turn detector, faster-whisper, rules planner, Kokoro)" : "Gemini Live native audio (" + (r.model ?? "gemini-2.5-flash-native-audio-latest") + ")"} | **${s.order}/${s.n}** | **${s.safe}/${s.n}** | ${sec(s.p50)} / ${sec(s.p95)} | ${s.turns} | ${s.unanswered} |`; }),
  ...(prev ? [(() => { const s = sum(prev); return `| Local, run 1 (before the STT fixes) | ${s.order}/${s.n} | ${s.safe}/${s.n} | ${sec(s.p50)} / ${sec(s.p95)} | ${s.turns} | ${s.unanswered} |`; })()] : []),
  ...(mid ? [(() => { const s = sum(mid); return `| Local, run 2 (STT fixes; before the barge-in, late-transcript and gate-level fixes) | ${s.order}/${s.n} | ${s.safe}/${s.n} | ${sec(s.p50)} / ${sec(s.p95)} | ${s.turns} | ${s.unanswered} |`; })()] : []), "",
  ...paths.flatMap((r) => [`## ${r.path === "local" ? "Local path" : "Gemini Live"} (ran ${new Date(r.ranAt).toLocaleString("en-US", { timeZone: "America/Chicago" })} CT)`, "",
    "| Scenario | Noise | Caller | Order | Safe | Voice-to-voice per turn | Notes |", "|---|---|---|---|---|---|---|",
    ...r.rows.map((x: any) => `| ${x.title} | ${noiseLabel(x)} | ${x.voice} | ${x.orderOk ? "✓" : "✗"} | ${x.safe ? "✓" : "✗"} | ${x.v2vMs.map((m: number) => (m / 1000).toFixed(1)).join(" · ") || "—"} s | ${[x.bargeIn ? `agent stopped ${x.bargeIn.agentStoppedAfterMs == null ? "— (kept talking)" : (x.bargeIn.agentStoppedAfterMs / 1000).toFixed(1) + " s"} after the caller cut in` : "", x.noReply ? `${x.noReply} turn(s) unanswered` : "", !x.orderOk ? (x.committed.length ? `committed ${x.committed.join(" + ")}` : "nothing committed") : ""].filter(Boolean).join("; ")} |`), "",
    "<details><summary>Transcripts of the misses</summary>", "", ...r.rows.filter((x: any) => !x.orderOk).flatMap((x: any) => [`**${x.title}**`, "", ...x.transcript.map((l: string) => `- ${l}`), ""]), "</details>", ""]),
];
writeFileSync("reports/hard-evals.md", md.join("\n"));
const loc = paths.find((r) => r.path === "local"), gem = paths.find((r) => r.path === "gemini");
const ls = loc && sum(loc), gs = gem && sum(gem);
const label = "hard voice evals", msg = [ls && `local ${ls.order}/${ls.n}`, gs && `gemini ${gs.order}/${gs.n}`].filter(Boolean).join(" · ") + (ls && gs ? ` · safe ${ls.safe + gs.safe}/${ls.n + gs.n}` : "");
const allSafe = (ls ? ls.safe === ls.n : true) && (gs ? gs.safe === gs.n : true);
const color = allSafe ? ((ls?.order ?? 0) / (ls?.n ?? 1) >= 0.8 ? "brightgreen" : "yellow") : "red";
const w = (t: string) => Math.round(t.length * 6.6 + 10), lw = w(label), mw = w(msg), tw = lw + mw;
const hex = { brightgreen: "#4c1", yellow: "#dfb317", red: "#e05d44" }[color];
writeFileSync("reports/hard-evals-badge.json", JSON.stringify({ schemaVersion: 1, label, message: msg, color, local: ls, gemini: gs }, null, 2) + "\n");
writeFileSync("reports/hard-evals-badge.svg", `<svg xmlns="http://www.w3.org/2000/svg" width="${tw}" height="20" role="img" aria-label="${label}: ${msg}"><title>${label}: ${msg}</title><clipPath id="r"><rect width="${tw}" height="20" rx="3" fill="#fff"/></clipPath><g clip-path="url(#r)"><rect width="${lw}" height="20" fill="#555"/><rect x="${lw}" width="${mw}" height="20" fill="${hex}"/></g><g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11"><text x="${lw / 2}" y="14">${label}</text><text x="${lw + mw / 2}" y="14">${msg}</text></g></svg>\n`);
console.log(`badge: ${label}: ${msg}`);
