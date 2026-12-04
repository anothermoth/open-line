// LiveKit Agents (Node) agent definition. Its tools are the shared tool layer in src/tools.ts,
// reached through a backend function (in-process for tests, HTTP for the worker).
import { llm, voice } from "@livekit/agents";
import { TOOL_SPECS } from "../tools.ts";
import { detectLang } from "../lang.ts";
import { FILLERS } from "./fillers.ts";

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
  #fillerMs: number;
  constructor(say: (text: string) => Promise<string>, opts: { fillerMs?: number } = {}) {
    super({ instructions: "Replies come from the Open Line core orchestrator." });
    this.#say = say;
    this.#fillerMs = opts.fillerMs ?? 400;
  }
  override async llmNode(chatCtx: llm.ChatContext): Promise<ReadableStream<string>> {
    const last = [...chatCtx.items].reverse().find((i: any) => i.type === "message" && i.role === "user") as any;
    const text = last?.textContent ?? "";
    const pending = this.#say(text);
    const fillerMs = this.#fillerMs;
    return new ReadableStream<string>({
      async start(c) {
        // Filler: if the core (a model, a slow tool) hasn't answered in ~400 ms, say a short acknowledgement first so
        // the line doesn't go dead. Fast turns (the rules planner answers in a few ms) never hear it.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const filler = fillerMs > 0 ? new Promise<"filler">((r) => { timer = setTimeout(() => r("filler"), fillerMs); }) : new Promise<never>(() => {});
        const first = await Promise.race([pending, filler]);
        if (first === "filler") { c.enqueue(fillerFor(text) + " "); FILLER_LOG.push(Date.now()); }
        clearTimeout(timer);
        c.enqueue(await pending);
        c.close();
      },
    });
  }
}

/** Fillers said while a slow reply is on its way (cached on the speech server). */
export const fillerFor = (callerText: string) => FILLERS[detectLang(callerText) === "es" ? "es" : "en"];
export const FILLER_LOG: number[] = [];
