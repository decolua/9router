// Verifies the per-node forceStream switch for custom OpenAI-compatible nodes:
// non-streaming clients must still stream upstream so slow full-generation
// responses (headers delayed until completion) do not hit the 60s header timeout.
import { beforeEach, describe, expect, it, vi } from "vitest";

const { executeMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
}));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: vi.fn(() => ({
    execute: executeMock,
    refreshCredentials: vi.fn().mockResolvedValue(null),
  })),
}));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: vi.fn(async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(),
    logConvertedResponse: vi.fn(),
    logError: vi.fn(),
  })),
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

vi.mock("../../open-sse/handlers/chatCore/requestDetail.js", () => ({
  buildRequestDetail: vi.fn((detail) => detail),
  buildResponseDetail: vi.fn(() => ({})),
  extractRequestConfig: vi.fn((body, stream) => ({ body, stream })),
  extractUsageFromResponse: vi.fn(() => ({})),
  saveUsageStats: vi.fn(),
  formatDoneLine: vi.fn(() => "done"),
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
}));

const PROVIDER = "openai-compatible-chat-11111111-2222-3333-4444-555555555555";
const MODEL = "qwen4-35b-a3b";

function sseResponse(text = "hello") {
  const encoder = new TextEncoder();
  const sse = [
    `data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":1700000000,"model":"${MODEL}","choices":[{"index":0,"delta":{"role":"assistant","content":"${text}"},"finish_reason":null}]}`,
    `data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":1700000000,"model":"${MODEL}","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}`,
    "data: [DONE]",
    "",
  ].join("\n\n");
  return new Response(new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode(sse)); controller.close(); },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

