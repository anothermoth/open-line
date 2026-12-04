import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Order, PosAdapter } from "../types.ts";
import { hash, money, requireEnv } from "../util.ts";

export function kitchenTicket(order: Order, posName: string): string {
  const rows = order.lines.map((l) => `${l.qty} x ${l.name}${l.choices.length ? "\n     " + l.choices.map((c) => c.name).join(", ") : ""}`);
  return [`#${order.id}  ${order.source.toUpperCase()} PICKUP  via ${posName}`, ...rows, `Subtotal ${money(order.subtotal)}  ${order.status.toUpperCase()}`].join("\n");
}

/** Shared mock behaviour: an outbox folder per POS, idempotent on the order's key, like the real APIs. */
function mockPos(name: string, dataDir: string, translate: (o: Order) => unknown, refPrefix: string): PosAdapter {
  const dir = join(dataDir, "pos", name);
  mkdirSync(dir, { recursive: true });
  return {
    name,
    async submitOrder(order) {
      const file = join(dir, `${order.idempotencyKey}.json`);
      const ticket = kitchenTicket(order, name);
      if (existsSync(file)) {
        const prev = JSON.parse(readFileSync(file, "utf8"));
        return { ref: prev.ref, duplicate: true, payload: prev.payload, ticket };
      }
      const payload = translate(order);
      const ref = `${refPrefix}_${hash(order.idempotencyKey)}`;
      writeFileSync(file, JSON.stringify({ ref, payload, ticket }, null, 2));
      return { ref, duplicate: false, payload, ticket };
    },
  };
}

// Payload shapes are simplified approximations of each vendor's public order API, for showing the
// translation seam only. They are not validated against Square or Toast.
export const toSquareShape = (o: Order) => ({
  idempotency_key: o.idempotencyKey,
  order: {
    reference_id: o.id,
    source: { name: `voice-agent:${o.source}` },
    line_items: o.lines.map((l) => ({
      name: l.name,
      quantity: String(l.qty),
      base_price_money: { amount: l.unitPrice, currency: "USD" },
      modifiers: l.choices.map((c) => ({ name: c.name, base_price_money: { amount: c.price, currency: "USD" } })),
    })),
    fulfillments: [{ type: "PICKUP", pickup_details: { recipient: { phone_number: o.guestPhone } } }],
  },
});

export const toToastShape = (o: Order) => ({
  externalId: o.idempotencyKey,
  diningOption: "TAKE_OUT",
  customer: { phone: o.guestPhone },
  checks: [{
    selections: o.lines.map((l) => ({
      displayName: l.name,
      quantity: l.qty,
      price: l.unitPrice / 100,
      modifiers: l.choices.map((c) => ({ displayName: c.name, price: c.price / 100 })),
    })),
  }],
});

export const createMockSquare = (dataDir: string) => mockPos("mock-square", dataDir, toSquareShape, "sq");
export const createMockToast = (dataDir: string) => mockPos("mock-toast", dataDir, toToastShape, "tst");

/** Real Square Orders API (sandbox by default). Written from public docs; not exercised in phase 1. */
export function createSquare(env: Record<string, string | undefined>): PosAdapter {
  requireEnv(env, ["SQUARE_ACCESS_TOKEN", "SQUARE_LOCATION_ID"], "square POS");
  const base = env.SQUARE_ENV === "production" ? "https://connect.squareup.com" : "https://connect.squareupsandbox.com";
  return {
    name: "square",
    async submitOrder(order) {
      const payload: any = toSquareShape(order);
      payload.order.location_id = env.SQUARE_LOCATION_ID;
      const res = await fetch(`${base}/v2/orders`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.SQUARE_ACCESS_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body: any = await res.json();
      if (!res.ok) throw new Error(`Square HTTP ${res.status}`);
      return { ref: body.order.id, duplicate: false, payload, ticket: kitchenTicket(order, "square") };
    },
  };
}

/** Toast and Clover need partner/app approval for order writes. Interface slot only in phase 1. */
function notYet(name: string, why: string): PosAdapter {
  return { name, async submitOrder() { throw new Error(`${name} adapter not implemented yet: ${why}`); } };
}
export const createToast = () => notYet("toast", "Toast order writes require partner API access");
export const createClover = () => notYet("clover", "Clover order writes require an approved Clover app");
