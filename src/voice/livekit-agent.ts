// LiveKit Agents (Node) agent definition. Its tools are the shared tool layer in src/tools.ts,
// reached through a backend function (in-process for tests, HTTP for the worker).
import { llm, voice } from "@livekit/agents";
import { TOOL_SPECS } from "../tools.ts";

export type ToolBackend = (name: string, args: unknown) => Promise<unknown>;

export function buildLiveKitAgent(instructions: string, backend: ToolBackend, specs: Record<string, { description: string; schema: any }> = TOOL_SPECS) {
  const tools = Object.fromEntries(
    Object.entries(specs).map(([name, spec]) => [
      name,
      llm.tool({ description: spec.description, parameters: spec.schema as any, execute: async (args: unknown) => JSON.stringify(await backend(name, args)) }),
    ]),
  );
  return new voice.Agent({ instructions, tools });
}

/**
 * LiveKit as transport only: the turn goes to the Open Line core (/api/calls/:id/say), which runs the same
 * orchestrator the evals score (model or local rules, read-back, commit guard), and LiveKit speaks the reply.
 */
export class CoreBrainAgent extends voice.Agent {
  #say: (text: string) => Promise<string>;
  constructor(say: (text: string) => Promise<string>) {
    super({ instructions: "Replies come from the Open Line core orchestrator." });
    this.#say = say;
  }
  override async llmNode(chatCtx: llm.ChatContext): Promise<ReadableStream<string>> {
    const last = [...chatCtx.items].reverse().find((i: any) => i.type === "message" && i.role === "user") as any;
    const reply = await this.#say(last?.textContent ?? "");
    return new ReadableStream<string>({ start(c) { c.enqueue(reply); c.close(); } });
  }
}
