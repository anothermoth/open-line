// Conversation loop on the Vercel AI SDK: the model calls the shared tools, the SDK runs the loop.
import { generateText, stepCountIs, tool, type LanguageModel } from "ai";
import { TOOL_SPECS } from "../tools.ts";
import type { Usage } from "../types.ts";

export function createAiSdkTurn(model: LanguageModel, price = { inPerM: 0, outPerM: 0 }) {
  return async function runTurn(input: { system: string; history: any[]; text: string; tools: Record<string, (a: any) => Promise<any>>; specs?: Record<string, { description: string; schema: any }> }) {
    const tools = Object.fromEntries(
      Object.entries(input.specs ?? TOOL_SPECS).map(([name, spec]) => [name, tool({ description: spec.description, inputSchema: spec.schema as any, execute: (args: any) => input.tools[name](args) })]),
    );
    input.history.push({ role: "user", content: input.text });
    const r = await generateText({ model, system: input.system, messages: input.history, tools, stopWhen: stepCountIs(6), temperature: 0, maxOutputTokens: 200,
      abortSignal: AbortSignal.timeout(Number(process.env.LLM_TURN_TIMEOUT_MS ?? 60_000)) }); // a stuck model falls back, not the caller
    input.history.push(...r.response.messages);
    const inTok = r.totalUsage?.inputTokens ?? 0, outTok = r.totalUsage?.outputTokens ?? 0;
    const usage: Usage = { inputTokens: inTok, outputTokens: outTok, costUsd: (inTok * price.inPerM + outTok * price.outPerM) / 1e6 };
    return { text: r.text, usage };
  };
}
