// Derives the demo menu from the existing restaurant-site-poc sample (fictional "Ember & Elm Kitchen").
// Run once: node scripts/make-fixtures.ts ../restaurant-site-poc/data/sample-restaurant.menu.json
import { readFileSync, writeFileSync } from "node:fs";
import { parseMenuText } from "../src/adapters/llm.ts";

const src = JSON.parse(readFileSync(process.argv[2], "utf8"));
const groups = new Map<string, any>(src.modifierGroups.map((g: any) => [g.id, g]));
const d = (c: number) => (c / 100).toFixed(2);
const out: string[] = [src.restaurant.name, `Phone: ${src.restaurant.phone}`];
for (const h of src.restaurant.hours) out.push(`Hours: ${h.days.join(" ")} ${h.opens}-${h.closes}`);
for (const cat of src.categories) {
  out.push("", cat.name);
  for (const item of cat.items) {
    if (item.available === false) continue; // hidden items are not on the public menu
    out.push(`${item.name} ... $${d(item.price)}`);
    for (const gid of item.modifierGroupIds ?? []) {
      const g = groups.get(gid);
      if (!g?.options?.length) continue;
      const rule = g.minSelect > 0 ? `pick ${g.maxSelect}` : `up to ${g.maxSelect}`;
      out.push(`  ${g.name} (${rule}): ${g.options.map((o: any) => `${o.name} +$${d(o.priceDelta ?? 0)}`).join(", ")}`);
    }
  }
}
const text = out.join("\n") + "\n";
writeFileSync("fixtures/ember-and-elm.menu.txt", text);
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
writeFileSync(
  "fixtures/ember-and-elm.menu.html",
  `<!doctype html><meta charset="utf-8"><title>${esc(src.restaurant.name)} menu (sample data)</title>\n<body style="font-family:system-ui;max-width:640px;margin:2rem auto">\n` +
    text.split("\n").map((l) => (l ? `<p>${esc(l)}</p>` : "")).join("\n") + "\n</body>\n",
);
// Recorded extract: the offline fallback when a source can't be read.
writeFileSync("fixtures/ember-and-elm.menu.json", JSON.stringify(parseMenuText(text), null, 2) + "\n");
console.log("wrote fixtures/ember-and-elm.menu.{txt,html,json}");
