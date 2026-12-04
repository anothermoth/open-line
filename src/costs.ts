// Line-by-line monthly cost model shared by the dashboard (/api/costs) and the README table.
import costs from "./costs.json" with { type: "json" };

// openLine: LiveKit pipeline (STT + LLM + TTS). gemini: the same stack with Gemini Live doing hearing, thinking and speaking.
export type Line = { item: string; owner: number | string; openLine: number | string; gemini: number | string; note?: string };

export function compare(minutes: number, c = costs) {
  const o = c.owner, l = c.openLine, a = c.assumptions;
  const orders = Math.round(minutes / a.minutesPerPhoneOrder), gmv = orders * a.avgTicketUsd;
  const owner = o.aiPhoneBundleMonthly + Math.max(0, minutes - o.aiPhoneIncludedMinutes) * o.aiPhoneOveragePerMin;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const g = l.geminiLive, gPerMin = g.audioInPerMin + g.audioOutPerMin;
  const lines: Omit<Line, "gemini">[] = [
    { item: "Website", owner: "in bundle", openLine: "not offered", note: "excluded: we ship an order/pay page, not a site builder" },
    { item: "Online ordering + menu import", owner: "in bundle", openLine: 0, note: "open source, self-hosted" },
    { item: "Platform / voice plan", owner: o.aiPhoneBundleMonthly, openLine: l.liveKitShipMonthly, note: `Owner AI Phone bundle (${o.aiPhoneIncludedMinutes} min incl.) vs LiveKit Cloud Ship` },
    { item: "AI phone minutes over plan", owner: r2(Math.max(0, minutes - o.aiPhoneIncludedMinutes) * o.aiPhoneOveragePerMin), openLine: r2(Math.max(0, minutes - l.liveKitAgentMinutesIncluded) * l.liveKitAgentPerMin), note: `Owner $${o.aiPhoneOveragePerMin}/min after ${o.aiPhoneIncludedMinutes}; LiveKit agent minutes $${l.liveKitAgentPerMin}/min after ${l.liveKitAgentMinutesIncluded}` },
    { item: "Phone number + inbound telephony", owner: "in bundle", openLine: r2(Math.max(0, minutes - l.liveKitInboundMinutesIncluded) * l.liveKitInboundPerMin), note: `1 US number free; ${l.liveKitInboundMinutesIncluded} inbound min incl., then $${l.liveKitInboundPerMin}/min` },
    { item: "Speech-to-text", owner: "in bundle", openLine: r2(minutes * l.sttPerMin), note: `${l.sttModel} $${l.sttPerMin}/min` },
    { item: "Text-to-speech", owner: "in bundle", openLine: r2(minutes * l.ttsPerMin), note: `${l.ttsModel} $${l.ttsPerMin}/min` },
    { item: "LLM tokens", owner: "in bundle", openLine: r2(minutes * l.llmPerMin), note: `${l.llmModel} $${l.llmPerMin}/min` },
    { item: "Hosting (app + API)", owner: "in bundle", openLine: l.vpsMonthlyUsdBudget, note: l.vpsNote },
  ];
  const speech = new Set(["Speech-to-text", "Text-to-speech", "LLM tokens"]);
  const all: Line[] = lines.map((x) => ({ ...x, gemini: speech.has(x.item) ? "in Gemini Live" : x.openLine }));
  all.push({ item: "Gemini Live audio (in + out)", owner: "in bundle", openLine: "—", gemini: r2(minutes * gPerMin), note: `${g.model}: $${g.audioInPerMin}/min in + $${g.audioOutPerMin}/min out, both billed for every minute (upper bound)` });
  const sum = (k: "owner" | "openLine" | "gemini") => r2(all.reduce((s, x) => s + (typeof x[k] === "number" ? (x[k] as number) : 0), 0));
  const payments = {
    orders, gmv,
    openLineStripe: r2(orders * (gmv / Math.max(orders, 1)) * l.stripePct / 100 + orders * l.stripeFixed),
    ownerGuestFee: r2(gmv * o.guestSupportFeePct / 100),
    note: `${orders} phone orders at ${a.minutesPerPhoneOrder} min and $${a.avgTicketUsd} each (our assumption). Open Line: Stripe ${l.stripePct}% + $${l.stripeFixed.toFixed(2)}. Owner: ${o.guestSupportFeePct}% guest fee paid by diners; Owner's card-processing rate is not on its pricing page (unverified).`,
  };
  return { minutes, lines: all, totals: { owner: sum("owner"), openLine: sum("openLine"), gemini: sum("gemini") }, ownerCheck: r2(owner), payments, excluded: c.excluded };
}

export function costsPayload() { return { ...costs, at150: compare(150), at1000: compare(1000) }; }
