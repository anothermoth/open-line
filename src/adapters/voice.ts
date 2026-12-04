import type { VoiceAdapter } from "../types.ts";
import { requireEnv } from "../util.ts";

/**
 * Local simulator: the dashboard is the phone. It sends caller text over HTTP (or browser speech
 * recognition, where the browser supports it) and speaks replies with the browser's speech synthesis.
 */
export function createLocalSimVoice(): VoiceAdapter {
  return { name: "local-sim", async start() {} };
}

/**
 * LiveKit slot (the stack Owner's Voice AI posting lists). A LiveKit Agents worker would join each
 * call's room, stream STT text into handler.onUtterance, and speak the reply via TTS. Interface only
 * in phase 1; no LiveKit SDK is bundled so the image stays dependency-free.
 */
export function createLiveKitVoice(env: Record<string, string | undefined>): VoiceAdapter {
  requireEnv(env, ["LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET"], "livekit voice");
  return {
    name: "livekit",
    async start() {
      throw new Error("livekit adapter not implemented in phase 1: add a LiveKit Agents worker that calls the CallHandler");
    },
  };
}
