import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {})
}));

const { REASONING_HEADER } = await import("../../open-sse/config/runtimeConfig.js");
const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { handleForcedSSEToJson } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");
const { handleNonStreamingResponse } = await import("../../open-sse/handlers/chatCore/nonStreamingHandler.js");

const USAGE = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };

function chatSSE({ content = "42", reasoning = "let me think", usage = USAGE } = {}) {
  const chunks = [
    {
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 1700000000,
      model: "test-model",
      choices: [{ delta: { role: "assistant", reasoning_content: reasoning }, finish_reason: null }]
    },
    {
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 1700000000,
      model: "test-model",
      choices: [{ delta: { content }, finish_reason: null }]
    },
    {
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 1700000000,
      model: "test-model",
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage
    }
  ];
  return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
}

function sseContext({ raw, sourceFormat = FORMATS.OPENAI, targetFormat = FORMATS.OPENAI, headers = {} }) {
  return {
    providerResponse: new Response(raw, { headers: { "content-type": "text/event-stream" } }),
    provider: "op-test-chat",
    model: "test-model",
    sourceFormat,
    targetFormat,
    body: { model: "test-model", stream: false, messages: [] },
    stream: false,
    requestStartTime: Date.now(),
    connectionId: "test-connection",
    clientRawRequest: { endpoint: "/v1/chat/completions", headers },
    trackDone: vi.fn(),
    appendLog: vi.fn()
  };
}

function jsonContext({ body, sourceFormat = FORMATS.OPENAI, targetFormat = FORMATS.OPENAI, headers = {} }) {
  return {
    providerResponse: new Response(JSON.stringify(body), {
      status: 200,
      statusText: "OK",
      headers: { "content-type": "application/json" }
    }),
    provider: "op-test-chat",
    model: "test-model",
    sourceFormat,
    targetFormat,
    body: { model: "test-model", stream: false, messages: [] },
    stream: false,
    requestStartTime: Date.now(),
    connectionId: "test-connection",
    clientRawRequest: { endpoint: "/v1/chat/completions", headers },
    reqLogger: {
      logProviderResponse: vi.fn(),
      logConvertedResponse: vi.fn()
    },
    trackDone: vi.fn(),
    appendLog: vi.fn()
  };
}

function chatBody({ content = "42", reasoning = "let me think" } = {}) {
  return {
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 1700000000,
    model: "test-model",
    choices: [{
      index: 0,
      message: { role: "assistant", content, reasoning_content: reasoning },
      finish_reason: "stop"
    }],
    usage: USAGE
  };
}

beforeEach(() => {
  delete process.env.STRIP_REASONING_CONTENT;
});

afterEach(() => {
  delete process.env.STRIP_REASONING_CONTENT;
});

describe("handleForcedSSEToJson reasoning visibility", () => {
  it("keeps reasoning_content and usage by default for Chat SSE", async () => {
    const result = await handleForcedSSEToJson(sseContext({ raw: chatSSE() }));
    expect(result.success).toBe(true);
    const json = await result.response.json();
    expect(json.choices[0].message.reasoning_content).toBe("let me think");
    expect(json.choices[0].message.content).toBe("42");
    expect(json.usage).toEqual(USAGE);
  });

  it("strips reasoning_content when header is off", async () => {
    const result = await handleForcedSSEToJson(
      sseContext({ raw: chatSSE(), headers: { [REASONING_HEADER]: " off " } })
    );
    const json = await result.response.json();
    expect(json.choices[0].message).not.toHaveProperty("reasoning_content");
    expect(json.choices[0].message.content).toBe("42");
    expect(json.usage).toEqual(USAGE);
  });

  it("strips reasoning_content when STRIP_REASONING_CONTENT=1", async () => {
    process.env.STRIP_REASONING_CONTENT = "1";
    const result = await handleForcedSSEToJson(sseContext({ raw: chatSSE() }));
    const json = await result.response.json();
    expect(json.choices[0].message).not.toHaveProperty("reasoning_content");
    expect(json.choices[0].message.content).toBe("42");
    expect(json.usage).toEqual(USAGE);
  });

  it("keeps reasoning_content when content is empty even under opt-out", async () => {
    const result = await handleForcedSSEToJson(
      sseContext({ raw: chatSSE({ content: "" }), headers: { [REASONING_HEADER]: "off" } })
    );
    const json = await result.response.json();
    expect(json.choices[0].message.reasoning_content).toBe("let me think");
    expect(json.choices[0].message.content).toBe("");
    expect(json.usage).toEqual(USAGE);
  });

  it("still emits a Claude thinking block when STRIP_REASONING_CONTENT=1", async () => {
    process.env.STRIP_REASONING_CONTENT = "1";
    const result = await handleForcedSSEToJson(
      sseContext({ raw: chatSSE(), sourceFormat: FORMATS.CLAUDE, targetFormat: FORMATS.OPENAI })
    );
    const json = await result.response.json();
    expect(json.type).toBe("message");
    expect(json.content).toEqual([
      { type: "thinking", thinking: "let me think" },
      { type: "text", text: "42" }
    ]);
    expect(json.usage).toEqual({ input_tokens: 10, output_tokens: 5 });
  });

  it("still emits a Responses reasoning item when STRIP_REASONING_CONTENT=1", async () => {
    process.env.STRIP_REASONING_CONTENT = "1";
    const result = await handleForcedSSEToJson(
      sseContext({ raw: chatSSE(), sourceFormat: FORMATS.OPENAI_RESPONSES, targetFormat: FORMATS.OPENAI })
    );
    const json = await result.response.json();
    expect(json.object).toBe("response");
    expect(json.output).toEqual([
      { type: "reasoning", summary: [{ type: "summary_text", text: "let me think" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "42", annotations: [] }] }
    ]);
    expect(json.usage).toEqual({ input_tokens: 10, output_tokens: 5, total_tokens: 15 });
  });
});

