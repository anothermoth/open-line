// Canonical schemas. Every adapter translates to/from these; nothing else speaks a vendor format.

export type Choice = { id: string; name: string; price: number }; // cents
export type OptionGroup = { id: string; name: string; min: number; max: number; choices: Choice[] };
export type MenuItem = { id: string; name: string; category: string; price: number; groups: OptionGroup[]; available: boolean };
export type Menu = {
  restaurant: { name: string; phone: string; hours: string[] };
  currency: "USD";
  items: MenuItem[];
};

export type CartLine = { itemId: string; qty: number; choiceIds: string[] };
export type PricedLine = { itemId: string; name: string; qty: number; unitPrice: number; choices: Choice[]; total: number };

export type Order = {
  id: string;
  idempotencyKey: string;
  source: "voice" | "web";
  callId?: string;
  guestPhone: string;
  lines: PricedLine[];
  subtotal: number;
  status: "unpaid" | "paid";
  pos: { adapter: string; ref: string };
  payment?: { adapter: string; url: string; ref: string };
  createdAt: string;
};

export type Usage = { inputTokens: number; outputTokens: number; costUsd: number };

// ---- Adapter interfaces ----

export interface LlmAdapter {
  name: string;
  /** Menu text (from a page or a PDF) -> canonical menu. */
  extractMenu(text: string): Promise<{ menu: Menu; usage: Usage }>;
  /**
   * Optional model-driven turn: the model calls the shared tools and writes the reply.
   * Adapters without it (the offline "local" one) use the deterministic rules in local-agent.ts.
   */
  runTurn?(input: { system: string; history: any[]; text: string; tools: Record<string, (args: any) => Promise<any>>; specs?: Record<string, { description: string; schema: any }> }): Promise<{ text: string; usage: Usage }>;
}

export interface PosAdapter {
  name: string;
  /** Must be idempotent on order.idempotencyKey. */
  submitOrder(order: Order): Promise<{ ref: string; duplicate: boolean; payload: unknown; ticket: string }>;
}

export interface PaymentsAdapter {
  name: string;
  createPayLink(order: Order, baseUrl: string): Promise<{ url: string; ref: string }>;
  /** Verify and parse a provider webhook. Returns the paid order id, or null for events we ignore. */
  parseWebhook(rawBody: string, headers: Record<string, string | string[] | undefined>): { eventId: string; orderId: string | null };
}

export interface SmsAdapter {
  name: string;
  send(to: string, body: string): Promise<{ ref: string }>;
}

export type CallHandler = {
  startCall(from: string): Promise<{ callId: string; reply: string }>;
  onUtterance(callId: string, text: string): Promise<{ reply: string; ended: boolean }>;
};
export interface VoiceAdapter {
  name: string;
  /** Wire inbound calls to the handler. The local sim is driven by the dashboard over HTTP instead. */
  start(handler: CallHandler): Promise<void>;
}
