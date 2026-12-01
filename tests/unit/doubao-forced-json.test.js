import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { handleForcedSSEToJson } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");

const SSE = [
  'data: {"id":"x","choices":[{"index":0,"delta":{"reasoning_content":"思考"},"finish_reason":null}]}\n\n',
  'data: {"id":"x","choices":[{"index":0,"delta":{"content":"正文"},"finish_reason":null}]}\n\n',
  'data: {"id":"x","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
  "data: [DONE]\n\n",
].join("");

function context(provider) {
  return {
    providerResponse: new Response(SSE, { headers: { "content-type": "text/event-stream" } }),
    provider,
    model: "test-model",
    sourceFormat: FORMATS.OPENAI,
    targetFormat: FORMATS.OPENAI,
    body: { model: "test-model", stream: false, messages: [] },
    stream: false,
    requestStartTime: Date.now(),
    connectionId: "test-connection",
    clientRawRequest: { endpoint: "/v1/chat/completions" },
    trackDone: vi.fn(),
    appendLog: vi.fn(),
  };
}

describe("dbw forced-stream JSON aggregation", () => {
  it.each(["dbw", "doubao-work"])("preserves reasoning_content when content exists for %s", async (provider) => {
    const result = await handleForcedSSEToJson(context(provider));
    const json = await result.response.json();
    expect(json.choices[0].message).toMatchObject({ content: "正文", reasoning_content: "思考" });
  });

  it("keeps the existing stripping rule for every other provider", async () => {
    const result = await handleForcedSSEToJson(context("op-test-chat"));
    const json = await result.response.json();
    expect(json.choices[0].message.content).toBe("正文");
    expect(json.choices[0].message).not.toHaveProperty("reasoning_content");
  });
});
