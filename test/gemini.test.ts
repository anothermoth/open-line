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

test("unit economics: Gemini Live is $0.023/min (both directions billed); local speech is $0/min plus hosting", () => {
  const r = compare(1000);
  const line = r.lines.find((l) => l.item.startsWith("Gemini Live audio"))!;
  assert.equal(line.gemini, 23);
  assert.equal(r.perMinute.gemini, 0.023);
  assert.equal(r.perMinute.local, 0);
  assert.equal(r.totals.local, 10);
  assert.equal(r.totals.gemini, 33);
  const r150 = compare(150);
  assert.equal(r150.totals.local, 10);
  assert.equal(r150.totals.gemini, 13.45);
});
