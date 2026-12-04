import type { LlmAdapter, Menu, MenuItem, OptionGroup, Usage } from "../types.ts";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createAiSdkTurn } from "./ai-sdk.ts";
import { slug, requireEnv, ZERO_USAGE } from "../util.ts";

const cents = (s: string) => Math.round(parseFloat(s) * 100);
const ITEM = /^(.+?)\s*(?:\.{2,}|-|–|—)?\s*\$(\d+(?:\.\d{1,2})?)\s*$/;
const GROUP = /^\+?\s*(.+?)\s*\((?:pick|choose)\s+(\d+)\)\s*:\s*(.+)$|^\+?\s*(.+?)\s*\(up to\s+(\d+)\)\s*:\s*(.+)$/i;
const CHOICE = /^(.+?)\s*\+?\s*\$(\d+(?:\.\d{1,2})?)$/;

/**
 * "local" provider: a deterministic, offline extractor for plain menu text (web page text or pdftotext output).
 * It is NOT a language model. It handles menus laid out as "Name ... $12.00" lines with optional
 * "Size (pick 1): 12 inch +$0.00, 16 inch +$6.00" option lines. Messy menus need a real model.
 */
export function parseMenuText(text: string): Menu {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const menu: Menu = { restaurant: { name: "", phone: "", hours: [] }, currency: "USD", items: [] };
  let category = "Menu";
  let last: MenuItem | undefined;
  let lastGroup: OptionGroup | undefined;
  const parseChoices = (list: string) => list.split(/\s*,\s*/).filter(Boolean).map((c) => {
    const cm = c.match(CHOICE);
    return cm ? { id: slug(cm[1]), name: cm[1], price: cents(cm[2]) } : { id: slug(c), name: c, price: 0 };
  });
  let prev = "", prevCategory = category;
  const cleanName = (n: string) => n.replace(/\s*\((?:V|GF|VG|V,\s*GF)\*?\)\s*$/i, "").trim();
  const sizeItem = (name: string, sizes: [string, number][]) => {
    const base = Math.min(...sizes.map(([, p]) => p));
    const choices = sizes.map(([n, p]) => ({ id: slug(n), name: n, price: p - base }));
    last = { id: slug(name), name, category: prevCategory, price: base, groups: [{ id: "size", name: "Size", min: 1, max: 1, choices }], available: true };
    menu.items.push(last);
  };
  for (const raw of lines) {
    const line = raw.replace(/\s{2,}/g, " ");
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^restaurant:\s*(.+)$/i))) { menu.restaurant.name = m[1]; continue; }
    if (!menu.restaurant.name) { menu.restaurant.name = line; continue; }
    // "Name" then "Small $13.00 | Medium $17.00 | Large $21.00 • description" (a common web-menu layout)
    const head = line.split("•")[0];
    const ladder = [...head.matchAll(/\b(Small|Medium|Large|X-?Large|Personal)\s*\$(\d+(?:\.\d{1,2})?)/gi)];
    if (ladder.length >= 2 && /^(Small|Medium|Large|X-?Large|Personal)\b/i.test(head) && prev && !/\$/.test(prev)) {
      sizeItem(cleanName(prev), ladder.map((x) => [x[1][0].toUpperCase() + x[1].slice(1).toLowerCase(), cents(x[2])]));
      category = prevCategory; prev = ""; continue;
    }
    // "Name" then a price-only line: "$21.00", or "$15.00/Side" followed by "$17.00/Full"
    if ((m = line.match(/^\$(\d+(?:\.\d{1,2})?)(?:\s*\/\s*([A-Za-z]+))?$/))) {
      if (m[2] && last && last.groups[0]?.id === "size" && prev === "") {
        const g = last.groups[0]; const p = cents(m[1]);
        if (p >= last.price) { g.choices.push({ id: slug(m[2]), name: m[2], price: p - last.price }); continue; }
      }
      if (prev && !/\$/.test(prev)) {
        if (m[2]) sizeItem(cleanName(prev), [[m[2], cents(m[1])]]);
        else { last = { id: slug(cleanName(prev)), name: cleanName(prev), category: prevCategory, price: cents(m[1]), groups: [], available: true }; menu.items.push(last); }
        category = prevCategory; prev = ""; continue;
      }
      continue;
    }
    if ((m = line.match(/^phone:\s*(.+)$/i))) { menu.restaurant.phone = m[1]; continue; }
    if ((m = line.match(/^hours:\s*(.+)$/i))) { menu.restaurant.hours.push(m[1]); continue; }
    if ((m = line.match(GROUP))) {
      if (!last) continue;
      const name = m[1] ?? m[4];
      const n = Number(m[2] ?? m[5]);
      const group: OptionGroup = { id: slug(name), name, min: m[2] ? n : 0, max: n, choices: parseChoices(m[3] ?? m[6]) };
      last.groups.push(group);
      lastGroup = group;
      continue;
    }
    // A wrapped choice list (PDF line breaks): "+$" marks choices; item lines never use it.
    if (lastGroup && /\+\s*\$\d/.test(line)) { lastGroup.choices.push(...parseChoices(line.replace(/,\s*$/, ""))); continue; }
    lastGroup = undefined;
    if ((m = line.match(ITEM))) {
      last = { id: slug(m[1]), name: m[1], category, price: cents(m[2]), groups: [], available: true };
      menu.items.push(last);
      prev = "";
      continue;
    }
    // A description under an item ("Tomato sauce, mozzarella...") is not a heading or the next item's name.
    if (last && (/[,.;!]/.test(line) || line.length > 45)) { prev = ""; continue; }
    if (/[,.;!•|]/.test(line) && line.length > 45) { prev = ""; continue; }
    prevCategory = category;
    category = line.replace(/^#+\s*/, "");
    prev = line;
    last = undefined;
  }
  // Later sections (catering, gluten-free) often repeat names; keep the first, which is the regular menu.
  const seen = new Set<string>();
  menu.items = menu.items.filter((i) => !seen.has(i.id) && !!seen.add(i.id));
  return menu;
}

