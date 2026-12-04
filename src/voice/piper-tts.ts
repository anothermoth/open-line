// Streaming Piper TTS for LiveKit: starts playback on the first PCM chunk instead of waiting
// for the whole utterance. Talks to voice-local/server.py over the same /audio/speech endpoint.
import { AudioByteStream, shortuuid, tts, type APIConnectOptions } from "@livekit/agents";

export class PiperTTS extends tts.TTS {
  label = "piper.TTS";
  #url: string;
  #voice: string;
  constructor(url: string, voice = "auto", sampleRate = 22050) {
    super(sampleRate, 1, { streaming: false });
    this.#url = url.replace(/\/$/, "");
    this.#voice = voice;
  }
  get model() { return "piper"; }
  get provider() { return "voice-local"; }
  synthesize(text: string, connOptions?: APIConnectOptions, abortSignal?: AbortSignal) {
    return new PiperStream(this, text, this.#url, this.#voice, this.sampleRate, connOptions, abortSignal);
  }
  stream(): tts.SynthesizeStream {
    throw new Error("PiperTTS: use synthesize(); sentence-level streaming is done inside the speech server");
  }
}

class PiperStream extends tts.ChunkedStream {
  label = "piper.ChunkedStream";
  #url: string;
  #voice: string;
  #sampleRate: number;
  constructor(ttsInst: PiperTTS, text: string, url: string, voice: string, sampleRate: number, connOptions?: APIConnectOptions, abortSignal?: AbortSignal) {
    super(text, ttsInst, connOptions, abortSignal);
    this.#url = url;
    this.#voice = voice;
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
        body: JSON.stringify({ model: "piper", voice: this.#voice, input: this.inputText, response_format: "pcm", stream: true }),
        signal: this.abortSignal,
      });
      if (!res.ok || !res.body) throw new Error(`piper tts ${res.status}`);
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
      console.error("[piper-tts]", e);
      throw e;
    } finally {
      this.queue.close();
    }
  }
}
