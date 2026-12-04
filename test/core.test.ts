import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import { createApp, ROOT } from "../src/app.ts";
import { createMockSquare } from "../src/adapters/pos.ts";
import { verifyStripeSignature, createStripePayments } from "../src/adapters/payments.ts";

const fx = (f: string) => join(ROOT, "fixtures", f);
async function liveApp() {
  const dataDir = mkdtempSync(join(tmpdir(), "oc-"));
  const app = createApp({ dataDir, env: {} });
  await app.onboard(fx("ember-and-elm.menu.txt"));
  app.approve();
  return { app, dataDir };
}
async function order(app: Awaited<ReturnType<typeof liveApp>>["app"], ...says: string[]) {
  const { callId } = await app.handler.startCall("+15550100123");
  const replies = [];
  for (const t of says) replies.push((await app.handler.onUtterance(callId, t)).reply);
  return replies;
}

test("onboarding: text, HTML and PDF menus become the same canonical menu, with review warnings", async () => {
  const app = createApp({ dataDir: mkdtempSync(join(tmpdir(), "oc-")) });
  const fixture = JSON.parse(readFileSync(fx("ember-and-elm.menu.json"), "utf8"));
  for (const f of ["ember-and-elm.menu.txt", "ember-and-elm.menu.html", "ember-and-elm.menu.pdf"]) {
    const d = await app.onboard(fx(f));
    assert.equal(d.via, "local", f);
    assert.deepEqual(d.menu, fixture, f);
    assert.equal(d.usage.costUsd, 0);
  }
  const d = await app.onboard(fx("ember-and-elm.menu.pdf"));
  const marg = d.menu.items.find((i) => i.id === "margherita")!;
  assert.equal(marg.price, 1500);
  assert.deepEqual(marg.groups.map((g) => g.choices.length), [2, 4]);
  assert.ok(d.warnings.some((w) => w.includes("Truffle Pie")), "flags the $185 outlier for a human");
  await assert.rejects(app.handler.startCall("x"), /approved menu/); // not live until approved
});

test("onboarding: unreadable source falls back to the offline fixture", async () => {
  const app = createApp({ dataDir: mkdtempSync(join(tmpdir(), "oc-")) });
  const d = await app.onboard("/nope/menu.pdf");
  assert.equal(d.via, "offline-fixture");
  assert.equal(d.menu.items.length, 16);
  assert.match(d.warnings[0], /offline fixture/);
});

