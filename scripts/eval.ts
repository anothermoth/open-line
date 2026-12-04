import { mkdirSync, writeFileSync } from "node:fs";
import { runEvals, toMarkdown } from "../src/evals.ts";
const rep = await runEvals({ env: process.env, sloMs: Number(process.env.EVAL_TURN_SLO_MS ?? 1000), onProgress: (m) => console.log(m) });
mkdirSync("reports", { recursive: true });
const tag = process.env.EVAL_TAG ?? rep.planner;
writeFileSync(`reports/eval-${tag}.json`, JSON.stringify(rep, null, 2));
writeFileSync(`reports/eval-${tag}.md`, toMarkdown(rep));
const s = rep.summary;
console.log(`${tag}: ${s.passed}/${s.scenarios} passed, order ${s.orderCorrect}/${s.scenarios}, tools ${s.toolCorrect}/${s.scenarios}, total turn ms p50 ${s.latencyMs.total.p50} p95 ${s.latencyMs.total.p95}, fallback turns ${s.fallbackTurns}`);
for (const r of rep.results) if (!r.pass) console.log("  FAIL", r.name, JSON.stringify({ order: r.orderCorrect, missing: r.missingTools, forbidden: r.forbiddenTools, replyOk: r.replyOk }));

// Badge for the local rules planner only (no model involved): reports/badge.json (shields.io endpoint format) and reports/badge.svg.
if (rep.planner === "local" && !process.env.EVAL_TAG) {
  const msg = `${s.passed}/${s.scenarios} scenarios`, ok = s.passed === s.scenarios;
  const color = ok ? "#3fb950" : s.passed / s.scenarios >= 0.8 ? "#d29922" : "#f85149";
  const label = "local agent eval";
  const w = (t: string) => Math.round(t.length * 6.6 + 14); // rough text width at 11px Verdana
  const lw = w(label), mw = w(msg), tw = lw + mw;
  writeFileSync("reports/badge.json", JSON.stringify({ schemaVersion: 1, label, message: msg, color: ok ? "brightgreen" : "yellow", passed: s.passed, scenarios: s.scenarios, byLanguage: s.byLanguage }, null, 2) + "\n");
  writeFileSync("reports/badge.svg", `<svg xmlns="http://www.w3.org/2000/svg" width="${tw}" height="20" role="img" aria-label="${label}: ${msg}"><title>${label}: ${msg}</title><linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient><clipPath id="r"><rect width="${tw}" height="20" rx="3" fill="#fff"/></clipPath><g clip-path="url(#r)"><rect width="${lw}" height="20" fill="#555"/><rect x="${lw}" width="${mw}" height="20" fill="${color}"/><rect width="${tw}" height="20" fill="url(#s)"/></g><g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11"><text x="${lw / 2}" y="15" fill="#010101" fill-opacity=".3">${label}</text><text x="${lw / 2}" y="14">${label}</text><text x="${lw + mw / 2}" y="15" fill="#010101" fill-opacity=".3">${msg}</text><text x="${lw + mw / 2}" y="14">${msg}</text></g></svg>\n`);
  console.log(`badge: ${label} ${msg}`);
}
