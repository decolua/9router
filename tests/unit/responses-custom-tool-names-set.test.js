// Regression: the request translator hands `_customToolNames` over as an ARRAY, while the
// non-streaming and forced-SSE response paths call `customToolNames.has(...)`. A Codex
// (Responses) client that declares a `type: "custom"` tool (apply_patch) and gets a tool
// call back over a non-streaming Chat Completions hop crashed with
// "customToolNames?.has is not a function" (minified in production: "b?.has is not a function").
//
// Drives the REAL handleChatCore; only the executor's HTTP response is mocked.
import { describe, it, expect, vi, beforeEach } from "vitest";

const { executeMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
}));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({
    noAuth: true,
    execute: executeMock,
  }),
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

vi.mock("../../open-sse/translator/concerns/image.js", () => ({
  encodeDataUri: (mimeType, base64) => `data:${mimeType};base64,${base64}`,
  parseDataUri: () => null,
  fetchImageAsBase64: async () => null,
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

const PATCH = "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch\n";

function chatCompletionWithToolCall(name, args) {
  return {
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 1,
    model: "test",
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name, arguments: args } }],
      },
      finish_reason: "tool_calls",
    }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

async function run(upstreamBody) {
  executeMock.mockImplementationOnce(async () => ({
    response: new Response(JSON.stringify(upstreamBody), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
    url: "https://example.invalid/chat/completions",
    headers: {},
    transformedBody: null,
  }));

  const body = {
    model: "deepseek/deepseek-chat",
    stream: false,
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "add a.txt" }] }],
    tools: [
      { type: "function", name: "exec_command", description: "run", parameters: { type: "object", properties: { cmd: { type: "string" } } } },
      { type: "custom", name: "apply_patch", description: "edit files", format: { type: "grammar", syntax: "lark", definition: "start: /.+/s" } },
    ],
  };

  return handleChatCore({
    body,
    modelInfo: { provider: "deepseek", model: "deepseek-chat" },
    credentials: { apiKey: "test-key", providerSpecificData: {} },
    connectionId: "custom-tool-names-set-test",
    sourceFormat: "openai-responses",
    sourceFormatOverride: "openai-responses",
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
  });
}

async function outputOf(result) {
  expect(result.success).toBe(true);
  const json = await result.response.json();
  return json.output;
}

describe("Responses custom tool names survive the non-streaming hop", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns a custom tool call as custom_tool_call instead of crashing", async () => {
    const result = await run(chatCompletionWithToolCall("apply_patch", JSON.stringify({ input: PATCH })));
    const output = await outputOf(result);
    const call = output.find((o) => o.call_id === "call_1");
    expect(call.type).toBe("custom_tool_call");
    expect(call.name).toBe("apply_patch");
    expect(call.input).toBe(PATCH);
  });

  it("keeps ordinary function tools as function_call", async () => {
    const result = await run(chatCompletionWithToolCall("exec_command", JSON.stringify({ cmd: "ls" })));
    const output = await outputOf(result);
    const call = output.find((o) => o.call_id === "call_1");
    expect(call.type).toBe("function_call");
    expect(call.name).toBe("exec_command");
  });
});
