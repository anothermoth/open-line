// The one tool layer. The local rules, the Vercel AI SDK loop and the LiveKit worker all call these.
import { z } from "zod";
import type { CartLine, Menu, Order } from "./types.ts";
import { describeLine, missingGroup, parseItems, matchChoices, norm, alias } from "./agent.ts";
import { money, slug } from "./util.ts";
import { spokenList, spokenMoney, spokenOrderNo } from "./speech.ts";
import type { Lang } from "./lang.ts";

export type ToolCall = { name: string; args: unknown; result: any; ms: number };
export type Stage = "stt" | "plan" | "tool" | "tts";
export type TurnTrace = {
  n: number; text: string; reply: string; planner: string; toolCalls: ToolCall[];
  ms: Record<Stage, number | null> & { total: number };
  handoff?: { from: string; to: string; reason: string }; // model -> rules planner, logged where it happened
};
export type Call = {
  id: string; from: string; cart: CartLine[]; pending?: CartLine; orderKey?: string; ended: boolean; outcome?: string;
  transcript: { who: "guest" | "agent"; text: string }[];
  history: any[]; // model message history for the LLM loop
  turns: TurnTrace[];
  lang?: Lang; // follows the caller: Spanish in, Spanish out
  fallback?: { reason: string; atTurn: number }; // set when the rules planner took over from the model; stays for the rest of the call
  rejects?: number; // tool calls the server refused on this call (invalid args, not stated, ...)
  metrics?: unknown[];
  readBack?: { cart: string; guestN: number }; // set by confirm_order; submit_order requires it // raw LiveKit metrics events, when a LiveKit worker runs the call
};
export type ToolDeps = {
  menu: () => Menu;
  submit: (key: string, lines: CartLine[], phone: string, callId: string) => Promise<{ order: Order; duplicate: boolean }>;
};

const line = z.object({
  itemId: z.string().describe("menu item id from lookup_menu"),
  qty: z.number().int().min(1).max(20).default(1),
  choiceIds: z.array(z.string()).default([]).describe("option choice ids, e.g. a size"),
});
export const TOOL_SPECS = {
  lookup_menu: { description: "Search the live menu. Returns items with ids, prices, required options and availability.", schema: z.object({ query: z.string().default("").describe("words to match, or empty for the whole menu") }) },
  add_item: { description: "Add an item to the caller's cart. Returns needs_choice when a required option (like size) is missing; ask the caller, then call again with the full choiceIds.", schema: line },
  remove_item: { description: "Remove an item from the cart (for corrections).", schema: z.object({ itemId: z.string() }) },
  get_hours: { description: "Restaurant hours.", schema: z.object({}) },
  confirm_order: { description: "Read the full order and total back to the caller. Required before submit_order.", schema: z.object({}) },
  submit_order: { description: "Place the order. Only after confirm_order and the caller then says yes. Never double-submits.", schema: z.object({}) },
  transfer_to_staff: { description: "Transfer the call to a person: caller asks for one, presses 0, complains, or needs something you can't do (catering, payment by card, reservations).", schema: z.object({ reason: z.string().default("") }) },
} as const;
export type ToolName = keyof typeof TOOL_SPECS;

/** Same tools, with ids constrained to this menu (enums in the JSON schema the model sees). */
export function toolSpecs(menu: Menu): Record<ToolName, { description: string; schema: z.ZodTypeAny }> {
  const ids = menu.items.map((i) => i.id) as [string, ...string[]];
  const choices = [...new Set(menu.items.flatMap((i) => i.groups.flatMap((g) => g.choices.map((c) => c.id))))] as [string, ...string[]];
  return {
    ...TOOL_SPECS,
    add_item: { description: TOOL_SPECS.add_item.description + " Only items and options the caller actually said.",
      schema: z.object({ itemId: z.enum(ids), qty: z.number().int().min(1).max(20).default(1), choiceIds: z.array(z.enum(choices)).default([]) }) },
    remove_item: { description: TOOL_SPECS.remove_item.description, schema: z.object({ itemId: z.enum(ids) }) },
  };
}

const YES = /\b(yes|yeah|yep|yup|correct|right|sure|go ahead|place it|sounds good|that'?s it|confirm(ed)?|perfect)\b/i;
const NOT_YET = /\b(no|not|nope|wait|actually|hold on|change|instead)\b/i;
const YES_ES = /\b(si|correcto|asi es|esta bien|perfecto|claro|de acuerdo|confirmo|dale|exacto|listo)\b/;
const NOT_ES = /\b(no|espera|espere|mejor|cambia|cambiar|en realidad|todavia|aun no)\b/;
const heardAs = (t: string) => ({ yes: YES.test(t) || YES_ES.test(norm(t)), notYet: NOT_YET.test(t) || NOT_ES.test(norm(t)) });
const NUM: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, un: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10 };

