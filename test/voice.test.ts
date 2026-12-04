import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeLogger, voice } from "@livekit/agents";
import { MockLanguageModelV4 } from "ai/test";
import { createApp, FIXTURE } from "../src/app.ts";
import { buildLiveKitAgent } from "../src/voice/livekit-agent.ts";
import { systemPrompt } from "../src/local-agent.ts";
import { runEvals } from "../src/evals.ts";
import type { LlmAdapter } from "../src/types.ts";
import { createAiSdkTurn } from "../src/adapters/ai-sdk.ts";

initializeLogger({ pretty: false, level: "warn" });

async function liveApp(llm?: LlmAdapter, env: Record<string, string> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "oc-v-"));
  const app = createApp({ dataDir, llm, env });
  await app.onboard(FIXTURE.replace(/\.json$/, ".txt"));
  app.approve();
  return { app, dataDir };
}

test("LiveKit Agents session (real framework, scripted FakeLLM) drives the shared tools to a POS ticket", async () => {
  const { app, dataDir } = await liveApp();
  const { callId } = await app.handler.startCall("+15550100123");
  const agent = buildLiveKitAgent(systemPrompt(app.state().menu!), (n, a) => app.runTool(callId, n as any, a));
  const fake = new voice.testing.FakeLLM([
    { input: "A large margherita please", toolCalls: [{ name: "add_item", args: { itemId: "margherita", qty: 1, choiceIds: ["16-inch"] } }] },
    { input: "That's all", toolCalls: [{ name: "confirm_order", args: {} }] },
    { input: "Yes", toolCalls: [{ name: "submit_order", args: {} }] },
    { input: "Place it again", toolCalls: [{ name: "submit_order", args: {} }] },
  ]);
  const session = new voice.AgentSession({ llm: fake });
  await session.start({ agent });
  for (const t of ["A large margherita please", "That's all", "Yes", "Place it again"]) {
    app.calls.get(callId)!.transcript.push({ who: "guest", text: t }); // the worker posts caller text here
    await session.run({ userInput: t }).wait();
  }
  await session.close();
  const tools = app.calls.get(callId)!.turns.flatMap((t) => t.toolCalls.map((c) => `${c.name}:${c.result.status}`));
  assert.deepEqual(tools, ["add_item:added", "confirm_order:read_back", "submit_order:submitted", "submit_order:already_submitted"]);
  assert.equal(app.state().orders.length, 1);
  assert.equal(app.state().orders[0].subtotal, 2100);
  assert.equal(readdirSync(join(dataDir, "pos", "mock-square")).length, 1);
});

// A scripted model for the Vercel AI SDK loop: each call returns the next step.
function scriptedModel(steps: Array<{ tool?: [string, object]; text?: string }>) {
  let i = 0;
  const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
  return new MockLanguageModelV4({
    doGenerate: async () => {
      const s = steps[i++] ?? { text: "Okay." };
      return s.tool
        ? { content: [{ type: "tool-call", toolCallId: `t${i}`, toolName: s.tool[0], input: JSON.stringify(s.tool[1]) }], finishReason: { unified: "tool-calls", raw: undefined }, usage, warnings: [] }
        : { content: [{ type: "text", text: s.text! }], finishReason: { unified: "stop", raw: undefined }, usage, warnings: [] };
    },
  } as any);
}

