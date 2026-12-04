import { createHmac, timingSafeEqual } from "node:crypto";
import type { PaymentsAdapter } from "../types.ts";
import { requireEnv } from "../util.ts";

/** Local pay page served by this app. "Paying" posts a fake webhook through the same code path. */
export function createMockPayments(): PaymentsAdapter {
  return {
    name: "mock",
    async createPayLink(order, baseUrl) {
      return { url: `${baseUrl}/pay/${order.id}`, ref: `mockpay_${order.id}` };
    },
    parseWebhook(rawBody) {
      const e = JSON.parse(rawBody);
      return { eventId: String(e.id), orderId: e.type === "payment.completed" ? String(e.orderId) : null };
    },
  };
}

/** Stripe signature check (t=..., v1=HMAC-SHA256 of "t.body"), as documented by Stripe. */
export function verifyStripeSignature(rawBody: string, header: string, secret: string, toleranceSec = 300, now = Date.now()) {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=") as [string, string]));
  const t = Number(parts.t);
  if (!t || !parts.v1) throw new Error("bad signature header");
  if (Math.abs(now / 1000 - t) > toleranceSec) throw new Error("signature too old");
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  const a = Buffer.from(expected), b = Buffer.from(parts.v1);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error("signature mismatch");
}

/** Stripe Checkout pay link. Same idempotency + webhook pattern as stripe-donate-poc; not exercised live here. */
export function createStripePayments(env: Record<string, string | undefined>): PaymentsAdapter {
  requireEnv(env, ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"], "stripe payments");
  return {
    name: "stripe",
    async createPayLink(order, baseUrl) {
      const form = new URLSearchParams({
        mode: "payment",
        success_url: `${baseUrl}/pay/${order.id}?done=1`,
        "metadata[order_id]": order.id,
        "line_items[0][quantity]": "1",
        "line_items[0][price_data][currency]": "usd",
        "line_items[0][price_data][unit_amount]": String(order.subtotal),
        "line_items[0][price_data][product_data][name]": `Order #${order.id}`,
      });
      const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
        method: "POST",
        headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "idempotency-key": `pay_${order.idempotencyKey}` },
        body: form,
      });
      const body: any = await res.json();
      if (!res.ok) throw new Error(`Stripe HTTP ${res.status}`);
      return { url: body.url, ref: body.id };
    },
    parseWebhook(rawBody, headers) {
      verifyStripeSignature(rawBody, String(headers["stripe-signature"] ?? ""), env.STRIPE_WEBHOOK_SECRET!);
      const e = JSON.parse(rawBody);
      const paid = e.type === "checkout.session.completed";
      return { eventId: e.id, orderId: paid ? e.data.object.metadata?.order_id ?? null : null };
    },
  };
}