test("voice order -> POS ticket, priced from the live menu, idempotent on resubmit", async () => {
  const { app, dataDir } = await liveApp();
  const r = await order(app, "A large margherita with pepperoni and a tiramisu", "Place the order", "Yes", "Place that again");
  assert.match(r[0], /Sure, a large Margherita with pepperoni and a Tiramisu\. Anything else\?/);
  assert.match(r[1], /So that's a large Margherita with pepperoni and a Tiramisu, thirty-one fifty\. Sound right\?/); // read-back before submit: 15.00 + 6.00 + 2.00 + 8.50
  assert.match(r[2], /You're all set! That's order ten oh-one, thirty-one fifty\./);
  assert.match(r[3], /already in/);
  assert.equal(app.state().orders.length, 1);
  assert.equal(readdirSync(join(dataDir, "pos", "mock-square")).length, 1);
  assert.match(app.state().tickets["1001"].ticket, /Margherita\n\s+16 inch, Pepperoni/);
});

test("concurrent duplicate submits create one order", async () => {
  const { app } = await liveApp();
  const lines = [{ itemId: "tiramisu", qty: 2, choiceIds: [] }];
  const [a, b] = await Promise.all([app.submitOrder("k1", lines, "+1555"), app.submitOrder("k1", lines, "+1555")]);
  assert.equal(a.order.id, b.order.id);
  assert.equal([a.duplicate, b.duplicate].filter(Boolean).length, 1);
  assert.equal(app.state().orders.length, 1);
});

test("mock POS adapter is itself idempotent on the key", async () => {
  const { app } = await liveApp();
  await order(app, "tiramisu", "place the order", "yes");
  const o = app.state().orders[0];
  const pos = createMockSquare(mkdtempSync(join(tmpdir(), "oc-")));
  const first = await pos.submitOrder(o), second = await pos.submitOrder(o);
  assert.equal(first.duplicate, false); assert.equal(second.duplicate, true); assert.equal(first.ref, second.ref);
});

test("submit is refused without a read-back and a yes; model can't add what the caller didn't say", async () => {
  const { app } = await liveApp();
  const { callId } = await app.handler.startCall("+1555");
  await app.handler.onUtterance(callId, "a small margherita");
  const t = (n: string, a: object) => app.runTool(callId, n as any, a);
  assert.equal((await t("submit_order", {})).status, "confirm_first"); // no read-back yet
  assert.equal((await t("submit_order", {})).status, "confirm_first"); // read back, but no "yes" since
  assert.equal((await t("add_item", { itemId: "tiramisu" })).status, "not_stated");
  assert.equal((await t("add_item", { itemId: "margherita", choiceIds: ["12-inch", "burrata"] })).status, "not_stated");
  assert.equal((await t("add_item", { itemId: "calzone" })).status, "not_on_menu");
  assert.equal(app.state().orders.length, 0);
});

test("agent asks for a required size, answers hours, rejects a missing required size, hands off", async () => {
  const { app } = await liveApp();
  const r = await order(app, "two hot honey pepperoni", "small", "what are your hours", "place the order");
  assert.match(r[0], /What size for the Hot Honey Pepperoni, small or large\?/);
  assert.match(r[1], /Sure, two small Hot Honey Pepperoni/);
  assert.match(r[2], /Tuesday through Thursday, eleven to nine/);
  assert.match(r[3], /thirty-six dollars/);
  const h = await order(app, "0");
  assert.match(h[0], /connecting you/);
  await assert.rejects(app.submitOrder("bad", [{ itemId: "margherita", qty: 1, choiceIds: [] }], "+1"), /Size needs 1-1/);
});

test("pay link: order texts a link, payment webhook marks paid once", async () => {
  const { app } = await liveApp();
  await order(app, "tiramisu", "place the order", "yes");
  const o = app.state().orders[0];
  assert.equal(o.payment!.url, "http://localhost:8787/pay/1001");
  const sms = app.state().outbox[0];
  assert.equal(sms.to, "+15550100123");
  assert.ok(sms.body.includes(o.payment!.url));
  assert.equal((await app.simulatePayment("1001")).duplicate, false);
  assert.equal((await app.simulatePayment("1001")).duplicate, true);
  assert.equal(app.state().orders[0].status, "paid");
});

test("adapter swap: same flow, different POS payload, chosen by config", async () => {
  const { app, dataDir } = await liveApp();
  await order(app, "large margherita", "place the order", "yes");
  app.setAdapter("pos", "mock-toast");
  await order(app, "large margherita", "place the order", "yes");
  const [sq, tst] = app.state().orders.slice().reverse();
  assert.equal(sq.pos.adapter, "mock-square"); assert.equal(tst.pos.adapter, "mock-toast");
  assert.ok((app.state().tickets[sq.id].payload as any).order.line_items);
  assert.equal((app.state().tickets[tst.id].payload as any).checks[0].selections[0].displayName, "Margherita");
  assert.equal(readdirSync(join(dataDir, "pos", "mock-toast")).length, 1);
  // env picks the default too
  const viaEnv = createApp({ dataDir: mkdtempSync(join(tmpdir(), "oc-")), env: { POS_ADAPTER: "mock-toast" } });
  assert.equal(viaEnv.selected.pos, "mock-toast");
});

test("real adapters fail fast without credentials and leave the current one in place", async () => {
  const { app } = await liveApp();
  assert.throws(() => app.setAdapter("pos", "square"), /SQUARE_ACCESS_TOKEN/);
  assert.throws(() => app.setAdapter("payments", "stripe"), /STRIPE_SECRET_KEY/);
  assert.throws(() => app.setAdapter("voice", "livekit"), /LIVEKIT_URL/);
  assert.throws(() => app.setAdapter("pos", "nope"), /unknown pos adapter/);
  assert.equal(app.selected.pos, "mock-square");
});

test("stripe webhook signature check (offline)", () => {
  const body = JSON.stringify({ id: "evt_1", type: "checkout.session.completed", data: { object: { metadata: { order_id: "1001" } } } });
  const t = Math.floor(Date.now() / 1000);
  const sig = `t=${t},v1=${createHmac("sha256", "whsec_test").update(`${t}.${body}`).digest("hex")}`;
  const stripe = createStripePayments({ STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_test" });
  assert.deepEqual(stripe.parseWebhook(body, { "stripe-signature": sig }), { eventId: "evt_1", orderId: "1001" });
  assert.throws(() => verifyStripeSignature(body + "x", sig, "whsec_test"), /mismatch/);
});

test("Spanish: whisper's spellings of dishes still resolve (margarita, tiranisu, pepperon)", async () => {
  const { app } = await liveApp();
  const { callId } = await app.handler.startCall("+1555");
  const r = await app.handler.onUtterance(callId, "Hola, quisiera una margarita grande con pepperon y un tiranisu, por favor.");
  assert.match(r.reply, /Perfecto, una Margherita grande con pepperoni y un Tiramisu/);
});
