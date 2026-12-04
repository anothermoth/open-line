// The one tool layer. The local rules, the Vercel AI SDK loop and the LiveKit worker all call these.
import { z } from "zod";
import type { CartLine, Menu, Order } from "./types.ts";
import { describeLine, missingGroup } from "./agent.ts";
import { money, slug } from "./util.ts";

export type ToolCall = { name: string; args: unknown; result: any; ms: number };
export type Stage = "stt" | "plan" | "tool" | "tts";
export type TurnTrace = {
  n: number; text: string; reply: string; planner: string; toolCalls: ToolCall[];
  ms: Record<Stage, number | null> & { total: number };
};
export type Call = {
  id: string; from: string; cart: CartLine[]; pending?: CartLine; orderKey?: string; ended: boolean; outcome?: string;
  transcript: { who: "guest" | "agent"; text: string }[];
  history: any[]; // model message history for the LLM loop
  turns: TurnTrace[];
  metrics?: unknown[]; // raw LiveKit metrics events, when a LiveKit worker runs the call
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
  submit_order: { description: "Place the pickup order after the caller confirms. Safe to call twice; it never double-submits.", schema: z.object({}) },
  transfer_to_staff: { description: "Transfer the call to a person: caller asks for one, presses 0, complains, or needs something you can't do (catering, payment by card, reservations).", schema: z.object({ reason: z.string().default("") }) },
} as const;
export type ToolName = keyof typeof TOOL_SPECS;

export function createTools(d: ToolDeps, call: Call, log: ToolCall[]) {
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
      const l: CartLine = { itemId, qty, choiceIds: [...new Set(choiceIds as string[])] };
      const gap = missingGroup(l, d.menu());
      if (gap) { call.pending = l; return { status: "needs_choice", item: it.name, group: gap.name, choices: gap.choices.map((c) => ({ id: c.id, name: c.name })) }; }
      call.pending = undefined;
      call.cart.push(l);
      return { status: "added", added: describeLine(l, d.menu()), cart: call.cart.map((c) => describeLine(c, d.menu())) };
    },
    async remove_item({ itemId }) {
      itemId = item(itemId)?.id ?? itemId;
      const i = call.cart.map((c) => c.itemId).lastIndexOf(itemId);
      if (i < 0) return { status: "not_in_cart" };
      const [gone] = call.cart.splice(i, 1);
      return { status: "removed", removed: describeLine(gone, d.menu()), cart: call.cart.map((c) => describeLine(c, d.menu())) };
    },
    async get_hours() { return { hours: d.menu().restaurant.hours }; },
    async submit_order() {
      if (call.pending) return { status: "needs_choice_first" };
      if (!call.cart.length) return { status: "empty_cart" };
      call.orderKey ??= `call-${call.id}`;
      const { order, duplicate } = await d.submit(call.orderKey, call.cart, call.from, call.id);
      if (!duplicate) call.outcome = "ordered";
      return { status: duplicate ? "already_submitted" : "submitted", orderId: order.id, total: money(order.subtotal), payLinkTexted: !!order.payment };
    },
    async transfer_to_staff({ reason = "" }) {
      call.ended = true; call.outcome = "handoff";
      return { status: "transferring", reason };
    },
  };
  // Every call is timed and logged, whoever made it.
  for (const name of Object.keys(fns) as ToolName[]) {
    const fn = fns[name];
    fns[name] = async (args: any = {}) => {
      const t = performance.now();
      let result: any;
      try { result = await fn(TOOL_SPECS[name].schema.parse(args ?? {})); } catch (e) { result = { status: "error", error: (e as Error).message }; }
      log.push({ name, args, result, ms: +(performance.now() - t).toFixed(2) });
      return result;
    };
  }
  return fns;
}
