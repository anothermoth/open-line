import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LlmAdapter, Menu, Usage } from "./types.ts";
import { ZERO_USAGE } from "./util.ts";

export type Draft = { menu: Menu; warnings: string[]; source: string; via: string; usage: Usage; createdAt: string };

// A "Name - Food Menu" style <title> names the restaurant; titles without a separator are ignored.
const titleName = (html: string) => {
  const t = html.match(/<title>([^<]*)/i)?.[1].replace(/&amp;/g, "&").trim() ?? "";
  const parts = t.split(/\s+[-–—|]\s+/);
  return parts.length > 1 ? `Restaurant: ${parts[0]}\n` : "";
};
const htmlToText = (html: string) => titleName(html) +
  html.replace(/<(script|style|title)[\s\S]*?<\/\1>/gi, "").replace(/<\/(p|li|h\d|div|tr)>|<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, " ");

const pdfToText = (file: string) => execFileSync("pdftotext", ["-layout", file, "-"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** A file path, an http(s) URL, or either one pointing at a PDF. */
export async function readSource(source: string): Promise<string> {
  if (/^https?:\/\//.test(source)) {
    const res = await fetch(source, { signal: AbortSignal.timeout(10_000), headers: { "user-agent": "Mozilla/5.0 (OpenLine menu import)" } });
    if (!res.ok) throw new Error(`fetch ${res.status}`);
    if ((res.headers.get("content-type") ?? "").includes("pdf") || source.toLowerCase().endsWith(".pdf")) {
      const f = join(mkdtempSync(join(tmpdir(), "menu-")), "menu.pdf");
      writeFileSync(f, Buffer.from(await res.arrayBuffer()));
      return pdfToText(f);
    }
    const body = await res.text();
    return /<html|<p|<body/i.test(body) ? htmlToText(body) : body;
  }
  if (source.toLowerCase().endsWith(".pdf")) return pdfToText(source);
  const body = readFileSync(source, "utf8");
  return source.endsWith(".html") ? htmlToText(body) : body;
}

/** Checks that keep a human in the loop. Nothing here auto-edits the menu. */
export function reviewMenu(menu: Menu): string[] {
  const w: string[] = [];
  if (!menu.items.length) throw new Error("no menu items found");
  if (!menu.restaurant.hours.length) w.push("No hours found. The phone agent will not quote hours until you add them.");
  const byCat = new Map<string, number[]>();
  for (const i of menu.items) byCat.set(i.category, [...(byCat.get(i.category) ?? []), i.price]);
  const seen = new Set<string>();
  for (const i of menu.items) {
    const prices = [...byCat.get(i.category)!].sort((a, b) => a - b);
    const median = prices[Math.floor(prices.length / 2)];
    if (prices.length > 2 && i.price > median * 3) w.push(`"${i.name}" is $${(i.price / 100).toFixed(2)}, over 3x the ${i.category} median. Typo?`);
    if (i.name === i.name.toUpperCase() && /[A-Z]/.test(i.name)) w.push(`"${i.name}" is all caps.`);
    if (/^[a-z]/.test(i.name)) w.push(`"${i.name}" starts lowercase.`);
    if (i.name.length > 50 || /\$\d/.test(i.name)) w.push(`"${i.name.slice(0, 50)}…" looks like price text, not a dish name. Remove or rename it.`);
    if (/^\$/.test(i.category)) w.push(`"${i.name}" sits under "${i.category}", which looks like a price, not a section.`);
    if (seen.has(i.name.toLowerCase())) w.push(`"${i.name}" appears twice.`);
    seen.add(i.name.toLowerCase());
    for (const g of i.groups) if (g.min > 0 && !g.choices.length) w.push(`"${i.name}" requires ${g.name} but has no choices.`);
  }
  return w;
}

export async function onboard(source: string, llm: LlmAdapter, fixturePath: string): Promise<Draft> {
  const createdAt = new Date().toISOString();
  try {
    const text = await readSource(source);
    const { menu, usage } = await llm.extractMenu(text);
    return { menu, warnings: reviewMenu(menu), source, via: llm.name, usage, createdAt };
  } catch (err) {
    const menu: Menu = JSON.parse(readFileSync(fixturePath, "utf8"));
    const warnings = [`Could not read or extract "${source}" (${(err as Error).message}). Loaded the offline fixture instead.`, ...reviewMenu(menu)];
    return { menu, warnings, source, via: "offline-fixture", usage: ZERO_USAGE, createdAt };
  }
}
