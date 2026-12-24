import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {})
}));

const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { translateNonStreamingResponse, handleNonStreamingResponse } = await import("../../open-sse/handlers/chatCore/nonStreamingHandler.js");
const { handleForcedSSEToJson } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");

// A chat.completion body as returned by a chat-native upstream (e.g. op-test-chat)
const CHAT_TOOL_BODY = {
  id: "chatcmpl-abc123",
  object: "chat.completion",
  created: 1700000000,
  model: "cl/claude-haiku-4-5",
  choices: [{
    index: 0,
    message: {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "shell", arguments: "{\"cmd\":\"ls\"}" } }]
    },
    finish_reason: "tool_calls"
  }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
};

describe("non-stream Chat upstream for a Responses-API client (op-test-chat bug)", () => {
  it("translates chat.completion tool_calls into Responses function_call output", () => {
    // translateNonStreamingResponse(body, targetFormat=PROVIDER format, sourceFormat=CLIENT format)
    const out = translateNonStreamingResponse(CHAT_TOOL_BODY, FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES);
    expect(out.object).toBe("response");
    expect(out).not.toHaveProperty("choices");
    const fc = (out.output || []).find((o) => o.type === "function_call");
    expect(fc).toBeTruthy();
    expect(fc.call_id).toBe("call_1");
    expect(fc.name).toBe("shell");
    expect(fc.arguments).toBe("{\"cmd\":\"ls\"}");
  });

  it("translates marked Chat tools into Responses custom_tool_call output", () => {
    const customBody = structuredClone(CHAT_TOOL_BODY);
    customBody.choices[0].message.tool_calls[0] = {
      id: "call_exec",
      type: "function",
      function: {
        name: "exec",
        arguments: "{\"input\":\"return await tools.shell({command: 'pwd'});\"}"
      }
    };
    const out = translateNonStreamingResponse(
      customBody,
      FORMATS.OPENAI,
      FORMATS.OPENAI_RESPONSES,
      new Set(["exec"])
    );
    const call = (out.output || []).find((item) => item.type === "custom_tool_call");
    expect(call).toMatchObject({
      call_id: "call_exec",
      name: "exec",
      input: "return await tools.shell({command: 'pwd'});"
    });
    expect(out.output.some((item) => item.type === "function_call")).toBe(false);
  });

  it("keeps chat.completion text content as a Responses message item", () => {
    const body = {
      ...CHAT_TOOL_BODY,
      choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }]
    };
    const out = translateNonStreamingResponse(body, FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES);
    const msg = (out.output || []).find((o) => o.type === "message");
    expect(msg).toBeTruthy();
    expect(msg.content[0].type).toBe("output_text");
    expect(msg.content[0].text).toBe("hello");
  });

  it("leaves chat->chat untouched", () => {
    const out = translateNonStreamingResponse(CHAT_TOOL_BODY, FORMATS.OPENAI, FORMATS.OPENAI);
    expect(out.object).toBe("chat.completion");
    expect(out.choices[0].message.tool_calls[0].function.name).toBe("shell");
  });
});

describe("forced-SSE JSON path for a Responses-API client behind a chat upstream", () => {
  const sseCtx = (sourceFormat, targetFormat) => {
    const encoder = new TextEncoder();
    const raw = [
      'data: {"id":"chatcmpl-sse","object":"chat.completion.chunk","created":1700000000,"model":"gpt-x","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_9","type":"function","function":{"name":"shell","arguments":""}}]},"finish_reason":null}]}',
      'data: {"id":"chatcmpl-sse","object":"chat.completion.chunk","created":1700000000,"model":"gpt-x","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"cmd\\":\\"pwd\\"}"}}]},"finish_reason":null}]}',
      'data: {"id":"chatcmpl-sse","object":"chat.completion.chunk","created":1700000000,"model":"gpt-x","choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      "data: [DONE]",
      ""
    ].join("\n\n");
    return {
      providerResponse: new Response(new ReadableStream({
        start(controller) { controller.enqueue(encoder.encode(raw)); controller.close(); }
      }), { headers: { "content-type": "text/event-stream" } }),
      sourceFormat,
      targetFormat,
      provider: "op-test-chat",
      model: "gpt-x",
      body: { model: "gpt-x", messages: [] },
      stream: false,
      requestStartTime: Date.now(),
      connectionId: "test-connection",
      clientRawRequest: { endpoint: "/v1/responses" },
      trackDone: vi.fn(),
      appendLog: vi.fn()
    };
  };

  it("parses chat SSE chunks and returns a Responses function_call body", async () => {
    const result = await handleForcedSSEToJson(sseCtx(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI));
    expect(result.success).toBe(true);
    const json = await result.response.json();
    expect(json.object).toBe("response");
    const fc = (json.output || []).find((o) => o.type === "function_call");
    expect(fc).toBeTruthy();
    expect(fc.name).toBe("shell");
    expect(fc.arguments).toBe("{\"cmd\":\"pwd\"}");
  });

  it("returns a custom_tool_call for a marked tool", async () => {
    const ctx = sseCtx(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI);
    ctx.customToolNames = new Set(["shell"]);
    const result = await handleForcedSSEToJson(ctx);
    expect(result.success).toBe(true);
    const json = await result.response.json();
    const call = (json.output || []).find((item) => item.type === "custom_tool_call");
    expect(call).toMatchObject({
      call_id: "call_9",
      name: "shell",
      input: "{\"cmd\":\"pwd\"}"
    });
  });

  it("still returns chat.completion for a plain chat client", async () => {
    const result = await handleForcedSSEToJson(sseCtx(FORMATS.OPENAI, FORMATS.OPENAI));
    expect(result.success).toBe(true);
    const json = await result.response.json();
    expect(json.object).toBe("chat.completion");
    expect(json.choices[0].message.tool_calls[0].function.name).toBe("shell");
  });
});