function sseResponseFromEvents(events) {
  const encoder = new TextEncoder();
  const sse = events
    .map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}`)
    .join("\n\n") + "\n\n";
  return new Response(new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode(sse)); controller.close(); },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

function makeOptions({ forceStream, body: bodyOverride }) {
  const body = bodyOverride ?? {
    model: MODEL,
    messages: [{ role: "user", content: "hello" }],
  };
  return {
    body,
    modelInfo: { provider: PROVIDER, model: MODEL },
    credentials: {
      apiKey: "sk-test",
      connectionId: "test-connection",
      providerSpecificData: {
        prefix: "ali",
        apiType: "chat",
        baseUrl: "https://llm.example.test/compatible-mode/v1",
        nodeName: "Force Stream Test",
        forceStream,
      },
    },
    clientRawRequest: {
      endpoint: "/v1/chat/completions",
      body,
      headers: { accept: "application/json" },
    },
    connectionId: "test-connection",
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), line: vi.fn(), errorLine: vi.fn() },
  };
}

describe("openai-compatible node forceStream", { timeout: 20_000 }, () => {
  beforeEach(() => {
    executeMock.mockReset();
  });

  it("forces stream:true upstream and returns JSON to a non-streaming client", async () => {
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    executeMock.mockImplementation(async (args) => ({
      response: sseResponse("hello"),
      url: "https://llm.example.test/compatible-mode/v1/chat/completions",
      headers: {},
      transformedBody: args.body,
      responseFormat: "openai",
    }));

    const result = await handleChatCore(makeOptions({ forceStream: true }));

    expect(executeMock).toHaveBeenCalledTimes(1);
    const call = executeMock.mock.calls[0][0];
    expect(call.stream).toBe(true);
    expect(call.body.stream).toBe(true);
    expect(result.success).toBe(true);
    expect(result.response.headers.get("content-type")).toBe("application/json");
    const json = await result.response.json();
    expect(json.object).toBe("chat.completion");
    expect(json.choices[0].message.content).toBe("hello");
  });

  it("forces stream:true for a Responses-API openai-compatible node too", async () => {
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    executeMock.mockRejectedValue(new Error("boom"));
    const body = {
      model: MODEL,
      input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }],
    };
    await handleChatCore({
      body,
      modelInfo: { provider: "openai-compatible-responses-11111111-2222-3333-4444-555555555555", model: MODEL },
      credentials: {
        apiKey: "sk-test",
        connectionId: "test-connection",
        providerSpecificData: {
          prefix: "ali",
          apiType: "responses",
          baseUrl: "https://llm.example.test/compatible-mode/v1",
          nodeName: "Force Stream Responses Test",
          forceStream: true,
        },
      },
      clientRawRequest: {
        endpoint: "/v1/responses",
        body,
        headers: { accept: "application/json" },
      },
      connectionId: "test-connection",
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), line: vi.fn(), errorLine: vi.fn() },
    });

    expect(executeMock).toHaveBeenCalledTimes(1);
    const call = executeMock.mock.calls[0][0];
    expect(call.stream).toBe(true);
    expect(call.body.stream).toBe(true);
  });

  it("leaves non-streaming requests untouched when forceStream is off", async () => {
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    executeMock.mockRejectedValue(new Error("boom"));

    await handleChatCore(makeOptions({ forceStream: false }));

    expect(executeMock).toHaveBeenCalledTimes(1);
    const call = executeMock.mock.calls[0][0];
    expect(call.stream).toBe(false);
    expect(call.body.stream).toBeUndefined();
  });

  it("preserves independent choices (n>1) returned in the same SSE frame", async () => {
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const body = {
      model: MODEL,
      messages: [{ role: "user", content: "hello" }],
      n: 2,
    };
    executeMock.mockImplementation(async (args) => ({
      response: sseResponseFromEvents([
        {
          id: "chatcmpl-multi",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: MODEL,
          choices: [
            { index: 0, delta: { role: "assistant", content: "alpha" }, finish_reason: null },
            { index: 1, delta: { role: "assistant", content: "beta" }, finish_reason: null },
          ],
        },
        {
          id: "chatcmpl-multi",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: MODEL,
          choices: [
            { index: 0, delta: {}, finish_reason: "stop" },
            { index: 1, delta: {}, finish_reason: "length" },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        },
        "[DONE]",
      ]),
      url: "https://llm.example.test/compatible-mode/v1/chat/completions",
      headers: {},
      transformedBody: args.body,
      responseFormat: "openai",
    }));

    const result = await handleChatCore(makeOptions({ forceStream: true, body }));

    expect(result.success).toBe(true);
    const json = await result.response.json();
    expect(json.choices).toEqual([
      { index: 0, message: { role: "assistant", content: "alpha" }, finish_reason: "stop" },
      { index: 1, message: { role: "assistant", content: "beta" }, finish_reason: "length" },
    ]);
  });

  it("keeps interleaved choice frames separate instead of concatenating them", async () => {
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const body = {
      model: MODEL,
      messages: [{ role: "user", content: "hello" }],
      n: 2,
    };
    executeMock.mockImplementation(async (args) => ({
      response: sseResponseFromEvents([
        {
          id: "chatcmpl-split",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: MODEL,
          choices: [{ index: 1, delta: { role: "assistant", content: "beta-1" }, finish_reason: null }],
        },
        {
          id: "chatcmpl-split",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: MODEL,
          choices: [{ index: 0, delta: { role: "assistant", content: "alpha-1" }, finish_reason: null }],
        },
        {
          id: "chatcmpl-split",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: MODEL,
          choices: [{ index: 0, delta: { content: "alpha-2" }, finish_reason: "stop" }],
        },
        {
          id: "chatcmpl-split",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: MODEL,
          choices: [{ index: 1, delta: { content: "beta-2" }, finish_reason: "length" }],
        },
        "[DONE]",
      ]),
      url: "https://llm.example.test/compatible-mode/v1/chat/completions",
      headers: {},
      transformedBody: args.body,
      responseFormat: "openai",
    }));

    const result = await handleChatCore(makeOptions({ forceStream: true, body }));

    expect(result.success).toBe(true);
    const json = await result.response.json();
    expect(json.choices).toEqual([
      { index: 0, message: { role: "assistant", content: "alpha-1alpha-2" }, finish_reason: "stop" },
      { index: 1, message: { role: "assistant", content: "beta-1beta-2" }, finish_reason: "length" },
    ]);
  });

  it("keeps per-choice tool_calls isolated for n>1 responses", async () => {
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const body = {
      model: MODEL,
      messages: [{ role: "user", content: "call two tools" }],
      n: 2,
    };
    executeMock.mockImplementation(async (args) => ({
      response: sseResponseFromEvents([
        {
          id: "chatcmpl-tools",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: MODEL,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [{ index: 0, id: "call_alpha", type: "function", function: { name: "get_weather", arguments: "{\"city\":" } }],
              },
              finish_reason: null,
            },
            {
              index: 1,
              delta: {
                role: "assistant",
                tool_calls: [{ index: 0, id: "call_beta", type: "function", function: { name: "get_time", arguments: "{\"tz\":" } }],
              },
              finish_reason: null,
            },
          ],
        },
        {
          id: "chatcmpl-tools",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: MODEL,
          choices: [
            { index: 1, delta: { tool_calls: [{ index: 0, function: { arguments: "\"UTC\"}" } }] }, finish_reason: null },
            { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"Beijing\"}" } }] }, finish_reason: null },
          ],
        },
        {
          id: "chatcmpl-tools",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: MODEL,
          choices: [
            { index: 0, delta: {}, finish_reason: "tool_calls" },
            { index: 1, delta: {}, finish_reason: "tool_calls" },
          ],
        },
        "[DONE]",
      ]),
      url: "https://llm.example.test/compatible-mode/v1/chat/completions",
      headers: {},
      transformedBody: args.body,
      responseFormat: "openai",
    }));

    const result = await handleChatCore(makeOptions({ forceStream: true, body }));

    expect(result.success).toBe(true);
    const json = await result.response.json();
    expect(json.choices).toEqual([
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{
            id: "call_alpha",
            type: "function",
            function: { name: "get_weather", arguments: "{\"city\":\"Beijing\"}" },
          }],
        },
        finish_reason: "tool_calls",
      },
      {
        index: 1,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{
            id: "call_beta",
            type: "function",
            function: { name: "get_time", arguments: "{\"tz\":\"UTC\"}" },
          }],
        },
        finish_reason: "tool_calls",
      },
    ]);
  });

  it("falls back to the non-streaming handler if a forceStream upstream returns plain JSON", async () => {
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    executeMock.mockImplementation(async (args) => ({
      response: new Response(JSON.stringify({
        id: "chatcmpl-json",
        object: "chat.completion",
        created: 1700000000,
        model: MODEL,
        choices: [{ index: 0, message: { role: "assistant", content: "plain json" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }), { status: 200, headers: { "content-type": "application/json" } }),
      url: "https://llm.example.test/compatible-mode/v1/chat/completions",
      headers: {},
      transformedBody: args.body,
      responseFormat: "openai",
    }));

    const result = await handleChatCore(makeOptions({ forceStream: true }));

    expect(result.success).toBe(true);
    const json = await result.response.json();
    expect(json.choices[0].message.content).toBe("plain json");
  });
});
