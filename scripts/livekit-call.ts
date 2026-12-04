// Scripted caller for the LiveKit path. Dispatches the "open-line" agent into a fresh room on a
// livekit-server, joins as the guest, sends each line as chat text (lk.chat) and prints the agent's
// transcription replies with round-trip time. Text-mode: no audio, so STT/TTS are not exercised.
//   LIVEKIT_URL=ws://127.0.0.1:7880 LIVEKIT_API_KEY=devkey LIVEKIT_API_SECRET=secret node scripts/livekit-call.ts "a large margherita" "place the order"
import { AccessToken, AgentDispatchClient } from "livekit-server-sdk";
import { Room } from "@livekit/rtc-node";

const url = process.env.LIVEKIT_URL ?? "ws://127.0.0.1:7880";
const key = process.env.LIVEKIT_API_KEY ?? "devkey", secret = process.env.LIVEKIT_API_SECRET ?? "secret";
const lines = process.argv.slice(2).length ? process.argv.slice(2) : ["A large margherita with pepperoni", "That's all, place the order"];
const roomName = `call-${Date.now()}`;

await new AgentDispatchClient(url.replace(/^ws/, "http"), key, secret).createDispatch(roomName, process.env.AGENT_NAME ?? "open-line");
const at = new AccessToken(key, secret, { identity: "guest-15550100123" });
at.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true, canPublishData: true });
const room = new Room();
let resolveReply: ((t: string) => void) | null = null;
room.registerTextStreamHandler("lk.transcription", async (reader, from) => {
  const text = await reader.readAll();
  if (from.identity !== "guest-15550100123" && text.trim()) resolveReply?.(text);
});
await room.connect(url, await at.toJwt(), { autoSubscribe: true, dynacast: false });
const waitFor = (ms: number) => new Promise<string>((ok) => { resolveReply = ok; setTimeout(() => ok("(no reply within " + ms + " ms)"), ms); });
// Wait for the agent to join.
for (let i = 0; i < 60 && ![...room.remoteParticipants.values()].length; i++) await new Promise((r) => setTimeout(r, 500));
console.log(`room ${roomName}: agent joined = ${room.remoteParticipants.size > 0}`);
await new Promise((r) => setTimeout(r, 1500));
for (const line of lines) {
  const t = performance.now();
  const reply = waitFor(Number(process.env.REPLY_TIMEOUT_MS ?? 120000));
  await room.localParticipant!.sendText(line, { topic: "lk.chat" });
  console.log(`guest: ${line}\nagent: ${await reply}   [${Math.round(performance.now() - t)} ms]`);
}
await room.disconnect();
process.exit(0);