describe("non-stream non-OpenAI upstream for a Responses-API client (usage:{} / None+None bug)", () => {
  // Antigravity/Gemini-shaped body as returned by an antigravity chat upstream:
  // enveloped under `response`, usage in usageMetadata. Regression: the JSON
  // path returned a bare chat.completion and filterUsageForFormat stripped the
  // chat-shaped usage to {} → OpenAI SDK model_construct → all-None
  // ResponseUsage → LangChain "NoneType + NoneType".
  const AG_BODY = {
    response: {
      candidates: [{
        content: {
          parts: [
            { text: "hello" },
            { functionCall: { name: "shell", args: { cmd: "ls" } } }
          ]
        },
        finishReason: "STOP"
      }],
      responseId: "ag-1",
      createTime: "2026-01-01T00:00:00.000Z",
      modelVersion: "claude-sonnet-4-6",
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 }
    }
  };

  const jsonCtx = (sourceFormat, targetFormat, body) => ({
    providerResponse: new Response(JSON.stringify(body), {
      headers: { "content-type": "application/json" }
    }),
    sourceFormat,
    targetFormat,
    provider: "antigravity",
    model: "claude-sonnet-4-6",
    body: { model: "claude-sonnet-4-6", input: "hi" },
    stream: false,
    requestStartTime: Date.now(),
    connectionId: "test-connection",
    clientRawRequest: { endpoint: "/v1/responses" },
    reqLogger: { logProviderResponse: vi.fn(), logConvertedResponse: vi.fn() },
    trackDone: vi.fn(),
    appendLog: vi.fn()
  });

  it("returns a Responses-shaped body with integer usage for antigravity JSON", async () => {
    const result = await handleNonStreamingResponse(
      jsonCtx(FORMATS.OPENAI_RESPONSES, FORMATS.ANTIGRAVITY, AG_BODY)
    );
    expect(result.success).toBe(true);
    const json = await result.response.json();
    expect(json.object).toBe("response");
    expect(json).not.toHaveProperty("choices");
    const fc = (json.output || []).find((o) => o.type === "function_call");
    expect(fc).toMatchObject({ name: "shell", arguments: "{\"cmd\":\"ls\"}" });
    expect(Number.isInteger(json.usage?.input_tokens)).toBe(true);
    expect(Number.isInteger(json.usage?.output_tokens)).toBe(true);
    expect(Number.isInteger(json.usage?.total_tokens)).toBe(true);
    expect(json.usage.input_tokens).toBeGreaterThan(0);
    expect(json.usage.output_tokens).toBeGreaterThan(0);
  });

  it("omits usage entirely when the upstream reports none", async () => {
    const noUsage = structuredClone(AG_BODY);
    delete noUsage.response.usageMetadata;
    const result = await handleNonStreamingResponse(
      jsonCtx(FORMATS.OPENAI_RESPONSES, FORMATS.ANTIGRAVITY, noUsage)
    );
    expect(result.success).toBe(true);
    const json = await result.response.json();
    expect(json.object).toBe("response");
    // Never emit Responses usage with null required fields — absence is valid.
    expect(json.usage === undefined || Number.isInteger(json.usage.input_tokens)).toBe(true);
  });

  it("converts Claude upstream JSON to a Responses body", () => {
    const claudeBody = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-6",
      content: [{ type: "text", text: "hi" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 50, output_tokens: 10 }
    };
    const out = translateNonStreamingResponse(claudeBody, FORMATS.CLAUDE, FORMATS.OPENAI_RESPONSES);
    expect(out.object).toBe("response");
    expect(out).not.toHaveProperty("choices");
    expect(Number.isInteger(out.usage.input_tokens)).toBe(true);
    expect(Number.isInteger(out.usage.output_tokens)).toBe(true);
  });

  it("keeps the chat.completion shape for a plain chat client on the same upstream", async () => {
    const result = await handleNonStreamingResponse(
      jsonCtx(FORMATS.OPENAI, FORMATS.ANTIGRAVITY, AG_BODY)
    );
    expect(result.success).toBe(true);
    const json = await result.response.json();
    expect(json.object).toBe("chat.completion");
    expect(Number.isInteger(json.usage?.prompt_tokens)).toBe(true);
  });
});