describe("handleNonStreamingResponse reasoning visibility", () => {
  it("keeps reasoning_content by default for OpenAI JSON responses", async () => {
    const ctx = jsonContext({ body: chatBody() });
    const result = await handleNonStreamingResponse(ctx);
    expect(result.success).toBe(true);
    const json = await result.response.json();
    expect(json.choices[0].message.reasoning_content).toBe("let me think");
    expect(json.choices[0].message.content).toBe("42");
    expect(ctx.reqLogger.logProviderResponse).toHaveBeenCalledTimes(1);
    expect(ctx.reqLogger.logConvertedResponse).toHaveBeenCalledTimes(1);
    expect(ctx.trackDone).toHaveBeenCalledTimes(1);
  });

  it("strips reasoning_content when header is off", async () => {
    const ctx = jsonContext({ body: chatBody(), headers: { [REASONING_HEADER]: "off" } });
    const result = await handleNonStreamingResponse(ctx);
    const json = await result.response.json();
    expect(json.choices[0].message).not.toHaveProperty("reasoning_content");
    expect(json.choices[0].message.content).toBe("42");
  });

  it("strips reasoning_content when STRIP_REASONING_CONTENT=1", async () => {
    process.env.STRIP_REASONING_CONTENT = "1";
    const ctx = jsonContext({ body: chatBody() });
    const result = await handleNonStreamingResponse(ctx);
    const json = await result.response.json();
    expect(json.choices[0].message).not.toHaveProperty("reasoning_content");
    expect(json.choices[0].message.content).toBe("42");
  });

  it("allows header on to override STRIP_REASONING_CONTENT=1", async () => {
    process.env.STRIP_REASONING_CONTENT = "1";
    const ctx = jsonContext({ body: chatBody(), headers: { [REASONING_HEADER]: " ON " } });
    const result = await handleNonStreamingResponse(ctx);
    const json = await result.response.json();
    expect(json.choices[0].message.reasoning_content).toBe("let me think");
    expect(json.choices[0].message.content).toBe("42");
  });

  it("keeps reasoning_content when content is empty even under opt-out", async () => {
    const ctx = jsonContext({ body: chatBody({ content: "" }), headers: { [REASONING_HEADER]: "off" } });
    const result = await handleNonStreamingResponse(ctx);
    const json = await result.response.json();
    expect(json.choices[0].message.reasoning_content).toBe("let me think");
    expect(json.choices[0].message.content).toBe("");
  });

  it("leaves Claude message shape untouched under STRIP_REASONING_CONTENT=1", async () => {
    process.env.STRIP_REASONING_CONTENT = "1";
    const ctx = jsonContext({
      body: chatBody(),
      sourceFormat: FORMATS.CLAUDE,
      targetFormat: FORMATS.OPENAI
    });
    const result = await handleNonStreamingResponse(ctx);
    const json = await result.response.json();
    expect(json.type).toBe("message");
    expect(json.content).toEqual([
      { type: "thinking", thinking: "let me think" },
      { type: "text", text: "42" }
    ]);
  });

  it("leaves Responses-translated shape untouched under STRIP_REASONING_CONTENT=1", async () => {
    process.env.STRIP_REASONING_CONTENT = "1";
    const ctx = jsonContext({
      body: chatBody(),
      sourceFormat: FORMATS.OPENAI_RESPONSES,
      targetFormat: FORMATS.OPENAI
    });
    const result = await handleNonStreamingResponse(ctx);
    const json = await result.response.json();
    expect(json.object).toBe("response");
    expect(json.output).toEqual([
      { type: "reasoning", summary: [{ type: "summary_text", text: "let me think" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "42", annotations: [] }] }
    ]);
  });
});