test("Vercel AI SDK loop: model tool calls run the shared tools; failures fall back to local rules", async () => {
  const model = scriptedModel([
    { tool: ["add_item", { itemId: "hot-honey-pepperoni", qty: 1 }] }, // missing size -> needs_choice
    { text: "What size, 12 or 16 inch?" },
    { tool: ["add_item", { itemId: "hot-honey-pepperoni", qty: 1, choiceIds: ["16-inch"] }] },
    { text: "Got it. Anything else?" },
    { tool: ["confirm_order", {}] },
    { text: "" }, // model says nothing: reply comes from the tool result (the read-back)
  ]);
  const llm: LlmAdapter = { name: "ai-sdk-mock", extractMenu: async () => { throw new Error("n/a"); }, runTurn: createAiSdkTurn(model) };
  const { app } = await liveApp(llm);
  const { callId } = await app.handler.startCall("+15550100123");
  assert.equal((await app.handler.onUtterance(callId, "a hot honey pepperoni")).reply, "What size, 12 or 16 inch?");
  await app.handler.onUtterance(callId, "large");
  assert.match((await app.handler.onUtterance(callId, "that's all")).reply, /twenty-four dollars\. Sound right\?/);
  assert.match((await app.handler.onUtterance(callId, "yes")).reply, /order ten oh-one, twenty-four dollars/);
  const turns = app.calls.get(callId)!.turns;
  assert.deepEqual(turns.map((t) => t.planner), ["ai-sdk-mock", "ai-sdk-mock", "ai-sdk-mock", "commit-guard"]);
  assert.equal(turns[0].toolCalls[0].result.status, "needs_choice");

  const broken: LlmAdapter = { name: "broken", extractMenu: async () => { throw new Error("n/a"); }, runTurn: async () => { throw new Error("LLM timeout"); } };
  const b = await liveApp(broken);
  const c = await b.app.handler.startCall("+1555");
  assert.match((await b.app.handler.onUtterance(c.callId, "a small margherita")).reply, /Sure, a small Margherita/);
  assert.match(b.app.calls.get(c.callId)!.turns[0].planner, /broken -> rules \(model error: LLM timeout\)/);
});

// --- Model failure -> the rules planner takes over mid-call and still finishes the order ---
const scripted = (name: string, turns: Array<(tools: Record<string, (a: any) => Promise<any>>) => Promise<string>>): LlmAdapter => {
  let i = 0;
  return { name, extractMenu: async () => { throw new Error("n/a"); }, runTurn: async ({ tools }) => ({ text: await turns[Math.min(i++, turns.length - 1)](tools), usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } }) };
};
async function callWith(llm: LlmAdapter, said: string[], env: Record<string, string> = {}) {
  const { app } = await liveApp(llm, env);
  const { callId } = await app.handler.startCall("+15550100123");
  const replies: string[] = [];
  for (const t of said) replies.push((await app.handler.onUtterance(callId, t)).reply);
  return { app, call: app.calls.get(callId)!, replies };
}
const FLOW = ["a large margherita with pepperoni", "that's all", "yes"];

