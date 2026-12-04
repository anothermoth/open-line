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
