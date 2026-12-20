// Forced SSE→JSON responses must still produce the same request-log session
// artifacts as the regular paths: raw provider SSE (5_res_provider.txt) and the
// converted client JSON (7_res_client.json). Before this fix the forced path
// never received reqLogger, so ENABLE_REQUEST_LOGS=true left response logs empty.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { executeMock, loggerMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
  loggerMock: {
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logOpenAIRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(),
    appendProviderChunk: vi.fn(),
    appendOpenAIChunk: vi.fn(),
    logConvertedResponse: vi.fn(),
    appendConvertedChunk: vi.fn(),
    logError: vi.fn(),
  },
}));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: vi.fn(() => ({
    execute: executeMock,
    refreshCredentials: vi.fn().mockResolvedValue(null),
  })),
}));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: vi.fn(async () => loggerMock),
}));

vi.mock("../../open-sse/utils/clientDetector.js", () => ({
  detectClientTool: vi.fn(() => null),
  isNativePassthrough: vi.fn(() => false),
}));

vi.mock("../../open-sse/utils/bypassHandler.js", () => ({
  handleBypassRequest: vi.fn(() => null),
}));

vi.mock("../../open-sse/utils/streamHandler.js", () => ({
  createStreamController: vi.fn(() => ({
    signal: undefined,
    handleComplete: vi.fn(),
    handleError: vi.fn(),
  })),
  pipeWithDisconnect: vi.fn(),
}));

vi.mock("../../open-sse/services/tokenRefresh.js", () => ({
  refreshWithRetry: vi.fn(),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  default: vi.fn(),
  proxyAwareFetch: vi.fn(),
}));

vi.mock("../../open-sse/translator/formats/claude.js", () => ({
  normalizeClaudePassthrough: vi.fn(),
  anchorClaudeCache: vi.fn(),
}));

vi.mock("../../open-sse/utils/toolDeduper.js", () => ({
  dedupeTools: vi.fn((tools) => ({ tools, stripped: [] })),
}));

vi.mock("../../open-sse/rtk/caveman.js", () => ({
  injectCaveman: vi.fn(),
}));

vi.mock("../../open-sse/rtk/ponytail.js", () => ({
  injectPonytail: vi.fn(),
}));

vi.mock("../../open-sse/rtk/index.js", () => ({
  compressMessages: vi.fn(() => null),
  formatRtkLog: vi.fn(() => ""),
}));

vi.mock("../../open-sse/rtk/headroom.js", () => ({
  compressWithHeadroom: vi.fn(async () => null),
  formatHeadroomLog: vi.fn(() => ""),
  formatHeadroomSizeLog: vi.fn(() => ""),
  isHeadroomPhantomSavings: vi.fn(() => false),
}));

vi.mock("../../open-sse/providers/capabilities.js", () => ({
  getCapabilitiesForModel: vi.fn(() => ({})),
}));

vi.mock("../../open-sse/translator/concerns/modality.js", () => ({
  stripUnsupportedModalities: vi.fn(() => false),
}));

vi.mock("../../open-sse/translator/concerns/prefetch.js", () => ({
  prefetchRemoteImages: vi.fn(async () => 0),
}));

vi.mock("../../open-sse/utils/error.js", () => ({
  createErrorResult: vi.fn((status, message) => ({ success: false, status, error: message })),
  formatProviderError: vi.fn((error) => error.message),
  parseUpstreamError: vi.fn(),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(() => ({ finish: vi.fn(), touch: vi.fn() })),
  appendRequestLog: vi.fn(() => Promise.resolve()),
  saveRequestDetail: vi.fn(() => Promise.resolve()),
  saveRequestUsage: vi.fn(() => Promise.resolve()),
}));

const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { handleForcedSSEToJson } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

const STANDARD_SSE = [
  'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1700000000,"model":"qwen-test","choices":[{"index":0,"delta":{"role":"assistant","content":"你好，"},"finish_reason":null}]}',
  'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1700000000,"model":"qwen-test","choices":[{"index":0,"delta":{"content":"世界"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}',
  "data: [DONE]",
  ""
].join("\n\n");

function makeLogger() {
  return {
    appendProviderChunk: vi.fn(),
    logConvertedResponse: vi.fn(),
    logError: vi.fn(),
  };
}

function forcedContext(raw, sourceFormat = FORMATS.OPENAI, overrides = {}) {
  return {
    providerResponse: new Response(raw, { headers: { "content-type": "text/event-stream" } }),
    provider: "openai",
    model: "qwen-test",
    sourceFormat,
    targetFormat: FORMATS.OPENAI,
    body: { model: "qwen-test", stream: false, messages: [] },
    stream: false,
    requestStartTime: Date.now(),
    connectionId: "test-connection",
    clientRawRequest: { endpoint: sourceFormat === FORMATS.CLAUDE ? "/v1/messages" : "/v1/chat/completions" },
    onRequestSuccess: vi.fn(),
    trackDone: vi.fn(),
    appendLog: vi.fn(),
    reqLogger: makeLogger(),
    ...overrides
  };
}