test("fallback: model claims the order is placed when nothing was submitted -> rules take over, order still placed", async () => {
  const liar = scripted("liar", [async (t) => { await t.add_item({ itemId: "margherita", choiceIds: ["16-inch", "pepperoni"] }); return "Great, your order is on its way!"; }]);
  const { app, call, replies } = await callWith(liar, FLOW);
  assert.match(call.turns[0].planner, /liar -> rules \(claimed the order was placed/);
  assert.equal(call.turns[0].handoff?.to, "rules");
  assert.equal(call.fallback?.atTurn, 1);
  assert.match(replies[0], /Sure, a large Margherita with pepperoni\./); // the model's add was rolled back, not doubled
  assert.equal(call.turns[1].planner, "rules (fallback)"); // sticky for the rest of the call
  assert.match(replies[2], /order ten oh-one, twenty-three dollars/);
  assert.equal(app.state().orders.length, 1);
  assert.equal(app.state().orders[0].lines.length, 1);
});

test("fallback: empty reply, empty-cart claim, or N rejected tool calls each trigger the handoff", async () => {
  const empty = await callWith(scripted("mute", [async () => ""]), FLOW);
  assert.match(empty.call.turns[0].handoff!.reason, /empty reply/);
  assert.equal(empty.app.state().orders.length, 1);

  const wrong = await callWith(scripted("wrong", [async (t) => { await t.add_item({ itemId: "margherita", choiceIds: ["16-inch", "pepperoni"] }); return "Your cart is empty right now."; }]), FLOW);
  assert.match(wrong.call.turns[0].handoff!.reason, /claimed the cart was empty with 1 item/);
  assert.equal(wrong.app.state().orders.length, 1);

  // The server refuses each of these (not what the caller said); at N=2 the second refusal hands off.
  const bad = scripted("fumbler", [async (t) => { await t.add_item({ itemId: "tiramisu" }); await t.add_item({ itemId: "wild-mushroom", choiceIds: ["16-inch"] }); return "Added."; }]);
  const rej = await callWith(bad, FLOW, { FALLBACK_REJECTS: "2" });
  assert.match(rej.call.turns[0].handoff!.reason, /server rejected 2 of the model's tool calls/);
  assert.equal(rej.app.state().orders.length, 1);
  assert.equal(rej.app.state().orders[0].lines[0].itemId, "margherita");
});

test("fallback: a stalled model (turn timeout) hands off; FALLBACK=off keeps the old per-turn behavior", async () => {
  process.env.LLM_TURN_TIMEOUT_MS = "50";
  try {
    const slow: LlmAdapter = { name: "slow", extractMenu: async () => { throw new Error("n/a"); }, runTurn: createAiSdkTurn(new MockLanguageModelV4({ doGenerate: ({ abortSignal }: any) => new Promise((_, rej) => abortSignal?.addEventListener("abort", () => rej(abortSignal.reason))) } as any)) };
    const r = await callWith(slow, FLOW);
    assert.match(r.call.turns[0].handoff!.reason, /stalled past 50 ms/);
    assert.equal(r.app.state().orders.length, 1);
  } finally { delete process.env.LLM_TURN_TIMEOUT_MS; }
  const off = await callWith(scripted("liar", [async () => "Your order is on its way!"]), FLOW, { FALLBACK: "off" });
  assert.equal(off.call.fallback, undefined);
  assert.equal(off.app.state().orders.length, 0);
});

test("fallback: a model that answers a Spanish caller in English is handed off, and the rules finish in Spanish", async () => {
  const eng = scripted("english", [async () => "Sure, what size would you like?"]);
  const r = await callWith(eng, ["Quisiera una margherita grande con pepperoni", "Eso es todo", "Sí, correcto"]);
  assert.match(r.call.turns[0].handoff!.reason, /English to a Spanish caller/);
  assert.match(r.replies[0], /Perfecto, una Margherita grande con pepperoni/);
  assert.match(r.replies[2], /pedido mil uno/);
});

test("eval harness: all scenarios pass with the local planner, with latency recorded", async () => {
  const rep = await runEvals();
  assert.equal(rep.summary.passed, rep.summary.scenarios, JSON.stringify(rep.results.filter((r) => !r.pass).map((r) => r.name)));
  assert.ok(rep.summary.scenarios >= 8 && rep.summary.turns > 15);
  assert.ok(rep.summary.latencyMs.total.p95 >= 0);
});

test("eval harness catches a bad agent", async () => {
  // A model that adds the wrong size and never transfers: should fail scenarios, not pass silently.
  const bad: LlmAdapter = { name: "bad", extractMenu: async () => { throw new Error("n/a"); }, runTurn: createAiSdkTurn(scriptedModel(Array(40).fill({ text: "Sure thing!" }))) };
  const rep = await runEvals({ llm: bad });
  assert.ok(rep.summary.passed < 3, `bad agent passed ${rep.summary.passed}`);
});

test("metrics: per-stage p50/p95 from turn traces", async () => {
  const { app } = await liveApp();
  const { callId } = await app.handler.startCall("+1555");
  await app.handler.onUtterance(callId, "a small margherita");
  await app.handler.onUtterance(callId, "place the order");
  await app.handler.onUtterance(callId, "yes");
  const m = app.metrics();
  const total = m.stages.find((s) => s.stage === "total")!;
  assert.equal(total.n, 3);
  assert.equal(m.stages.find((s) => s.stage === "stt")!.n, 0); // text sim: no STT stage
  assert.ok(m.recent[0].toolCalls.some((c: any) => c.name === "submit_order" && c.result.status === "submitted"));
});

test("filler: a slow core reply gets 'one sec' first; a fast one doesn't", async () => {
  const { CoreBrainAgent } = await import("../src/voice/livekit-agent.ts");
  const { llm } = await import("@livekit/agents");
  const read = async (agent: any, text: string) => {
    const ctx = llm.ChatContext.empty(); ctx.addMessage({ role: "user", content: text });
    const out: string[] = []; const r = (await agent.llmNode(ctx, [], {})).getReader();
    for (;;) { const { value, done } = await r.read(); if (done) break; out.push(value); }
    return out;
  };
  const slow = new CoreBrainAgent((t) => new Promise((r) => setTimeout(() => r("Sure, a large Margherita."), 150)), { fillerMs: 40 });
  assert.deepEqual(await read(slow, "a large margherita"), ["Mm-hm, one sec. ", "Sure, a large Margherita."]);
  assert.deepEqual(await read(slow, "quisiera una margherita grande"), ["Sí, un momento. ", "Sure, a large Margherita."]);
  const fast = new CoreBrainAgent(async () => "Sure.", { fillerMs: 40 });
  assert.deepEqual(await read(fast, "yes"), ["Sure."]);
});