describe("Responses status mapping and usage edge semantics in both conversion paths", () => {
  const chatBodyWith = (mutate) => {
    const body = structuredClone(CHAT_TOOL_BODY);
    mutate(body);
    return body;
  };

  it("maps finish_reason=length to status incomplete with max_output_tokens", () => {
    const out = translateNonStreamingResponse(
      chatBodyWith((b) => { b.choices[0].finish_reason = "length"; }),
      FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES
    );
    expect(out.status).toBe("incomplete");
    expect(out.incomplete_details).toEqual({ reason: "max_output_tokens" });
  });

  it("maps unknown finish reasons to incomplete with the raw reason", () => {
    const out = translateNonStreamingResponse(
      chatBodyWith((b) => { b.choices[0].finish_reason = "content_filter"; }),
      FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES
    );
    expect(out.status).toBe("incomplete");
    expect(out.incomplete_details).toEqual({ reason: "content_filter" });
  });

  it("keeps stop and tool_calls as completed without incomplete_details", () => {
    for (const reason of ["stop", "tool_calls"]) {
      const out = translateNonStreamingResponse(
        chatBodyWith((b) => { b.choices[0].finish_reason = reason; }),
        FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES
      );
      expect(out.status).toBe("completed");
      expect(out.incomplete_details).toBeUndefined();
    }
  });

  it("still emits usage when only total_tokens is reported", () => {
    const out = translateNonStreamingResponse(
      chatBodyWith((b) => { b.usage = { total_tokens: 42 }; }),
      FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES
    );
    // Required usage fields stay integers (null fields crash strict
    // consumers); the reported total is preserved instead of dropped.
    expect(out.usage).toMatchObject({ input_tokens: 0, output_tokens: 0, total_tokens: 42 });
  });

  it("forwards audio and prediction token details", () => {
    const out = translateNonStreamingResponse(
      chatBodyWith((b) => {
        b.usage = {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
          prompt_tokens_details: { cached_tokens: 4, audio_tokens: 3 },
          completion_tokens_details: { reasoning_tokens: 2, accepted_prediction_tokens: 1, rejected_prediction_tokens: 6 },
        };
      }),
      FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES
    );
    expect(out.usage.input_tokens_details).toEqual({ cached_tokens: 4, audio_tokens: 3 });
    expect(out.usage.output_tokens_details).toEqual({
      reasoning_tokens: 2,
      accepted_prediction_tokens: 1,
      rejected_prediction_tokens: 6,
    });
  });

  const sseCtxWith = (sourceFormat, targetFormat, { finishReason = "tool_calls", withUsage = true } = {}) => {
    const encoder = new TextEncoder();
    const chunks = [
      'data: {"id":"chatcmpl-sse","object":"chat.completion.chunk","created":1700000000,"model":"gpt-x","choices":[{"delta":{"content":"hi"},"finish_reason":null}]}',
      `data: {"id":"chatcmpl-sse","object":"chat.completion.chunk","created":1700000000,"model":"gpt-x","choices":[{"delta":{},"finish_reason":"${finishReason}"}]}`,
    ];
    if (withUsage) {
      chunks.push('data: {"id":"chatcmpl-sse","object":"chat.completion.chunk","created":1700000000,"model":"gpt-x","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}');
    }
    chunks.push("data: [DONE]", "");
    return {
      providerResponse: new Response(new ReadableStream({
        start(controller) { controller.enqueue(encoder.encode(chunks.join("\n\n"))); controller.close(); }
      }), { headers: { "content-type": "text/event-stream" } }),
      sourceFormat,
      targetFormat,
      provider: "op-test-chat",
      model: "gpt-x",
      body: { model: "gpt-x", messages: [] },
      stream: false,
      requestStartTime: Date.now(),
      connectionId: "test-connection",
      clientRawRequest: { endpoint: "/v1/responses" },
      trackDone: vi.fn(),
      appendLog: vi.fn()
    };
  };

  it("forced-SSE path maps finish_reason=length the same way (parity)", async () => {
    const result = await handleForcedSSEToJson(
      sseCtxWith(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, { finishReason: "length" })
    );
    expect(result.success).toBe(true);
    const json = await result.response.json();
    expect(json.object).toBe("response");
    expect(json.status).toBe("incomplete");
    expect(json.incomplete_details).toEqual({ reason: "max_output_tokens" });
  });

  it("forced-SSE path omits usage when upstream reports none (parity)", async () => {
    const result = await handleForcedSSEToJson(
      sseCtxWith(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, { withUsage: false })
    );
    expect(result.success).toBe(true);
    const json = await result.response.json();
    expect(json.object).toBe("response");
    expect(json.usage).toBeUndefined();
  });
});

