// Guards forceStream moved from chatCore hardcode → PROVIDERS schema (#5).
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

vi.mock("../../open-sse/utils/streamHandler.js", async (importOriginal) => ({
  ...(await importOriginal()),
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
  // chatCore also imports these (fb543a1f); a mock missing them fails the import.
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

vi.mock("../../open-sse/handlers/chatCore/requestDetail.js", async (importOriginal) => ({
  ...(await importOriginal()),
  buildRequestDetail: vi.fn((detail) => detail),
  extractRequestConfig: vi.fn((body, stream) => ({ body, stream })),
}));

vi.mock("../../open-sse/utils/error.js", () => ({
  createErrorResult: vi.fn((status, message) => ({ success: false, status, error: message })),
  formatProviderError: vi.fn((error) => error.message),
  parseUpstreamError: vi.fn(),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(() => Promise.resolve()),
  saveRequestDetail: vi.fn(() => Promise.resolve()),
  saveRequestUsage: vi.fn(() => Promise.resolve()),
}));

const FORCED = ["codex", "commandcode"];

function makeOptions(bodyStream, provider = "openai") {
  const body = {
    model: "gpt-4.1",
    messages: [{ role: "user", content: "hello" }],
  };
  if (bodyStream !== undefined) body.stream = bodyStream;

  return {
    body,
    modelInfo: { provider, model: "gpt-4.1" },
    credentials: { apiKey: "sk-test" },
    clientRawRequest: {
      endpoint: "/v1/chat/completions",
      body,
      headers: { accept: "application/json" },
    },
    connectionId: "test-connection",
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
}

// The first test pays for importing chatCore's module graph (3s+ under full-suite
// load); a test that times out keeps running and its late fetch call leaks into the
// next test's mock counts, so give the file room instead of cascading failures.
describe("forceStream provider config", { timeout: 20_000 }, () => {
  beforeEach(() => {
    executeMock.mockReset();
    executeMock.mockRejectedValue(new Error("boom"));
  });

  it("codex and commandcode force streaming, official OpenAI does not", async () => {
    const { PROVIDERS } = await import("../../open-sse/config/providers.js");
    for (const id of FORCED) {
      expect(PROVIDERS[id]?.forceStream, `${id} forced`).toBe(true);
    }
    // a sample of others must NOT force
    for (const id of ["openai", "deepseek", "claude", "gemini", "openrouter"]) {
      expect(PROVIDERS[id]?.forceStream, `${id} not forced`).not.toBe(true);
    }
  });

  it.each([undefined, false])( "keeps forced-stream providers streaming for JSON clients when body.stream is %s", async (bodyStream) => {
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

    await handleChatCore(makeOptions(bodyStream, "commandcode"));

    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(executeMock.mock.calls[0][0].stream).toBe(true);
  });

  it.each([undefined, false, true])("honors official OpenAI stream=%s even without an Accept header", async (bodyStream) => {
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const options = makeOptions(bodyStream);
    options.clientRawRequest.headers = {};
    await handleChatCore(options);
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(executeMock.mock.calls[0][0].stream).toBe(bodyStream === true);
  });

  it.each([undefined, false])("returns one parseable JSON completion and records actual usage for stream=%s", async (bodyStream) => {
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const { DefaultExecutor } = await import("../../open-sse/executors/default.js");
    const { saveRequestUsage } = await import("@/lib/usageDb.js");
    saveRequestUsage.mockClear();
    const options = makeOptions(bodyStream);
    options.clientRawRequest.headers = {};
    executeMock.mockImplementation(async ({ body, stream, model, credentials }) => {
      const wire = new DefaultExecutor("openai").transformRequest(model, body, stream, credentials);
      expect(wire.stream).toBe(false);
      return {
        response: Response.json({ id: "chatcmpl-test", object: "chat.completion", created: 1, model,
          choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 } }),
        url: "https://api.openai.com/v1/chat/completions", headers: {}, transformedBody: wire,
      };
    });
    const result = await handleChatCore(options);
    expect(result.success).toBe(true);
    expect(result.response.headers.get("content-type")).toContain("application/json");
    const raw = await result.response.text();
    expect(raw).not.toContain("data: [DONE]");
    expect(JSON.parse(raw).choices[0].message.content).toBe("OK");
    expect(saveRequestUsage).toHaveBeenCalledWith(expect.objectContaining({ tokens: expect.objectContaining({
      prompt_tokens: 8, completion_tokens: 4, total_tokens: 12
    }) }));
  });

  it("keeps explicit streaming and caller's usage option, removes stream options only for JSON", async () => {
    const { DefaultExecutor } = await import("../../open-sse/executors/default.js");
    const executor = new DefaultExecutor("openai");
    const body = { model: "gpt-4.1", messages: [{ role: "user", content: "hi" }], stream: false,
      stream_options: { include_usage: true } };
    expect(executor.transformRequest("gpt-4.1", body, true, {})).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect(executor.transformRequest("gpt-4.1", { ...body, stream_options: undefined }, true, {})).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect(executor.transformRequest("gpt-4.1", { ...body, stream_options: { include_usage: false } }, true, {})).toMatchObject({ stream: true, stream_options: { include_usage: false } });
    const json = executor.transformRequest("gpt-4.1", body, false, {});
    expect(json.stream).toBe(false);
    expect(json).not.toHaveProperty("stream_options");
  });


  it("returns valid SSE and actual usage for an explicit streaming client", async () => {
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const { DefaultExecutor } = await import("../../open-sse/executors/default.js");
    const options = makeOptions(true);
    executeMock.mockImplementation(async ({ body, stream, model, credentials }) => {
      const wire = new DefaultExecutor("openai").transformRequest(model, body, stream, credentials);
      expect(wire).toMatchObject({ stream: true, stream_options: { include_usage: true } });
      const base = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model };
      const events = [
        { ...base, choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }], usage: null },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: null },
        { ...base, choices: [], usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 } },
      ];
      return { response: new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      }), url: "https://api.openai.com/v1/chat/completions", headers: {}, transformedBody: wire };
    });
    const result = await handleChatCore(options);
    expect(result.success).toBe(true);
    expect(result.response.headers.get("content-type")).toContain("text/event-stream");
    const raw = await result.response.text();
    const frames = raw.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
    expect(frames.some(frame => frame.choices[0]?.delta?.content === "OK")).toBe(true);
    expect(frames.find(frame => frame.choices.length === 0).usage).toEqual({ prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 });
    expect(raw.match(/data: \[DONE\]/g)).toHaveLength(1);
  });

});
