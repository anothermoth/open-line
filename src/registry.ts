// The only place that maps config names to adapter implementations. Swapping a vendor is an env change.
import { createLocalLlm, createOpenAiCompatibleLlm } from "./adapters/llm.ts";
import { createMockSquare, createMockToast, createSquare, createToast, createClover } from "./adapters/pos.ts";
import { createMockPayments, createStripePayments } from "./adapters/payments.ts";
import { createMockSms, createTwilioSms, type Outbox } from "./adapters/sms.ts";
import { createLocalSimVoice, createLiveKitVoice } from "./adapters/voice.ts";

type Env = Record<string, string | undefined>;
type Ctx = { env: Env; dataDir: string; outbox: Outbox };

export const REGISTRY = {
  llm: { local: (c: Ctx) => createLocalLlm(), "openai-compatible": (c: Ctx) => createOpenAiCompatibleLlm(c.env) },
  pos: {
    "mock-square": (c: Ctx) => createMockSquare(c.dataDir),
    "mock-toast": (c: Ctx) => createMockToast(c.dataDir),
    square: (c: Ctx) => createSquare(c.env),
    toast: (c: Ctx) => createToast(),
    clover: (c: Ctx) => createClover(),
  },
  payments: { mock: (c: Ctx) => createMockPayments(), stripe: (c: Ctx) => createStripePayments(c.env) },
  sms: { mock: (c: Ctx) => createMockSms(c.outbox), twilio: (c: Ctx) => createTwilioSms(c.env) },
  voice: { "local-sim": (c: Ctx) => createLocalSimVoice(), livekit: (c: Ctx) => createLiveKitVoice(c.env) },
} as const;

export type Kind = keyof typeof REGISTRY;
export const DEFAULTS: Record<Kind, string> = { llm: "local", pos: "mock-square", payments: "mock", sms: "mock", voice: "local-sim" };
export const ENV_KEYS: Record<Kind, string> = { llm: "LLM_ADAPTER", pos: "POS_ADAPTER", payments: "PAYMENTS_ADAPTER", sms: "SMS_ADAPTER", voice: "VOICE_ADAPTER" };

export function build(kind: Kind, name: string, ctx: Ctx): any {
  const factory = (REGISTRY[kind] as Record<string, (c: Ctx) => unknown>)[name];
  if (!factory) throw new Error(`unknown ${kind} adapter "${name}". Options: ${Object.keys(REGISTRY[kind]).join(", ")}`);
  return factory(ctx);
}