describe("Responses refusal conversion and usage parity", () => {
  const refusalText = "I cannot help with that request.";
  const responseBody = (body) => new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" }
  });
  const jsonContext = (body) => ({
    providerResponse: responseBody(body),
    sourceFormat: FORMATS.OPENAI_RESPONSES,
    targetFormat: FORMATS.OPENAI,
    provider: "op-test-chat",
    model: "gpt-x",
    body: { model: "gpt-x", input: "hi" },
    stream: false,
    requestStartTime: Date.now(),
    connectionId: "test-connection",
    clientRawRequest: { endpoint: "/v1/responses" },
    reqLogger: { logProviderResponse: vi.fn(), logConvertedResponse: vi.fn() },
    trackDone: vi.fn(),
    appendLog: vi.fn()
  });
  const sseContext = (chunks) => {
    const encoder = new TextEncoder();
    const raw = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}`).join("\n\n")}\n\ndata: [DONE]\n\n`;
    return {
      providerResponse: new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(raw));
          controller.close();
        }
      }), { headers: { "content-type": "text/event-stream" } }),
      sourceFormat: FORMATS.OPENAI_RESPONSES,
      targetFormat: FORMATS.OPENAI,
      provider: "op-test-chat",
      model: "gpt-x",
      body: { model: "gpt-x", messages: [] },
      stream: false,
      requestStartTime: Date.now(),
      connectionId: "test-connection",
      clientRawRequest: { endpoint: "/v1/responses" },
      trackDone: vi.fn(),
      appendLog: vi.fn()
    };
  };

  it("converts a Chat Completions refusal into a Responses refusal content part", () => {
    const body = structuredClone(CHAT_TOOL_BODY);
    body.choices[0] = {
      index: 0,
      message: { role: "assistant", content: null, refusal: refusalText },
      finish_reason: "content_filter"
    };

    const out = translateNonStreamingResponse(body, FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES);

    expect(out.status).toBe("incomplete");
    expect(out.incomplete_details).toEqual({ reason: "content_filter" });
    expect(out.output).toEqual([{
      type: "message",
      role: "assistant",
      content: [{ type: "refusal", refusal: refusalText }]
    }]);
  });

  it("preserves streamed refusal deltas through the forced-SSE JSON path", async () => {
    const result = await handleForcedSSEToJson(sseContext([
      { id: "chatcmpl-refusal", choices: [{ index: 0, delta: { refusal: "I cannot " }, finish_reason: null }] },
      { id: "chatcmpl-refusal", choices: [{ index: 0, delta: { refusal: "help with that request." }, finish_reason: null }] },
      { id: "chatcmpl-refusal", choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }] }
    ]));

    expect(result.success).toBe(true);
    const json = await result.response.json();
    expect(json.status).toBe("incomplete");
    expect(json.output[0].content).toEqual([{ type: "refusal", refusal: refusalText }]);
  });

  it("returns identical usage for JSON and forced-SSE Responses requests", async () => {
    const usage = {
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
      prompt_tokens_details: { cached_tokens: 4 },
      completion_tokens_details: { reasoning_tokens: 2 }
    };
    const body = {
      ...CHAT_TOOL_BODY,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage
    };
    const jsonResult = await handleNonStreamingResponse(jsonContext(body));
    const sseResult = await handleForcedSSEToJson(sseContext([
      { id: "chatcmpl-usage", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] },
      { id: "chatcmpl-usage", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { id: "chatcmpl-usage", choices: [], usage }
    ]));

    expect(jsonResult.success).toBe(true);
    expect(sseResult.success).toBe(true);
    const json = await jsonResult.response.json();
    const sse = await sseResult.response.json();
    expect(sse.usage).toEqual(json.usage);
    // Both paths apply the non-stream buffer + field filter identically.
    expect(sse.usage).toEqual({
      input_tokens: 2010,
      output_tokens: 5,
      total_tokens: 2015,
      input_tokens_details: { cached_tokens: 4 },
      output_tokens_details: { reasoning_tokens: 2 }
    });
  });
});