function responsesEvent(type, data) {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

function responsesSSE(text) {
  return responsesEvent("response.created", { response: { id: "resp_test", created_at: 1700000000 } })
    + responsesEvent("response.output_item.done", {
        output_index: 0,
        item: { type: "message", role: "assistant", content: [{ type: "output_text", text }] }
      })
    + responsesEvent("response.completed", {
        response: { usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19 } }
      });
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("forced SSE→JSON response logging", () => {
  beforeEach(() => {
    executeMock.mockReset();
  });

  it("logs raw provider SSE and the converted client JSON on the chat SSE path", async () => {
    const ctx = forcedContext(STANDARD_SSE);

    const result = await handleForcedSSEToJson(ctx);
    const json = await result.response.json();

    expect(result.success).toBe(true);
    expect(json.choices[0].message.content).toBe("你好，世界");

    expect(ctx.reqLogger.appendProviderChunk).toHaveBeenCalledTimes(1);
    expect(ctx.reqLogger.appendProviderChunk).toHaveBeenCalledWith(STANDARD_SSE);
    expect(ctx.reqLogger.logConvertedResponse).toHaveBeenCalledTimes(1);
    expect(ctx.reqLogger.logConvertedResponse).toHaveBeenCalledWith(json);
  });

  it("logs the converted Claude body for a Claude client", async () => {
    const ctx = forcedContext(STANDARD_SSE, FORMATS.CLAUDE);

    const result = await handleForcedSSEToJson(ctx);
    const json = await result.response.json();

    expect(result.success).toBe(true);
    expect(json.type).toBe("message");
    expect(ctx.reqLogger.appendProviderChunk).toHaveBeenCalledWith(STANDARD_SSE);
    expect(ctx.reqLogger.logConvertedResponse).toHaveBeenCalledTimes(1);
    expect(ctx.reqLogger.logConvertedResponse).toHaveBeenCalledWith(json);
  });

  it("logs raw Responses SSE chunks and the converted client JSON", async () => {
    const raw = responsesSSE("final answer");
    const ctx = forcedContext(raw, FORMATS.OPENAI, {
      provider: "codex",
      targetFormat: FORMATS.OPENAI_RESPONSES,
    });

    const result = await handleForcedSSEToJson(ctx);
    const json = await result.response.json();

    expect(result.success).toBe(true);
    expect(json.choices[0].message.content).toBe("final answer");

    const loggedRaw = ctx.reqLogger.appendProviderChunk.mock.calls.map(([chunk]) => chunk).join("");
    expect(loggedRaw).toBe(raw);
    expect(ctx.reqLogger.logConvertedResponse).toHaveBeenCalledTimes(1);
    expect(ctx.reqLogger.logConvertedResponse).toHaveBeenCalledWith(json);
  });

  it("keeps the raw provider SSE even when the stream carries an upstream error", async () => {
    const raw = 'data: {"error":{"status":503,"message":"Upstream failed"}}\n\ndata: [DONE]\n\n';
    const ctx = forcedContext(raw);

    const result = await handleForcedSSEToJson(ctx);

    expect(result.success).toBe(false);
    expect(ctx.reqLogger.appendProviderChunk).toHaveBeenCalledWith(raw);
    expect(ctx.reqLogger.logConvertedResponse).not.toHaveBeenCalled();
  });

  it("works without a logger (existing callers/tests)", async () => {
    const ctx = forcedContext(STANDARD_SSE, FORMATS.OPENAI, { reqLogger: undefined });

    const result = await handleForcedSSEToJson(ctx);
    const json = await result.response.json();

    expect(result.success).toBe(true);
    expect(json.choices[0].message.content).toBe("你好，世界");
  });

  it("passes reqLogger from chatCore into the forced SSE→JSON path", async () => {
    executeMock.mockResolvedValue({
      response: new Response(STANDARD_SSE, {
        status: 200,
        headers: { "content-type": "text/event-stream" }
      }),
      url: "https://api.openai.com/v1/chat/completions",
      headers: {},
      transformedBody: { model: "gpt-4.1", stream: true, messages: [] },
    });
    const body = { model: "gpt-4.1", messages: [{ role: "user", content: "hi" }], stream: false };

    const result = await handleChatCore({
      body,
      modelInfo: { provider: "openai", model: "gpt-4.1" },
      credentials: { apiKey: "sk-test" },
      clientRawRequest: {
        endpoint: "/v1/chat/completions",
        body,
        headers: { accept: "application/json" },
      },
      connectionId: "test-connection",
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const json = await result.response.json();

    expect(result.success).toBe(true);
    expect(executeMock.mock.calls[0][0].stream).toBe(true);
    expect(json.choices[0].message.content).toBe("你好，世界");
    expect(loggerMock.appendProviderChunk).toHaveBeenCalledWith(STANDARD_SSE);
    expect(loggerMock.logConvertedResponse).toHaveBeenCalledTimes(1);
    expect(loggerMock.logConvertedResponse).toHaveBeenCalledWith(json);
  });
});
