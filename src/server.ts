import { costsPayload } from "./costs.ts";
import { createServer, type IncomingMessage } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { join, normalize } from "node:path";
import { createApp, ROOT } from "./app.ts";
import { money } from "./util.ts";
import { detectLang } from "./lang.ts";

const PORT = Number(process.env.PORT ?? 8787);
const app = createApp({ dataDir: process.env.DATA_DIR ?? join(ROOT, "data"), env: process.env, baseUrl: process.env.BASE_URL ?? `http://localhost:${PORT}` });
await app.adapters.voice.start(app.handler);
const costs = JSON.stringify(costsPayload());

const body = (req: IncomingMessage) => new Promise<string>((ok) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => ok(b)); });
const TYPES: Record<string, string> = { html: "text/html; charset=utf-8", txt: "text/plain; charset=utf-8", json: "application/json", pdf: "application/pdf" };
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  const p = url.pathname;
  const json = (code: number, data: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
  try {
    if (req.method === "GET" && p === "/healthz") return json(200, { ok: true, adapters: app.selected });
    if (req.method === "GET" && p === "/") { res.writeHead(200, { "content-type": TYPES.html }); return res.end(readFileSync(join(ROOT, "public/index.html"))); }
    if (req.method === "GET" && p.startsWith("/fixtures/")) {
      const f = normalize(join(ROOT, p));
      if (!f.startsWith(join(ROOT, "fixtures")) || !existsSync(f)) return json(404, { error: "not found" });
      res.writeHead(200, { "content-type": TYPES[f.split(".").pop()!] ?? "application/octet-stream" });
      return res.end(readFileSync(f));
    }
    if (req.method === "GET" && p === "/api/state") return json(200, app.state());
    if (req.method === "GET" && p === "/api/costs") { res.writeHead(200, { "content-type": TYPES.json }); return res.end(costs); }
    if (req.method === "POST" && p === "/api/onboarding") return json(200, await app.onboard(JSON.parse(await body(req)).source));
    if (req.method === "POST" && p === "/api/onboarding/approve") return json(200, app.approve());
    if (req.method === "POST" && p === "/api/config") { const { kind, name } = JSON.parse(await body(req)); return json(200, app.setAdapter(kind, name)); }
    if (req.method === "POST" && p === "/api/calls") return json(200, await app.handler.startCall(JSON.parse(await body(req)).from ?? "+15550100123"));
    let m = p.match(/^\/api\/calls\/([\w-]+)\/say$/);
    if (req.method === "POST" && m) return json(200, await app.handler.onUtterance(m[1], JSON.parse(await body(req)).text));
    m = p.match(/^\/api\/calls\/([\w-]+)\/tools\/(\w+)$/);
    if (req.method === "POST" && m) return json(200, await app.runTool(m[1], m[2] as any, JSON.parse((await body(req)) || "{}")));
    m = p.match(/^\/api\/calls\/([\w-]+)\/(metrics|transcript)$/);
    if (req.method === "POST" && m) {
      const call = app.calls.get(m[1]);
      if (!call) return json(404, { error: "unknown call" });
      const data = JSON.parse(await body(req));
      if (m[2] === "metrics") (call.metrics ??= []).push(data);
      else { // caller lines from an audio-to-audio model (Gemini Live): the tools' spoken wording follows the caller's language
        call.transcript.push(data);
        const lang = data.who === "guest" && typeof data.text === "string" ? detectLang(data.text) : null; if (lang) call.lang = lang;
      }
      return json(200, { ok: true });
    }
    if (req.method === "GET" && p === "/api/metrics") return json(200, app.metrics());
    if (req.method === "POST" && p === "/api/menu/availability") { const { itemId, available } = JSON.parse(await body(req)); app.setAvailability(itemId, !!available); return json(200, { ok: true }); }
    if (req.method === "POST" && p === "/api/webhooks/payments") return json(200, await app.handlePaymentWebhook(await body(req), req.headers));
    m = p.match(/^\/api\/pay\/(\d+)\/complete$/);
    if (req.method === "POST" && m) {
      if (app.selected.payments !== "mock") return json(400, { error: "simulated payment is only for the mock payments adapter" });
      return json(200, await app.simulatePayment(m[1]));
    }
    m = p.match(/^\/pay\/(\d+)$/);
    if (req.method === "GET" && m) {
      const o = app.state().orders.find((x) => x.id === m![1]);
      if (!o) return json(404, { error: "no such order" });
      res.writeHead(200, { "content-type": TYPES.html });
      return res.end(`<!doctype html><meta name=viewport content="width=device-width"><body style="font-family:system-ui;max-width:420px;margin:2rem auto">
<h2>Pay for order #${o.id}</h2><p>${o.lines.map((l) => esc(`${l.qty} x ${l.name}`)).join("<br>")}</p><p><b>${money(o.subtotal)}</b> · status <b id=s>${o.status}</b></p>
<p style="color:#666">Mock payment page (no card, no network). With PAYMENTS_ADAPTER=stripe this link is a Stripe Checkout URL instead.</p>
<button onclick="fetch('/api/pay/${o.id}/complete',{method:'POST'}).then(()=>document.getElementById('s').textContent='paid')">Pay ${money(o.subtotal)} (simulated)</button></body>`);
    }
    json(404, { error: "not found" });
  } catch (err) {
    json(400, { error: (err as Error).message });
  }
}).listen(PORT, () => console.log(`owner-clone on http://localhost:${PORT}  adapters=${JSON.stringify(app.selected)}`));
