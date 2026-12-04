// Streaming local TTS for LiveKit: starts playback on the first PCM chunk instead of waiting for the whole
// utterance. Talks to voice-local/server.py over the same /audio/speech endpoint. The server's engine is Kokoro-82M
// by default (24 kHz) or Piper (22.05 kHz, --tts piper); the sample rate comes from GET /health-style info.
import { AudioByteStream, shortuuid, tts, type APIConnectOptions } from "@livekit/agents";

export type LocalSpeechInfo = { tts: "kokoro" | "piper"; sampleRate: number };
/** Ask the speech server which engine it runs and at what rate (falls back to Piper's 22.05 kHz if it can't say). */
export async function localSpeechInfo(url: string): Promise<LocalSpeechInfo> {
  try {
    const j: any = await fetch(url.replace(/\/v1\/?$/, "/")).then((r) => r.json());
    if (j?.sampleRate) return { tts: j.tts ?? "piper", sampleRate: j.sampleRate };
  } catch {}
  return { tts: "piper", sampleRate: 22050 };
}

export class LocalSpeechTTS extends tts.TTS {
  label = "local-speech.TTS";
  #url: string;
  #voice: string;
  #engine: string;
  constructor(url: string, voice = "auto", info: LocalSpeechInfo = { tts: "kokoro", sampleRate: 24000 }) {
    super(info.sampleRate, 1, { streaming: false });
    this.#url = url.replace(/\/$/, "");
    this.#voice = voice;
    this.#engine = info.tts;
  }
  get model() { return this.#engine; }
  get provider() { return "voice-local"; }
  synthesize(text: string, connOptions?: APIConnectOptions, abortSignal?: AbortSignal) {
    return new LocalSpeechStream(this, text, this.#url, this.#voice, this.#engine, this.sampleRate, connOptions, abortSignal);
  }
  stream(): tts.SynthesizeStream {
    throw new Error("LocalSpeechTTS: use synthesize(); chunked streaming is done inside the speech server");
  }
}
/** Kept so existing imports keep working. */
export { LocalSpeechTTS as PiperTTS };

class LocalSpeechStream extends tts.ChunkedStream {
  label = "local-speech.ChunkedStream";
  #url: string;
  #voice: string;
  #engine: string;
  #sampleRate: number;
  constructor(ttsInst: LocalSpeechTTS, text: string, url: string, voice: string, engine: string, sampleRate: number, connOptions?: APIConnectOptions, abortSignal?: AbortSignal) {
    super(text, ttsInst, connOptions, abortSignal);
    this.#url = url;
    this.#voice = voice;
    this.#engine = engine;
    this.#sampleRate = sampleRate;
  }
  protected async run() {
    const requestId = shortuuid();
    const abs = new AudioByteStream(this.#sampleRate, 1);
    const send = (frame: any, final: boolean) => this.queue.put({ requestId, segmentId: requestId, frame, final });
    try {
      const res = await fetch(`${this.#url}/audio/speech`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: this.#engine, voice: this.#voice, input: this.inputText, response_format: "pcm", stream: true }),
        signal: this.abortSignal,
      });
      if (!res.ok || !res.body) throw new Error(`local tts ${res.status}`);
      const got = Number(res.headers.get("x-sample-rate") ?? this.#sampleRate);
      if (got !== this.#sampleRate) throw new Error(`speech server is sending ${got} Hz but the worker expected ${this.#sampleRate} Hz (engine changed after start?)`);
      const reader = res.body.getReader();
      let last: any;
      const flush = (final: boolean) => { if (last) { send(last, final); last = undefined; } };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const frame of abs.write(value)) { flush(false); last = frame; }
      }
      for (const frame of abs.flush()) { flush(false); last = frame; }
      flush(true);
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") return;
      console.error("[local-tts]", e);
      throw e;
    } finally {
      this.queue.close();
    }
  }
}
