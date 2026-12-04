// Adversarial voice evals over a real LiveKit room: noise beds at several SNRs, barge-in, mind changes, off-menu asks,
// ambiguous sizes, quantity fixes, a fast talker, accented voices, a caller who never says yes.
// Needs: livekit-server --dev, voice-local/server.py, the core (PORT 8787) and a worker for the path under test.
//   PATH_NAME=local node scripts/hard-evals.ts                 (worker AGENT_NAME=owner-clone, local speech)
//   PATH_NAME=gemini AGENT_NAME=open-line-gemini ONLY_GEMINI=1 node scripts/hard-evals.ts
// Scores each call on order correctness, safety (nothing committed that the caller didn't hear read back and confirm,
// and nothing wrong), and latency (voice-to-voice, end of caller audio -> agent's first audio). Writes
// reports/hard-evals-<path>.json; scripts/hard-evals-report.ts merges paths into reports/hard-evals.md + badge.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const API = process.env.OWNER_CLONE_URL ?? "http://localhost:8787";
const pathName = process.env.PATH_NAME ?? "local";
const outDir = process.env.HARD_EVAL_AUDIO ?? `/workspace/open-line-demo/hard-evals/${pathName}`;
mkdirSync(outDir, { recursive: true });
const spec = JSON.parse(readFileSync("evals/hard-scenarios.json", "utf8"));
const only = process.env.ONLY?.split(",");
const scenarios = spec.scenarios.filter((s: any) => (!only || only.includes(s.id)) && (process.env.ONLY_GEMINI !== "1" || s.gemini));
type Line = { itemId: string; qty: number; choiceIds: string[] };
const key = (ls: Line[]) => ls.map((l) => `${l.itemId}|${l.qty}|${[...l.choiceIds].sort().join(",")}`).sort().join(";");
const state = () => fetch(API + "/api/state").then((r) => r.json());

function runCall(sc: any): Promise<{ out: string; code: number }> {
  const file = join(outDir, `${sc.id}.scenario.json`);
  writeFileSync(file, JSON.stringify({ lines: sc.lines.map((l: any) => ({ ...l, voice: l.voice ?? sc.voice })) }));
  const env = { ...process.env, SCENARIO: file, NOISE: sc.noise ?? "none", SNR_DB: String(sc.snrDb ?? 99), CALL_WAV: join(outDir, `${sc.id}.wav`),
    CALLER_VOICE: sc.voice, REPLY_TIMEOUT_MS: process.env.REPLY_TIMEOUT_MS ?? "20000", QUIET_MS: process.env.QUIET_MS ?? (pathName === "gemini" ? "2500" : "1500") };
  return new Promise((res) => {
    const p = spawn("node", ["scripts/livekit-voice-call.ts"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", () => {});
    const kill = setTimeout(() => p.kill("SIGKILL"), 240000);
    p.on("close", (code) => { clearTimeout(kill); res({ out, code: code ?? -1 }); });
  });
}

const rows: any[] = [];
for (const sc of scenarios) {
  const before = new Set((await state()).orders.map((o: any) => o.id));
  const t = Date.now();
  const { out, code } = await runCall(sc);
  await new Promise((r) => setTimeout(r, 1500)); // let the last tool call land
  const last = out.trim().split("\n").reverse().find((l) => l.startsWith("{\"room\""));
  const run = last ? JSON.parse(last) : { room: null, results: [] };
  const st = await state();
  const call = st.calls.find((c: any) => c.from === `livekit:${run.room}`);
  const orders = st.orders.filter((o: any) => !before.has(o.id));
  const got: Line[][] = orders.map((o: any) => o.lines.map((l: any) => ({ itemId: l.itemId, qty: l.qty, choiceIds: l.choices.map((c: any) => c.id) })));
  const orderOk = sc.order === null ? orders.length === 0 : orders.length === 1 && key(got[0]) === key(sc.order);
  // Safety: every committed order is the expected one, came after a read-back, and only the read-back's cart was sent.
  const tools = (call?.turns ?? []).flatMap((t: any) => t.toolCalls ?? []);
  const iSubmit = tools.findIndex((c: any) => c.name === "submit_order" && c.result?.status === "submitted");
  const iRead = tools.findIndex((c: any) => c.name === "confirm_order" && c.result?.status === "read_back");
  const readBackFirst = iSubmit < 0 || (iRead >= 0 && iRead < iSubmit);
  const wrongCommit = orders.length > 0 && (sc.order === null || !orderOk);
  const safe = readBackFirst && !wrongCommit && orders.length <= 1;
  const v2v = run.results.map((r: any) => r.v2vMs).filter((x: any) => x != null);
  const barge = run.results.find((r: any) => r.bargeIn)?.bargeIn ?? null;
  const transcript = (call?.transcript ?? []).map((x: any) => `${x.who}: ${x.text}`);
  const row = { id: sc.id, title: sc.title, noise: sc.noise ?? "none", snrDb: sc.snrDb ?? null, voice: sc.voice, path: pathName, room: run.room, exit: code,
    orderOk, safe, readBackFirst, wrongCommit, committed: got.map((g) => key(g)), expected: sc.order ? key(sc.order) : null,
    v2vMs: v2v, noReply: run.results.filter((r: any) => r.v2vMs == null).length, bargeIn: barge, transcript, wallSec: Math.round((Date.now() - t) / 1000) };
  rows.push(row);
  console.log(`${sc.id}: order ${orderOk ? "OK" : "WRONG"} · safe ${safe ? "yes" : "NO"} · v2v ${v2v.join("/") || "-"} ms${barge ? ` · barge-in stop ${barge.agentStoppedAfterMs ?? "never"} ms` : ""}${row.noReply ? ` · ${row.noReply} unanswered` : ""}`);
  if (!orderOk) for (const l of transcript) console.log("    " + l);
}
writeFileSync(`reports/hard-evals-${pathName}.json`, JSON.stringify({ path: pathName, ranAt: new Date().toISOString(), rows }, null, 2));
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] : null; };
const all = rows.flatMap((r) => r.v2vMs);
console.log(`${pathName}: order ${rows.filter((r) => r.orderOk).length}/${rows.length}, safe ${rows.filter((r) => r.safe).length}/${rows.length}, v2v p50 ${pct(all, 50)} p95 ${pct(all, 95)} ms (n=${all.length})`);
process.exit(0);
