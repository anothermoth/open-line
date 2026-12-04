// Unit-economics model shared by the dashboard (/api/costs) and the README table.
import costs from "./costs.json" with { type: "json" };

// local: self-hosted speech (faster-whisper + Kokoro/Piper + the rules planner), $0/min.
// gemini: the same app with Gemini Live doing hearing, thinking and speaking.
export type Line = { item: string; local: number | string; gemini: number | string; note?: string };

export function compare(minutes: number, c = costs) {
  const r = c.rates, a = c.assumptions;
  const orders = Math.round(minutes / a.minutesPerPhoneOrder), gmv = orders * a.avgTicketUsd;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const g = r.geminiLive, geminiPerMin = g.audioInPerMin + g.audioOutPerMin;
  const host = r.vpsMonthlyUsdBudget;
  const lines: Line[] = [
    { item: "Local speech (STT, TTS, planner)", local: 0, gemini: "—", note: "faster-whisper + Kokoro or Piper + the rules planner, on your CPU, as in the demo" },
    { item: "Gemini Live audio (in + out)", local: "—", gemini: r2(minutes * geminiPerMin), note: `${g.model}: $${g.audioInPerMin}/min in + $${g.audioOutPerMin}/min out, both billed for every minute (upper bound)` },
    { item: "Hosting (app + API)", local: host, gemini: host, note: r.vpsNote },
  ];
  const sum = (k: "local" | "gemini") => r2(lines.reduce((s, x) => s + (typeof x[k] === "number" ? (x[k] as number) : 0), 0));
  const payments = {
    orders, gmv,
    stripe: r2(gmv * r.stripePct / 100 + orders * r.stripeFixed),
    note: `${orders} phone orders at ${a.minutesPerPhoneOrder} min and $${a.avgTicketUsd} each (our assumption). Stripe ${r.stripePct}% + $${r.stripeFixed.toFixed(2)}.`,
  };
  return {
    minutes,
    perMinute: { local: 0, gemini: geminiPerMin },
    lines,
    totals: { local: sum("local"), gemini: sum("gemini") },
    payments,
  };
}

export function costsPayload() { return { ...costs, at150: compare(150), at1000: compare(1000) }; }
