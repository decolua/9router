// DashScope (Alibaba Model Studio) STT — Qwen Audio 4 ASR over the
// multimodal-generation HTTP API. The registry entry carries transport
// "qwen-asr"; sttCore builds a JSON body with a Base64 Data URI (no multipart)
// and maps the top-level DashScope result back to the OpenAI-style envelope.
import { describe, it, expect, vi, afterEach } from "vitest";
import { handleSttCore } from "open-sse/handlers/sttCore.js";
import { PROVIDER_MODELS } from "open-sse/config/providerModels.js";
import dashscope from "open-sse/providers/registry/dashscope.js";

const CFG = dashscope.sttConfig;

function form(fields = {}) {
  const f = new FormData();
  f.set("model", "qwen-audio-4-asr");
  f.set("file", new File([new Uint8Array([0, 1, 2])], "sample.wav", { type: "audio/wav" }));
  for (const [key, values] of Object.entries(fields)) {
    for (const value of Array.isArray(values) ? values : [values]) f.append(key, value);
  }
  return f;
}

function run(fields, fetchImpl) {
  const calls = [];
  vi.stubGlobal("fetch", async (url, opts) => {
    calls.push({ url, opts, body: JSON.parse(opts.body) });
    return fetchImpl(...calls.slice(-1));
  });
  return handleSttCore({
    provider: "dashscope",
    model: "qwen-audio-4-asr",
    formData: form(fields),
    credentials: { apiKey: "sk-ds-key" },
    sttConfig: CFG,
  }).then((result) => ({ result, calls }));
}

const ok = (payload) => async () => new Response(JSON.stringify(payload), {
  status: 200, headers: { "Content-Type": "application/json" },
});

describe("DashScope STT (qwen-audio-4-asr)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("registers the stt model with the qwen-asr transport marker", () => {
    expect(PROVIDER_MODELS.dashscope).toContainEqual(expect.objectContaining({
      id: "qwen-audio-4-asr", kind: "stt", transport: "qwen-asr",
    }));
    expect(dashscope.serviceKinds).toContain("stt");
  });

  it("sends the DashScope JSON shape with a Base64 Data URI and maps the top-level text", async () => {
    const { result, calls } = await run({}, ok({ sentence: { text: "hello" }, text: "hello world", usage: { duration: 6 } }));
    expect(result.success).toBe(true);
    expect(await result.response.json()).toEqual({ text: "hello world" });

    expect(calls).toHaveLength(1);
    const { url, opts, body } = calls[0];
    expect(url).toBe("https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation");
    expect(opts.method).toBe("POST");
    expect(opts.headers).toMatchObject({
      Authorization: "Bearer sk-ds-key",
      "Content-Type": "application/json",
      "X-DashScope-SSE": "disable",
    });
    expect(body.model).toBe("qwen-audio-4-asr");
    expect(body.parameters).toEqual({ format: "wav" });
    expect(body.input.messages).toHaveLength(1);
    expect(body.input.messages[0]).toEqual({
      role: "user",
      content: [{ type: "input_audio", input_audio: { data: "data:audio/wav;base64,AAEC" } }],
    });
  });

  it("maps prompt and language to the context message and language_hints", async () => {
    const { calls } = await run({ prompt: "Product names: 9Router", language: ["fa", "en"] }, ok({ text: "سلام" }));
    const { body } = calls[0];
    expect(body.parameters).toEqual({ format: "wav", language_hints: ["fa", "en"] });
    expect(body.input.messages).toHaveLength(2);
    expect(body.input.messages[0]).toEqual({
      role: "user",
      content: [{ type: "input_text", text: "Product names: 9Router" }],
    });
    expect(body.input.messages[1].content[0].type).toBe("input_audio");
  });

  it("truncates an over-long prompt to the 400-character context limit", async () => {
    const { calls } = await run({ prompt: "x".repeat(500) }, ok({ text: "t" }));
    expect(calls[0].body.input.messages[0].content[0].text).toHaveLength(400);
  });

  it("builds verbose_json segments from word timestamps and speaker ids", async () => {
    const { result } = await run({ response_format: "verbose_json" }, ok({
      text: "two speakers",
      sentences: [{
        sentence_id: 1, begin_time: 0, end_time: 1500, speaker_id: 0, sentence_end: true,
        words: [
          { text: "你好", begin_time: 0, end_time: 700, punctuation: "", fixed: true, speaker_id: 0 },
          { text: "世界", begin_time: 800, end_time: 1500, punctuation: "。", fixed: true, speaker_id: 1 },
        ],
      }],
      usage: { duration: 2 },
    }));
    expect(result.success).toBe(true);
    expect(await result.response.json()).toEqual({
      text: "two speakers",
      segments: [
        { id: 0, text: "你好", start: 0, end: 0.7, speaker: 0 },
        { id: 1, text: "世界", start: 0.8, end: 1.5, speaker: 1 },
      ],
      duration: 2,
    });
  });

  it("falls back to output.text for the 3.x response nesting", async () => {
    const { result } = await run({}, ok({ output: { text: "legacy shape", sentence: { words: [] } } }));
    expect(await result.response.json()).toEqual({ text: "legacy shape" });
  });

  it("returns plain text for response_format=text", async () => {
    const { result } = await run({ response_format: "text" }, ok({ text: "just words" }));
    expect(result.success).toBe(true);
    expect(result.response.headers.get("Content-Type")).toContain("text/plain");
    expect(await result.response.text()).toBe("just words");
  });

  it("rejects audio types outside the documented wav/mp3/opus set before fetching", async () => {
    const f = new FormData();
    f.set("model", "qwen-audio-4-asr");
    f.set("file", new File([new Uint8Array([1])], "song.flac", { type: "audio/flac" }));
    const calls = [];
    vi.stubGlobal("fetch", async (url, opts) => { calls.push({ url, opts }); return ok({})(undefined); });
    const result = await handleSttCore({
      provider: "dashscope", model: "qwen-audio-4-asr", formData: f,
      credentials: { apiKey: "sk-ds-key" }, sttConfig: CFG,
    });
    expect(result.success).toBe(false);
    expect(result.status).toBe(400);
    expect(result.error).toContain("wav, mp3 or opus");
    expect(calls).toHaveLength(0);
  });

  it("propagates upstream failures with their status", async () => {
    const { result } = await run({}, async () => new Response(JSON.stringify({ message: "InvalidApiKey" }), { status: 401 }));
    expect(result.success).toBe(false);
    expect(result.status).toBe(401);
  });
});
