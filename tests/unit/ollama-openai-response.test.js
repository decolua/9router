import { describe, it, expect, vi } from "vitest";
import "../translator/registerAll.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { handleNonStreamingResponse } from "../../open-sse/handlers/chatCore/nonStreamingHandler.js";
import { handleStreamingResponse } from "../../open-sse/handlers/chatCore/streamingHandler.js";
import { createStreamController } from "../../open-sse/utils/streamHandler.js";
import { addBufferToUsage } from "../../open-sse/utils/usageTracking.js";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const usage = { prompt_tokens: 34, completion_tokens: 2, total_tokens: 36 };
const message = { role: "assistant", content: "PONG" };
const model = "qwen2.5-coder:latest";
const provider = "ollama-local";

function context(providerResponse, stream) {
  return {
    providerResponse, provider, model, stream,
    sourceFormat: FORMATS.OPENAI, targetFormat: FORMATS.OLLAMA,
    body: { model, stream, messages: [{ role: "user", content: "Reply exactly: PONG" }] },
    requestStartTime: Date.now(), appendLog: vi.fn(), trackDone: vi.fn(),
    reqLogger: { logProviderResponse: vi.fn(), logConvertedResponse: vi.fn() },
    streamController: stream ? createStreamController({ provider, model }) : undefined,
  };
}

describe("OpenAI replies from an Ollama-compatible endpoint (#5137)", () => {
  it.each([
    ["OpenAI", { model, choices: [{ index: 0, message, finish_reason: "stop" }], usage }],
    ["native", { model, message, done: true, done_reason: "stop", prompt_eval_count: 34, eval_count: 2 }],
  ])("returns %s JSON content and accounts for the original token counts", async (_, body) => {
    const ctx = context(Response.json(body), false);
    const result = await handleNonStreamingResponse(ctx);
    const json = await result.response.json();

    expect(json.choices[0].message).toEqual(message);
    expect(json.usage).toMatchObject(addBufferToUsage(usage));
    expect(ctx.appendLog).toHaveBeenCalledWith(expect.objectContaining({
      tokens: expect.objectContaining({ prompt_tokens: 34, completion_tokens: 2 }),
    }));
  });

  function openAiStream() {
    const chunks = [
      { choices: [{ index: 0, delta: message, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage },
    ];
    const raw = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
    return new Response(raw, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
  }

  it("keeps a completion assembled from upstream SSE when the client requests JSON", async () => {
    const result = await handleNonStreamingResponse(context(openAiStream(), false));
    const json = await result.response.json();
    expect(json.choices[0].message.content).toBe("PONG");
    expect(json.usage).toMatchObject(addBufferToUsage(usage));
  });

  it("keeps OpenAI SSE deltas and a single finish when the client streams", async () => {
    const result = await handleStreamingResponse(context(openAiStream(), true));
    const text = await result.response.text();

    expect(text).toContain("PONG");
    expect(text.match(/"finish_reason":"stop"/g)).toHaveLength(1);
    expect(text.match(/data: \[DONE\]/g)).toHaveLength(1);
  });
});
