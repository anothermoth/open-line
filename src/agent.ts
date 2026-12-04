// Local turn rules (the free, offline "planner"). Pattern ideas carried over from voice-order-poc/src/agent.ts.
import type { CartLine, Menu, MenuItem, OptionGroup } from "./types.ts";

export const norm = (s: string) => " " + s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim() + " ";
const singular = (s: string) => s.replace(/s\b/g, "");
const QTY: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, "2": 2, "3": 3, "4": 4, "5": 5, un: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5 };
const SYNONYMS: Record<string, string[]> = {
  "16 inch": ["large", "big", "sixteen", "16", "grande", "16 pulgadas"], "12 inch": ["small", "regular", "twelve", "12", "pequeno", "pequena", "chico", "chica", "12 pulgadas"],
  mushrooms: ["champinones", "hongos", "setas"], jalapenos: ["jalapeno"],
};
// Speech-to-text and Spanish speakers spell some dishes their own way. Mapped before matching.
const ALIASES: [RegExp, string][] = [[/\bmargarita\b/g, "margherita"], [/\b(tiranisu|tiramisu|tirami su)\b/g, "tiramisu"], [/\b(peperoni|pepperon|peperon|pepperony)\b/g, "pepperoni"], [/\bhongos silvestres\b/g, "wild mushroom"]];
export const alias = (s: string) => ALIASES.reduce((a, [re, to]) => a.replace(re, to), s);

export const isHandoff = (t: string) => /^\s*0\s*$/.test(t) || /\b(human|real person|someone|manager|staff|employee|person|complaint|complain)\b/i.test(t) || /\b(una persona|alguien|gerente|humano|empleado|queja|hablar con)\b/.test(norm(t));
export const isRetry = (t: string) => /\b(again|resubmit|same order)\b/i.test(t) || /\b(otra vez|de nuevo|repite)\b/.test(norm(t));
export const isConfirm = (t: string) => /\b(yes|yeah|yep|confirm|place (the |my |it|that)?\s*order|that's all|thats all|that's it|that is all|that's everything|thats everything|that'll be all|nothing else|i'm done|right|correct|checkout|sounds good)\b/i.test(t) || /\b(si|eso es todo|es todo|nada mas|correcto|asi es|esta bien|confirmo|haga el pedido|hacer el pedido|listo|de acuerdo|perfecto|claro|exacto)\b/.test(norm(t));
export const isHours = (t: string) => /\b(hours|open|close|closing|what time)\b/i.test(t) || /\b(horario|a que hora|abren|cierran|abierto)\b/.test(norm(t));
export const isMenu = (t: string) => /\b(menu|what do you (have|serve)|options)\b/i.test(t) || /\b(menu|que tienen|que hay|opciones)\b/.test(norm(t));

function matchChoices(segment: string, groups: OptionGroup[]): string[] {
  let s = singular(segment);
  const found: string[] = [];
  const all = groups.flatMap((g) => g.choices.map((c) => ({ c, keys: [c.name.toLowerCase(), ...(SYNONYMS[c.name.toLowerCase()] ?? [])] })));
  all.sort((a, b) => b.c.name.length - a.c.name.length);
  for (const { c, keys } of all) {
    for (const k of keys) {
      const key = " " + singular(norm(k).trim()) + " ";
      if (s.includes(key)) { found.push(c.id); s = s.replace(key, " _ "); break; }
    }
  }
  return found;
}

/** Find menu items in an utterance; each item owns the words between the previous item and the next one. */
export function parseItems(text: string, menu: Menu): CartLine[] {
  let s = alias(norm(text));
  const items = [...menu.items].sort((a, b) => b.name.length - a.name.length);
  const hits: { item: MenuItem; at: number; end: number }[] = [];
  for (const item of items) {
    const key = norm(item.name);
    const at = s.indexOf(key);
    if (at >= 0) { hits.push({ item, at, end: at + key.length }); s = s.slice(0, at) + " " + "#".repeat(key.length - 2) + " " + s.slice(at + key.length); }
  }
  hits.sort((a, b) => a.at - b.at);
  return hits.map((h, i) => {
    const before = s.slice(i ? hits[i - 1].end : 0, h.at);
    const after = s.slice(h.end, hits[i + 1]?.at ?? s.length);
    const qtyWord = before.trim().split(" ").reverse().find((w) => w in QTY);
    return { itemId: h.item.id, qty: qtyWord ? QTY[qtyWord] : 1, choiceIds: matchChoices(" " + before.trim().split(" ").slice(-3).join(" ") + " " + after + " ", h.item.groups) };
  });
}

export function missingGroup(line: CartLine, menu: Menu): OptionGroup | undefined {
  const item = menu.items.find((i) => i.id === line.itemId)!;
  return item.groups.find((g) => g.min > 0 && g.choices.filter((c) => line.choiceIds.includes(c.id)).length < g.min);
}

export type RuleIntent = "handoff" | "add" | "correct" | "remove" | "retry" | "confirm" | "hours" | "menu" | "unknown";
export const isRemove = (t: string) => /\b(remove|take off|drop|cancel|no more|forget)\b/i.test(t) || /\b(quita|quitar|elimina|cancela|olvida)\b/.test(norm(t));
export const isCorrection = (t: string) => /\b(actually|instead|change|make (that|it)|switch)\b/i.test(t) || /\b(mejor|en realidad|cambia|cambiar|en vez)\b/.test(norm(t));
export const isOrderAsk = (t: string) => /\b(can i (get|have)|i('d| would) like|i want|give me|do you have|add)\b/i.test(t) || /\b(quiero|quisiera|me gustaria|dame|ponme|me das|puedo pedir|me pone|tienen)\b/.test(norm(t));

export function rulesPlan(text: string, menu: Menu): { intent: RuleIntent; items?: CartLine[] } {
  if (isHandoff(text)) return { intent: "handoff" };
  const items = parseItems(text, menu);
  if (items.length && isRemove(text)) return { intent: "remove", items };
  if (isCorrection(text)) return { intent: "correct", items };
  if (items.length) return { intent: "add", items };
  if (isRetry(text)) return { intent: "retry" };
  if (isConfirm(text)) return { intent: "confirm" };
  if (isHours(text)) return { intent: "hours" };
  if (isMenu(text)) return { intent: "menu" };
  return { intent: "unknown" };
}

export function describeLine(line: CartLine, menu: Menu, lang: "en" | "es" = "en"): string {
  const item = menu.items.find((i) => i.id === line.itemId)!;
  const choices = item.groups.flatMap((g) => g.choices).filter((c) => line.choiceIds.includes(c.id));
  const isSize = (c: { id: string; name: string }) => /inch/.test(c.name) || item.groups.some((g) => g.id === "size" && g.choices.includes(c as any));
  const size = choices.filter(isSize).map((c) => c.name + " ").join("");
  const rest = choices.filter((c) => !isSize(c)).map((c) => c.name.toLowerCase());
  if (lang === "es") {
    const sz = choices.filter(isSize).map((c) => ` de ${c.name.replace(/\binch\b/i, "pulgadas")}`).join("");
    return `${line.qty > 1 ? line.qty + " " : ""}${item.name}${sz}${rest.length ? " con " + rest.join(" y ") : ""}`;
  }
  return `${line.qty > 1 ? line.qty + " " : ""}${size}${item.name}${rest.length ? " with " + rest.join(", ") : ""}`;
}

export { matchChoices };
