// Non-streaming clients behind combos: the upstream answers with a plain JSON completion
// (no `stream` field was sent to it), so the response must stay JSON everywhere instead of
// being piped back as text/event-stream with a stray `data: [DONE]`.
import { describe, it, expect, vi, beforeEach } from "vitest";
import "../translator/registerAll.js";

const { executeMock } = vi.hoisted(() => ({ executeMock: vi.fn() }));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({ noAuth: true, execute: executeMock }),
}));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(),
    logConvertedResponse: vi.fn(),
    logError: vi.fn(),
  }),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
const { handleComboChat } = await import("../../open-sse/services/combo.js");

const LOG = { line: vi.fn(), errorLine: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const PROVIDER = "openai-compatible-chat-test";

const completion = (model, content) => ({
  id: "chatcmpl-mock",
  object: "chat.completion",
  created: 1,
  model,
  choices: [{ index: 0, message: { role: "assistant", content, reasoning_content: "thinking..." }, finish_reason: "stop" }],
  usage: { prompt_tokens: 35, completion_tokens: 8, total_tokens: 43 },
});

function upstreamJson(payload) {
  return {
    response: new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } }),
    url: "http://127.0.0.1:18099/v1/chat/completions",
    headers: {},
    transformedBody: null,
  };
}

function chatOptions(body, model) {
  return {
    body,
    modelInfo: { provider: PROVIDER, model },
    credentials: { apiKey: "sk-test", providerSpecificData: { apiType: "chat" } },
    log: LOG,
    connectionId: "conn-1",
    clientRawRequest: { endpoint: "/v1/chat/completions", body, headers: { accept: "*/*" } },
  };
}

const requestBody = (model = "mock-model") => ({
  model,
  messages: [{ role: "user", content: "Reply with exactly: OK" }],
  max_tokens: 64,
  temperature: 0,
});

describe("JSON upstream answers for clients that did not request a stream", () => {
  beforeEach(() => {
    executeMock.mockReset();
  });

  it("returns the JSON completion as application/json without a [DONE] suffix", async () => {
    executeMock.mockResolvedValue(upstreamJson(completion("mock-model", "OK")));
    const body = requestBody();

    const result = await handleChatCore(chatOptions(body, "mock-model"));

    expect(result.success).toBe(true);
    expect(result.response.headers.get("content-type")).toContain("application/json");
    const text = await result.response.clone().text();
    expect(text).not.toContain("[DONE]");
    const json = JSON.parse(text);
    expect(json.choices[0].message.content).toBe("OK");
  });

  it("combo: accepts the first candidate that answered JSON and does not try the second", async () => {
    executeMock.mockResolvedValue(upstreamJson(completion("mock-model", "OK")));
    const body = requestBody("mocktest");

    const response = await handleComboChat({
      body,
      models: [`${PROVIDER}/mock-model`, `${PROVIDER}/mock-model2`],
      handleSingleModel: async (b, m) => (await handleChatCore(chatOptions({ ...b, model: m }, m.slice(m.indexOf("/") + 1)))).response,
      log: LOG,
      comboName: "mocktest",
      comboStrategy: "fallback",
    });

    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(executeMock.mock.calls[0][0].model).toBe("mock-model");
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(JSON.parse(await response.text()).choices[0].message.content).toBe("OK");
  });

  it("combo: falls through when the first JSON candidate is genuinely empty", async () => {
    const unfinished = completion("mock-model", "");
    unfinished.choices[0].message = { role: "assistant", content: "" };
    unfinished.choices[0].finish_reason = "incomplete";
    executeMock
      .mockResolvedValueOnce(upstreamJson(unfinished))
      .mockResolvedValueOnce(upstreamJson(completion("mock-model2", "from-second")));
    const body = requestBody("mocktest");

    const response = await handleComboChat({
      body,
      models: [`${PROVIDER}/mock-model`, `${PROVIDER}/mock-model2`],
      handleSingleModel: async (b, m) => (await handleChatCore(chatOptions({ ...b, model: m }, m.slice(m.indexOf("/") + 1)))).response,
      log: LOG,
      comboName: "mocktest",
      comboStrategy: "fallback",
    });

    expect(executeMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(await response.text()).choices[0].message.content).toBe("from-second");
  });
});
