import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Buffer } from "node:buffer";
import { handleTtsCore } from "../../open-sse/handlers/ttsCore.js";

const bytes = new Uint8Array([0, 127, 128, 255]);

function speech(responseFormat, options = {}) {
  return handleTtsCore({
    provider: "openai",
    model: "tts-1/nova",
    credentials: { apiKey: "fixture" },
    input: "Hello",
    responseFormat,
    ...options,
  });
}

describe("OpenAI HTTP speech output", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(bytes)));
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(["mp3", "opus", "aac", "flac", "wav", "pcm"])("requests and returns %s bytes", async format => {
    const { response } = await speech(format);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/audio/speech");
    expect(JSON.parse(init.body)).toEqual({
      model: "tts-1", voice: "nova", input: "Hello", response_format: format,
    });
    expect(response.headers.get("content-type")).toBe(`audio/${format}`);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it("keeps MP3 as the default", async () => {
    const { response } = await speech();
    expect(response.headers.get("content-type")).toBe("audio/mp3");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it("wraps MP3 in JSON locally", async () => {
    const { response } = await speech("json");
    expect(JSON.parse(fetch.mock.calls[0][1].body).response_format).toBe("mp3");
    expect(await response.json()).toEqual({ audio: Buffer.from(bytes).toString("base64"), format: "mp3" });
  });

  it.each(["webm", ["wav"], 1])("rejects unsupported formats before sending text (%#)", async format => {
    expect((await speech(format)).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("passes cancellation to the HTTP request", async () => {
    const controller = new AbortController();
    await speech("wav", { signal: controller.signal });
    expect(fetch.mock.calls[0][1].signal).toBe(controller.signal);
  });
});
