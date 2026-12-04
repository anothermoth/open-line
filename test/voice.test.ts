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

async function liveApp(llm?: LlmAdapter) {
  const dataDir = mkdtempSync(join(tmpdir(), "oc-v-"));
  const app = createApp({ dataDir, llm });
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
  assert.match((await app.handler.onUtterance(callId, "that's all")).reply, /\$24\.00 for pickup\. Is that right/);
  assert.match((await app.handler.onUtterance(callId, "yes")).reply, /Order #1001, \$24\.00/);
  const turns = app.calls.get(callId)!.turns;
  assert.deepEqual(turns.map((t) => t.planner), ["ai-sdk-mock", "ai-sdk-mock", "ai-sdk-mock", "commit-guard"]);
  assert.equal(turns[0].toolCalls[0].result.status, "needs_choice");

  const broken: LlmAdapter = { name: "broken", extractMenu: async () => { throw new Error("n/a"); }, runTurn: async () => { throw new Error("LLM timeout"); } };
  const b = await liveApp(broken);
  const c = await b.app.handler.startCall("+1555");
  assert.match((await b.app.handler.onUtterance(c.callId, "a small margherita")).reply, /Got it: 12 inch Margherita/);
  assert.match(b.app.calls.get(c.callId)!.turns[0].planner, /broken -> local \(LLM timeout\)/);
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
