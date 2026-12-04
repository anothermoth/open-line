import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FIXTURE } from "../src/app.ts";
import { toolSpecs } from "../src/tools.ts";
import { declarations } from "../src/voice/gemini-live.ts";
import { compare } from "../src/costs.ts";

test("Gemini Live gets one function declaration per shared tool, with plain JSON schemas", () => {
  const specs = toolSpecs(JSON.parse(readFileSync(FIXTURE, "utf8")));
  const decls = declarations(specs) as any[];
  assert.deepEqual(decls.map((d) => d.name).sort(), Object.keys(specs).sort());
  for (const d of decls) {
    assert.ok(d.description, d.name);
    if (d.parametersJsonSchema) { assert.equal(d.parametersJsonSchema.$schema, undefined); assert.equal(d.parametersJsonSchema.type, "object"); }
  }
  const add = decls.find((d) => d.name === "add_item");
  assert.ok(add.parametersJsonSchema.properties.itemId.enum.includes("garlic-knots"), "add_item takes a menu itemId enum");
});

test("unit economics: per-minute rates include inbound telephony; monthly totals include a US local number and hosting", () => {
  const r = compare(1000);
  const line = r.lines.find((l) => l.item.startsWith("Gemini Live audio"))!;
  assert.equal(line.gemini, 23);
  assert.equal(r.lines.find((l) => l.item.startsWith("Telephony"))!.local, 4.55);
  assert.equal(r.perMinute.gemini, 0.0264);
  assert.equal(r.perMinute.local, 0.0034);
  assert.equal(r.totals.local, 14.55);
  assert.equal(r.totals.gemini, 37.55);
  const r150 = compare(150);
  assert.equal(r150.totals.local, 11.66);
  assert.equal(r150.totals.gemini, 15.11);
});
