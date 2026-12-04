import { createHash } from "node:crypto";
export const slug = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
export const money = (c: number) => `$${(c / 100).toFixed(2)}`;
export const hash = (s: string, n = 10) => createHash("sha256").update(s).digest("hex").slice(0, n);
export const ZERO_USAGE = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
export function requireEnv(env: Record<string, string | undefined>, keys: string[], who: string) {
  const missing = keys.filter((k) => !env[k]);
  if (missing.length) throw new Error(`${who} adapter needs ${missing.join(", ")} (set in .env). Use the mock adapter to run offline.`);
}

/** Base URL of the core app. OPEN_LINE_URL, or a previous env alias if that is the one already set. */
export function coreUrl(env: Record<string, string | undefined> = process.env, fallback = "http://localhost:8787") {
  return env.OPEN_LINE_URL || env[["OWN", "ER_CLONE_URL"].join("")] || fallback;
}
