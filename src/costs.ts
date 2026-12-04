// Unit-economics model shared by the dashboard (/api/costs) and the README table.
import costs from "./costs.json" with { type: "json" };

// local: self-hosted speech (faster-whisper + Kokoro/Piper + the rules planner), $0/min, plus inbound telephony.
// gemini: the same app with Gemini Live doing hearing, thinking and speaking, plus the same telephony.
export type Line = { item: string; local: number | string; gemini: number | string; note?: string };

export function compare(minutes: number, c = costs) {
  const r = c.rates, a = c.assumptions;
  const orders = Math.round(minutes / a.minutesPerPhoneOrder), gmv = orders * a.avgTicketUsd;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const g = r.geminiLive, geminiAudioPerMin = g.audioInPerMin + g.audioOutPerMin;
  const tel = r.telephony, telPerMin = tel.inboundPerMin;
  const host = r.vpsMonthlyUsdBudget;
  const telephony = r2(tel.localNumberMonthly + minutes * telPerMin);
  const lines: Line[] = [
    { item: "Local speech (STT, TTS, planner)", local: 0, gemini: "—", note: "faster-whisper + Kokoro or Piper + the rules planner, on your CPU, as in the demo" },
    { item: "Gemini Live audio (in + out)", local: "—", gemini: r2(minutes * geminiAudioPerMin), note: `${g.model}: $${g.audioInPerMin}/min in + $${g.audioOutPerMin}/min out, both billed for every minute (upper bound)` },
    { item: "Telephony (US local number + inbound)", local: telephony, gemini: telephony, note: `${tel.vendor}: $${tel.localNumberMonthly.toFixed(2)}/mo for one US local number + $${telPerMin}/min inbound (origination). Outbound is not counted.` },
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
    perMinute: { local: telPerMin, gemini: geminiAudioPerMin + telPerMin },
    lines,
    totals: { local: sum("local"), gemini: sum("gemini") },
    payments,
  };
}

export function costsPayload() { return { ...costs, at150: compare(150), at1000: compare(1000) }; }
