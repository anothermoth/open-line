import type { SmsAdapter } from "../types.ts";
import { requireEnv } from "../util.ts";

export type Outbox = { to: string; body: string; at: string }[];

/** Writes texts to an outbox the dashboard shows as the guest's phone. Nothing is sent. */
export function createMockSms(outbox: Outbox): SmsAdapter {
  return {
    name: "mock",
    async send(to, body) {
      outbox.push({ to, body, at: new Date().toISOString() });
      return { ref: `mocksms_${outbox.length}` };
    },
  };
}

/** Twilio Messages API. Written from public docs; not exercised in phase 1. */
export function createTwilioSms(env: Record<string, string | undefined>): SmsAdapter {
  requireEnv(env, ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM"], "twilio SMS");
  return {
    name: "twilio",
    async send(to, body) {
      const sid = env.TWILIO_ACCOUNT_SID!;
      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
        method: "POST",
        headers: { authorization: "Basic " + Buffer.from(`${sid}:${env.TWILIO_AUTH_TOKEN}`).toString("base64") },
        body: new URLSearchParams({ To: to, From: env.TWILIO_FROM!, Body: body }),
      });
      const json: any = await res.json();
      if (!res.ok) throw new Error(`Twilio HTTP ${res.status}`);
      return { ref: json.sid };
    },
  };
}