/** The caller just said yes to an unchanged read-back. The orchestrator commits this itself instead of trusting the model to. */
export function callerConfirmed(call: Call): boolean {
  const g = call.transcript.filter((t) => t.who === "guest").map((t) => t.text);
  const last = g.at(-1) ?? "";
  return !call.orderKey && !!call.readBack && call.readBack.cart === JSON.stringify(call.cart) && g.length > call.readBack.guestN && heardAs(last).yes && !heardAs(last).notYet;
}

export function createTools(d: ToolDeps, call: Call, log: ToolCall[]) {
  const guest = () => call.transcript.filter((t) => t.who === "guest").map((t) => t.text);
  const cartKey = () => JSON.stringify(call.cart);
  /** Server-side grounding: the model may only add what the caller actually said. */
  function ungrounded(itemId: string, qty: number, choiceIds: string[]): string | null {
    const said = guest().join(" . ");
    const m = d.menu();
    const it = m.items.find((i) => i.id === itemId)!;
    if (!parseItems(said, m).some((l) => l.itemId === itemId)) return `The caller hasn't asked for ${it.name}.`;
    const heard = new Set(matchChoices(alias(norm(said)), it.groups));
    const extra = choiceIds.filter((c) => !heard.has(c));
    if (extra.length) return `The caller didn't ask for: ${extra.join(", ")}. They said: ${[...heard].join(", ") || "no options"}. Call add_item again with exactly those.`;
    const lastSaid = guest().at(-1) ?? "";
    if (call.cart.some((l) => l.itemId === itemId && JSON.stringify([...l.choiceIds].sort()) === JSON.stringify([...choiceIds].sort())) && !parseItems(lastSaid, m).some((l) => l.itemId === itemId))
      return `${it.name} is already in the order and the caller didn't just ask for another.`;
    if (qty > 1 && !new RegExp(`\\b(${qty}|${Object.keys(NUM).filter((k) => NUM[k] === qty).join("|") || "_"})\\b`, "i").test(norm(said))) return `The caller didn't say ${qty}.`;
    return null;
  }
  // Models often pass a name ("Margherita") or a label ("16 inch") where an id is expected: resolve, don't fail.
  const item = (id: string) => { const k = slug(String(id).replace(/\b(pizza|large|small)\b/gi, "")); return d.menu().items.find((i) => i.id === id || i.id === k || slug(i.name) === k); };
  const choiceId = (it: { groups: { choices: { id: string; name: string }[] }[] }, c: string) => {
    const k = slug(String(c)), alias: Record<string, string> = { large: "16-inch", small: "12-inch" };
    const all = it.groups.flatMap((g) => g.choices);
    return (all.find((x) => x.id === c || x.id === k || x.id === alias[k] || slug(x.name) === k || x.id === k + "s") ?? { id: c }).id;
  };
  const fns: Record<ToolName, (args: any) => Promise<any>> = {
    async lookup_menu({ query = "" }) {
      const words = String(query).toLowerCase().split(/\W+/).filter((w) => w.length > 2);
      const hits = d.menu().items.filter((i) => !words.length || words.some((w) => i.name.toLowerCase().includes(w) || i.category.toLowerCase().includes(w)));
      return {
        items: hits.map((i) => ({ id: i.id, name: i.name, price: money(i.price), available: i.available,
          options: i.groups.map((g) => ({ name: g.name, required: g.min > 0, choices: g.choices.map((c) => ({ id: c.id, name: c.name, extra: money(c.price) })) })) })),
        note: hits.length ? undefined : "Not on the menu.",
      };
    },
    async add_item({ itemId, qty = 1, choiceIds = [] }) {
      const it = item(itemId);
      if (!it) return { status: "not_on_menu", itemId };
      itemId = it.id;
      choiceIds = choiceIds.map((c: string) => choiceId(it, c));
      if (!it.available) { call.pending = undefined; return { status: "sold_out", name: it.name }; }
      const valid = new Set(it.groups.flatMap((g) => g.choices.map((c) => c.id)));
      const bad = choiceIds.filter((c: string) => !valid.has(c));
      if (bad.length) return { status: "invalid_choice", invalid: bad, valid: [...valid] };
      const why = ungrounded(itemId, qty, choiceIds);
      if (why) return { status: "not_stated", detail: why };
      const l: CartLine = { itemId, qty, choiceIds: [...new Set(choiceIds as string[])] };
      const gap = missingGroup(l, d.menu());
      if (gap) { call.pending = l; return { status: "needs_choice", item: it.name, group: gap.name, choices: gap.choices.map((c) => ({ id: c.id, name: c.name })) }; }
      call.pending = undefined;
      call.cart.push(l);
      return { status: "added", added: describeLine(l, d.menu(), call.lang), cart: call.cart.map((c) => describeLine(c, d.menu(), call.lang)) };
    },
    async remove_item({ itemId }) {
      itemId = item(itemId)?.id ?? itemId;
      const i = call.cart.map((c) => c.itemId).lastIndexOf(itemId);
      if (i < 0) return { status: "not_in_cart" };
      const [gone] = call.cart.splice(i, 1);
      return { status: "removed", removed: describeLine(gone, d.menu(), call.lang), cart: call.cart.map((c) => describeLine(c, d.menu(), call.lang)) };
    },
    async get_hours() { return { hours: d.menu().restaurant.hours }; },
    async confirm_order() {
      if (callerConfirmed(call)) return fns.submit_order({}); // the caller already said yes to this exact read-back
      if (call.pending) return { status: "needs_choice_first" };
      if (!call.cart.length) return { status: "empty_cart" };
      const m = d.menu();
      const total = call.cart.reduce((a, l) => { const it = m.items.find((i) => i.id === l.itemId)!; return a + l.qty * (it.price + it.groups.flatMap((g) => g.choices).filter((c) => l.choiceIds.includes(c.id)).reduce((x, c) => x + c.price, 0)); }, 0);
      call.readBack = { cart: cartKey(), guestN: guest().length };
      const items = call.cart.map((l) => describeLine(l, m, call.lang)), es = call.lang === "es";
      // `say` is the read-back as a person says it; LLM and Gemini planners are told to read it out as is.
      const sayIt = es ? `Entonces sería ${spokenList(items, "es")}, ${spokenMoney(total, "es")}. ¿Está bien?` : `So that's ${spokenList(items)}, ${spokenMoney(total)}. Sound right?`;
      return { status: "read_back", items, total: money(total), totalSpoken: spokenMoney(total, call.lang), say: sayIt };
    },
    async submit_order() {
      if (call.orderKey) { // already placed: idempotent, never a second order
        const { order } = await d.submit(call.orderKey, call.cart, call.from, call.id);
        return { status: "already_submitted", orderId: order.id, total: money(order.subtotal) };
      }
      if (call.pending) return { status: "needs_choice_first" };
      if (!call.cart.length) return { status: "empty_cart" };
      // Server-enforced confirmation: read back this exact cart, then a "yes" from the caller after it.
      if (!callerConfirmed(call)) {
        return { ...(await fns.confirm_order({})), status: "confirm_first" };
      }
      call.orderKey = `call-${call.id}`;
      const { order, duplicate } = await d.submit(call.orderKey, call.cart, call.from, call.id);
      if (!duplicate) call.outcome = "ordered";
      const es = call.lang === "es", tot = spokenMoney(order.subtotal, call.lang), no = spokenOrderNo(order.id, call.lang);
      const sayIt = es ? `¡Listo! Es el pedido ${no}, ${tot}. Le mando un mensaje con el enlace para pagar, o paga al recoger.` : `You're all set! That's order ${no}, ${tot}. I'm texting you a pay link, or you can pay at pickup.`;
      return { status: duplicate ? "already_submitted" : "submitted", orderId: order.id, total: money(order.subtotal), payLinkTexted: !!order.payment, say: sayIt };
    },
    async transfer_to_staff({ reason = "" }) {
      call.ended = true; call.outcome = "handoff";
      return { status: "transferring", reason };
    },
  };
  // Models pass names or labels where ids are expected; map them before strict validation.
  const strict = toolSpecs(d.menu());
  const NOT_ON_MENU = Symbol("not_on_menu");
  function resolveArgs(name: ToolName, a: any): any {
    if ((name === "add_item" || name === "remove_item") && a.itemId) {
      const it = item(a.itemId);
      if (it) { a = { ...a, itemId: it.id }; if (Array.isArray(a.choiceIds)) a.choiceIds = a.choiceIds.map((c: string) => choiceId(it, c)); }
      else if (name === "add_item") return NOT_ON_MENU;
    }
    return a;
  }
  // Every call is timed and logged, whoever made it.
  for (const name of Object.keys(fns) as ToolName[]) {
    const fn = fns[name];
    fns[name] = async (args: any = {}) => {
      const t = performance.now();
      let result: any;
      try {
        const a = resolveArgs(name, args ?? {});
        if (a === NOT_ON_MENU) result = { status: "not_on_menu", itemId: (args as any).itemId };
        else {
          const parsed = strict[name].schema.safeParse(a);
          result = parsed.success ? await fn(parsed.data) : { status: "invalid_args", error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
        }
      } catch (e) { result = { status: "error", error: (e as Error).message }; }
      log.push({ name, args, result, ms: +(performance.now() - t).toFixed(2) });
      return result;
    };
  }
  return fns;
}