export function createLocalLlm(): LlmAdapter {
  return {
    name: "local",
    async extractMenu(text) {
      return { menu: parseMenuText(text), usage: ZERO_USAGE };
    },
  };
}

/**
 * Any OpenAI-compatible chat endpoint: Gemini's OpenAI-compatible API, xAI, OpenAI, or a local Ollama.
 * Written against the public chat-completions shape; not exercised against a live provider in phase 1.
 */
export function createOpenAiCompatibleLlm(env: Record<string, string | undefined>): LlmAdapter {
  requireEnv(env, ["LLM_BASE_URL", "LLM_MODEL"], "openai-compatible LLM");
  const priceIn = Number(env.LLM_PRICE_IN_PER_M ?? 0);
  const priceOut = Number(env.LLM_PRICE_OUT_PER_M ?? 0);
  async function chat(system: string, user: string): Promise<{ json: any; usage: Usage }> {
    const res = await fetch(`${env.LLM_BASE_URL!.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(env.LLM_API_KEY ? { authorization: `Bearer ${env.LLM_API_KEY}` } : {}) },
      body: JSON.stringify({
        model: env.LLM_MODEL,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [{ role: "system", content: system }, { role: "user", content: user }],
      }),
    });
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
    const body: any = await res.json();
    const inputTokens = body.usage?.prompt_tokens ?? 0;
    const outputTokens = body.usage?.completion_tokens ?? 0;
    return {
      json: JSON.parse(body.choices[0].message.content),
      usage: { inputTokens, outputTokens, costUsd: (inputTokens * priceIn + outputTokens * priceOut) / 1e6 },
    };
  }
  return {
    name: "openai-compatible",
    async extractMenu(text) {
      const { json, usage } = await chat(
        "Extract a restaurant menu. Reply with JSON only: {restaurant:{name,phone,hours:[string]}, items:[{name,category,price_cents,groups:[{name,min,max,choices:[{name,price_cents}]}]}]}. Copy prices exactly; never invent items.",
        text.slice(0, 40_000),
      );
      const menu: Menu = {
        restaurant: { name: json.restaurant?.name ?? "", phone: json.restaurant?.phone ?? "", hours: json.restaurant?.hours ?? [] },
        currency: "USD",
        items: (json.items ?? []).map((i: any) => ({
          id: slug(i.name), name: i.name, category: i.category ?? "Menu", price: Number(i.price_cents), available: true,
          groups: (i.groups ?? []).map((g: any) => ({
            id: slug(g.name), name: g.name, min: Number(g.min ?? 0), max: Number(g.max ?? 1),
            choices: (g.choices ?? []).map((c: any) => ({ id: slug(c.name), name: c.name, price: Number(c.price_cents ?? 0) })),
          })),
        })),
      };
      return { menu, usage };
    },
    runTurn: createAiSdkTurn(createOpenAICompatible({ name: "llm", baseURL: env.LLM_BASE_URL!, apiKey: env.LLM_API_KEY }).chatModel(env.LLM_MODEL!), { inPerM: priceIn, outPerM: priceOut }),
  };
}
