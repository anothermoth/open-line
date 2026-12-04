// Orchestrator: owns business truth (menu, validation, idempotent orders, payment state).
// Adapters only move data in and out.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CallHandler, CartLine, LlmAdapter, Menu, Order, PaymentsAdapter, PosAdapter, PricedLine, SmsAdapter, VoiceAdapter } from "./types.ts";
import { build, DEFAULTS, ENV_KEYS, REGISTRY, type Kind } from "./registry.ts";
import { onboard, type Draft } from "./onboarding.ts";
import { createTools, toolSpecs, callerConfirmed, type Call, type ToolCall, type ToolName, type TurnTrace } from "./tools.ts";
import { localTurn, say, systemPrompt } from "./local-agent.ts";
import { detectLang } from "./lang.ts";
import type { Outbox } from "./adapters/sms.ts";
import { money } from "./util.ts";

export const ROOT = new URL("..", import.meta.url).pathname;
export const FIXTURE = join(ROOT, "fixtures/ember-and-elm.menu.json");

type Persisted = { menu: Menu | null; draft: Draft | null; orders: Order[]; tickets: Record<string, { ticket: string; payload: unknown }>; outbox: Outbox; paidEvents: string[]; onboardingSpendUsd: number };

export function createApp(opts: { dataDir: string; env?: Record<string, string | undefined>; baseUrl?: string; llm?: LlmAdapter }) {
  const env = opts.env ?? {};
  const baseUrl = opts.baseUrl ?? "http://localhost:8787";
  mkdirSync(opts.dataDir, { recursive: true });
  const stateFile = join(opts.dataDir, "state.json");
  const s: Persisted = existsSync(stateFile)
    ? JSON.parse(readFileSync(stateFile, "utf8"))
    : { menu: null, draft: null, orders: [], tickets: {}, outbox: [], paidEvents: [], onboardingSpendUsd: 0 };
  const save = () => writeFileSync(stateFile, JSON.stringify(s, null, 2));
  const ctx = { env, dataDir: opts.dataDir, outbox: s.outbox };

  const selected = {} as Record<Kind, string>;
  const adapters = {} as { llm: LlmAdapter; pos: PosAdapter; payments: PaymentsAdapter; sms: SmsAdapter; voice: VoiceAdapter };
  function setAdapter(kind: Kind, name: string) {
    (adapters as any)[kind] = build(kind, name, ctx); // throws on unknown name or missing env, before switching
    selected[kind] = name;
  }
  for (const k of Object.keys(DEFAULTS) as Kind[]) setAdapter(k, env[ENV_KEYS[k]] ?? DEFAULTS[k]);
  if (opts.llm) { adapters.llm = opts.llm; selected.llm = opts.llm.name; }
  let conversationSpendUsd = 0;

  const calls = new Map<string, Call>();
  const inflight = new Map<string, Promise<{ order: Order; duplicate: boolean }>>();
  const menu = () => { if (!s.menu) throw new Error("No approved menu yet. Run onboarding first."); return s.menu; };

  function price(lines: CartLine[]): { priced: PricedLine[]; subtotal: number } {
    const m = menu();
    const priced = lines.map((l) => {
      const item = m.items.find((i) => i.id === l.itemId && i.available);
      if (!item) throw new Error(`"${l.itemId}" is not on the live menu`);
      const choices = item.groups.flatMap((g) => g.choices).filter((c) => l.choiceIds.includes(c.id));
      if (choices.length !== l.choiceIds.length) throw new Error(`invalid option for ${item.name}`);
      for (const g of item.groups) {
        const n = g.choices.filter((c) => l.choiceIds.includes(c.id)).length;
        if (n < g.min || n > g.max) throw new Error(`${item.name}: ${g.name} needs ${g.min}-${g.max} choices`);
      }
      const unitPrice = item.price + choices.reduce((a, c) => a + c.price, 0);
      return { itemId: item.id, name: item.name, qty: l.qty, unitPrice, choices, total: unitPrice * l.qty };
    });
    return { priced, subtotal: priced.reduce((a, l) => a + l.total, 0) };
  }

  /** Idempotent on key: concurrent and repeated submits return the first order. */
  function submitOrder(key: string, lines: CartLine[], guestPhone: string, callId?: string) {
    const existing = s.orders.find((o) => o.idempotencyKey === key);
    if (existing) return Promise.resolve({ order: existing, duplicate: true });
    if (inflight.has(key)) return inflight.get(key)!.then((r) => ({ ...r, duplicate: true }));
    const p = (async () => {
      const { priced, subtotal } = price(lines);
      const order: Order = {
        id: String(1001 + s.orders.length), idempotencyKey: key, source: "voice", callId, guestPhone, lines: priced, subtotal,
        status: "unpaid", pos: { adapter: adapters.pos.name, ref: "" }, createdAt: new Date().toISOString(),
      };
      const pos = await adapters.pos.submitOrder(order);
      order.pos.ref = pos.ref;
      s.tickets[order.id] = { ticket: pos.ticket, payload: pos.payload };
      const pay = await adapters.payments.createPayLink(order, baseUrl);
      order.payment = { adapter: adapters.payments.name, ...pay };
      s.orders.push(order);
      await adapters.sms.send(guestPhone, `${menu().restaurant.name}: order #${order.id} is in, ${money(subtotal)}. Pay ahead: ${pay.url} (or pay at pickup).`);
      save();
      return { order, duplicate: false };
    })();
    inflight.set(key, p);
    return p.finally(() => inflight.delete(key));
  }

  const handler: CallHandler = {
    async startCall(from) {
      const m = menu();
      const id = `c${Date.now().toString(36)}${calls.size}`;
      const reply = `Thanks for calling ${m.restaurant.name}! What can I get started for pickup? Press 0 or ask for a person any time.`;
      calls.set(id, { id, from, cart: [], ended: false, transcript: [{ who: "agent", text: reply }], history: [{ role: "assistant", content: reply }], turns: [] });
      return { callId: id, reply };
    },
    async onUtterance(callId, text) {
      const call = calls.get(callId);
      if (!call) throw new Error("unknown call");
      if (call.ended) return { reply: "This call has ended.", ended: true };
      call.transcript.push({ who: "guest", text });
      const reply = await turn(call, text);
      call.transcript.push({ who: "agent", text: reply });
      return { reply, ended: call.ended };
    },
  };

  const toolDeps = { menu, submit: (k: string, l: CartLine[], p: string, c: string) => submitOrder(k, l, p, c) };

  // Fallback: when the model can't be trusted on this call, the rules planner takes over for the rest of it.
  const fallbackOn = (env.FALLBACK ?? "on") !== "off";
  const maxRejects = Number(env.FALLBACK_REJECTS ?? 3);
  const REJECTED = new Set(["invalid_args", "not_stated", "invalid_choice", "confirm_first", "error"]);
  const CLAIMS_PLACED = /\b(order (has been |is |was )?(placed|submitted|confirmed|on its way)|all set|on its way|placed your order)\b|pedido (est[aá] |ha sido )?(listo|hecho|en camino)|ya est[aá] todo listo/i;
  const CLAIMS_EMPTY = /\b(cart|order) is (currently )?empty\b|\bno items in (your )?(cart|order)\b|(carrito|pedido) est[aá] vac[ií]o/i;
  /** Why this model turn can't stand, or null. Checked against what the tools actually did. */
  function badTurn(call: Call, log: ToolCall[], modelText: string, reply: string): string | null {
    call.rejects = (call.rejects ?? 0) + log.filter((c) => REJECTED.has(c.result?.status)).length;
    if (!modelText && !log.length) return "empty reply with no tool call";
    if (CLAIMS_PLACED.test(reply) && !call.orderKey && !log.some((c) => c.result?.status === "submitted")) return "claimed the order was placed, but nothing was submitted";
    if (CLAIMS_EMPTY.test(reply) && call.cart.length) return `claimed the cart was empty with ${call.cart.length} item(s) in it`;
    if (call.lang === "es" && modelText && detectLang(modelText) === "en") return "replied in English to a Spanish caller";
    if (call.rejects >= maxRejects) return `server rejected ${call.rejects} of the model's tool calls`;
    return null;
  }

  async function turn(call: Call, text: string): Promise<string> {
    const m = menu();
    const t0 = performance.now();
    const log: ToolCall[] = [];
    const tools = createTools(toolDeps, call, log);
    const lang = detectLang(text); if (lang) call.lang = lang;
    let reply = "", planner = "local", handoff: TurnTrace["handoff"];
    // Commit is deterministic: a yes to an unchanged read-back submits. The model never decides whether to charge.
    if (callerConfirmed(call)) { reply = say(await tools.submit_order({}), call.lang); planner = "commit-guard"; }
    else if (adapters.llm.runTurn && !call.fallback) {
      planner = adapters.llm.name;
      const snap = { cart: structuredClone(call.cart), pending: structuredClone(call.pending), readBack: structuredClone(call.readBack), history: structuredClone(call.history), orderKey: call.orderKey };
      let why: string | null = null;
      try {
        const r = await adapters.llm.runTurn({ system: systemPrompt(m, call), history: call.history, text, tools, specs: toolSpecs(m) });
        conversationSpendUsd += r.usage.costUsd;
        const modelText = r.text.trim();
        reply = modelText || say(log.at(-1)?.result, call.lang); // some models act without speaking
        // Terminal actions get fixed wording so the model can't promise anything (prices, refunds) on the way out.
        const terminal = log.findLast((c) => ["submitted", "already_submitted", "transferring"].includes(c.result?.status));
        if (terminal) reply = say(terminal.result, call.lang);
        why = badTurn(call, log, modelText, reply);
      } catch (err) {
        const msg = (err as Error).message;
        why = ["TimeoutError", "AbortError"].includes((err as Error).name) ? `stalled past ${process.env.LLM_TURN_TIMEOUT_MS ?? 60000} ms` : `model error: ${msg.slice(0, 60)}`;
        if (!fallbackOn) { planner = `${adapters.llm.name} -> local (${msg.slice(0, 60)})`; reply = ""; why = null; }
      }
      if (why && fallbackOn) {
        // Undo the model's half-finished turn (unless it already placed an order), then let the rules finish.
        if (call.orderKey === snap.orderKey) { call.cart.splice(0, call.cart.length, ...snap.cart); call.pending = snap.pending; call.readBack = snap.readBack; call.history.splice(0, call.history.length, ...snap.history); }
        call.fallback = { reason: why, atTurn: call.turns.length + 1 };
        handoff = { from: adapters.llm.name, to: "rules", reason: why };
        planner = `${adapters.llm.name} -> rules (${why})`;
        reply = "";
      }
    } else if (call.fallback) planner = "rules (fallback)";
    if (!reply) reply = await localTurn(text, call, m, tools);
    const total = performance.now() - t0, tool = log.reduce((a, c) => a + c.ms, 0);
    const trace: TurnTrace = { n: call.turns.length + 1, text, reply, planner, toolCalls: log, ...(handoff ? { handoff } : {}),
      ms: { stt: null, plan: +(total - tool).toFixed(2), tool: +tool.toFixed(2), tts: null, total: +total.toFixed(2) } };
    call.turns.push(trace);
    return reply;
  }

  /** Tools over HTTP, for out-of-process voice workers (LiveKit). Logged like any other turn. */
  async function runTool(callId: string, name: ToolName, args: unknown) {
    const call = calls.get(callId);
    if (!call) throw new Error("unknown call");
    const log: ToolCall[] = [];
    const result = await createTools(toolDeps, call, log)[name](args);
    call.turns.push({ n: call.turns.length + 1, text: `[worker tool] ${name}`, reply: "", planner: "livekit-worker", toolCalls: log, ms: { stt: null, plan: null, tool: log[0]?.ms ?? 0, tts: null, total: log[0]?.ms ?? 0 } } as TurnTrace);
    return result;
  }

  async function handlePaymentWebhook(raw: string, headers: Record<string, string | string[] | undefined>) {
    const { eventId, orderId } = adapters.payments.parseWebhook(raw, headers);
    if (s.paidEvents.includes(eventId)) return { duplicate: true };
    s.paidEvents.push(eventId);
    const order = s.orders.find((o) => o.id === orderId);
    if (order) order.status = "paid";
    save();
    return { duplicate: false, orderId };
  }

  return {
    handler,
    adapters,
    selected,
    setAdapter: (kind: Kind, name: string) => { setAdapter(kind, name); return { ...selected }; },
    options: () => Object.fromEntries(Object.entries(REGISTRY).map(([k, v]) => [k, Object.keys(v)])),
    async onboard(source: string) {
      s.draft = await onboard(source, adapters.llm, FIXTURE);
      s.onboardingSpendUsd += s.draft.usage.costUsd;
      save();
      return s.draft;
    },
    /** Load an already-approved menu (evals, restores). */
    useMenu(m: Menu) { s.menu = structuredClone(m); s.draft = null; save(); },
    approve() {
      if (!s.draft) throw new Error("nothing to approve");
      s.menu = s.draft.menu; s.draft = null; save();
      return s.menu;
    },
    submitOrder,
    runTool,
    calls,
    setAvailability(itemId: string, available: boolean) {
      const it = menu().items.find((i) => i.id === itemId);
      if (!it) throw new Error(`no item ${itemId}`);
      it.available = available; save();
    },
    handlePaymentWebhook,
    /** p50/p95 per stage across recent calls, like voice-order-poc's observability panel. */
    metrics(sloMs = Number(env.TURN_SLO_MS ?? 1000)) {
      const turns = [...calls.values()].flatMap((c) => c.turns.map((t) => ({ ...t, callId: c.id }))).slice(-200);
      const pct = (xs: number[], p: number) => { if (!xs.length) return null; const s2 = [...xs].sort((a, b) => a - b); return +s2[Math.min(s2.length - 1, Math.ceil((p / 100) * s2.length) - 1)].toFixed(2); };
      const stages = (["stt", "plan", "tool", "tts", "total"] as const).map((k) => {
        const xs = turns.map((t) => t.ms[k]).filter((x): x is number => x != null);
        return { stage: k, n: xs.length, p50: pct(xs, 50), p95: pct(xs, 95) };
      });
      // Spoken calls: LiveKit's own per-stage metrics, as the worker reported them.
      const lk = [...calls.values()].flatMap((c) => (c.metrics ?? []) as any[]);
      const voiceStage = (stage: string, type: string, field: string) => {
        const xs = lk.filter((m) => m?.type === type && typeof m[field] === "number").map((m) => m[field] as number);
        return { stage, n: xs.length, p50: pct(xs, 50), p95: pct(xs, 95) };
      };
      const voiceStages = [
        voiceStage("end of utterance (VAD)", "eou_metrics", "endOfUtteranceDelayMs"),
        voiceStage("STT (whisper)", "stt_metrics", "durationMs"),
        voiceStage("LLM time to first token", "llm_metrics", "ttftMs"),
        voiceStage("TTS time to first byte", "tts_metrics", "ttfbMs"),
      ];
      return { sloMs, stages, voiceStages, breaches: turns.filter((t) => t.ms.total > sloMs).length, recent: turns.slice(-12).reverse(),
        liveKit: [...calls.values()].flatMap((c) => (c.metrics ?? []).map((m) => ({ callId: c.id, m }))).slice(-20) };
    },
    /** Mock payments only: what the pay page's button does. Event id is per order, so double-clicks dedupe. */
    simulatePayment: (orderId: string) => handlePaymentWebhook(JSON.stringify({ id: `evt_mock_${orderId}`, type: "payment.completed", orderId }), {}),
    state: () => ({
      selected: { ...selected }, options: Object.fromEntries(Object.entries(REGISTRY).map(([k, v]) => [k, Object.keys(v)])),
      menu: s.menu, draft: s.draft, orders: [...s.orders].reverse(), tickets: s.tickets, outbox: [...s.outbox].reverse(),
      onboardingSpendUsd: s.onboardingSpendUsd, conversationSpendUsd,
      calls: [...calls.values()].reverse().slice(0, 5),
    }),
  };
}
export type App = ReturnType<typeof createApp>;
