import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {})
}));

const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { translateNonStreamingResponse, handleNonStreamingResponse } = await import("../../open-sse/handlers/chatCore/nonStreamingHandler.js");

// #3462: a non-streaming Claude client (POST /v1/messages, stream:false) must
// always receive an Anthropic Message body, whatever the provider format.
// Providers whose executors answer with a JSON body (Antigravity/Gemini
// generateContent, Responses-API JSON) used to leak the OpenAI
// chat.completion shape (or the raw Responses object) to Claude clients,
// which breaks Claude Code's permission classifier ("Classifier
// unavailable"). The forced-streaming fold (handleForcedSSEToJson) already
// converts correctly; the JSON path through translateNonStreamingResponse
// did not.

const geminiBody = {
  candidates: [{
    content: { role: "model", parts: [{ text: "<block>no</block>" }] },
    finishReason: "STOP",
    index: 0
  }],
  usageMetadata: { promptTokenCount: 255, candidatesTokenCount: 137, totalTokenCount: 392 },
  modelVersion: "claude-sonnet-4-6",
  responseId: "gem_resp_1"
};

const geminiToolBody = {
  candidates: [{
    content: { role: "model", parts: [{ functionCall: { name: "get_weather", args: { city: "Jakarta" } } }] },
    finishReason: "STOP",
    index: 0
  }],
  usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 12, totalTokenCount: 52 },
  modelVersion: "claude-sonnet-4-6",
  responseId: "gem_resp_2"
};

const responsesBody = {
  id: "resp_0b10ec39",
  object: "response",
  created_at: 1787369141,
  model: "gpt-5.5",
  status: "completed",
  output: [
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "<block>no</block>" }] }
  ],
  usage: { input_tokens: 255, output_tokens: 137, total_tokens: 392 }
};

const responsesToolBody = {
  id: "resp_tool_1",
  object: "response",
  created_at: 1787369142,
  model: "gpt-5.5",
  status: "completed",
  output: [
    { type: "function_call", call_id: "call_1", name: "get_weather", arguments: "{\"city\":\"Jakarta\"}" }
  ],
  usage: { input_tokens: 40, output_tokens: 12, total_tokens: 52 }
};

const openAIBody = {
  id: "chatcmpl_x",
  object: "chat.completion",
  created: 1787369141,
  model: "gpt-5.5",
  choices: [{ index: 0, message: { role: "assistant", content: "<block>no</block>" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 255, completion_tokens: 137, total_tokens: 392 }
};

function expectClaudeMessage(json, text) {
  expect(json.type).toBe("message");
  expect(json.role).toBe("assistant");
  expect(json).not.toHaveProperty("choices");
  expect(json.content).toEqual([{ type: "text", text }]);
  expect(json.stop_reason).toBe("end_turn");
  expect(json.stop_sequence).toBeNull();
  expect(json.usage.input_tokens).toBe(255);
  expect(json.usage.output_tokens).toBe(137);
}

describe("#3462 non-streaming Claude client receives Anthropic format", () => {
  it("converts an Antigravity JSON body instead of leaking chat.completion", () => {
    const json = translateNonStreamingResponse(geminiBody, FORMATS.ANTIGRAVITY, FORMATS.CLAUDE);
    expectClaudeMessage(json, "<block>no</block>");
    expect(json.model).toBe("claude-sonnet-4-6");
  });

  it("converts a Gemini JSON body with a functionCall into a tool_use block", () => {
    const json = translateNonStreamingResponse(geminiToolBody, FORMATS.GEMINI, FORMATS.CLAUDE);
    expect(json.type).toBe("message");
    expect(json.content).toEqual([
      { type: "tool_use", id: expect.any(String), name: "get_weather", input: { city: "Jakarta" } }
    ]);
    expect(json.stop_reason).toBe("tool_use");
  });

  it("converts a Responses API JSON body instead of leaking the raw object", () => {
    const json = translateNonStreamingResponse(responsesBody, FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE);
    expectClaudeMessage(json, "<block>no</block>");
    expect(json.id).toBe("resp_0b10ec39");
    expect(json.model).toBe("gpt-5.5");
  });

  it("converts Responses function_call items into tool_use blocks", () => {
    const json = translateNonStreamingResponse(responsesToolBody, FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE);
    expect(json.type).toBe("message");
    expect(json.content).toEqual([
      { type: "tool_use", id: "call_1", name: "get_weather", input: { city: "Jakarta" } }
    ]);
    expect(json.stop_reason).toBe("tool_use");
  });

  it("converts an already-OpenAI body that arrives under a Responses target (SSE fold fall-through)", () => {
    const json = translateNonStreamingResponse(openAIBody, FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE);
    expectClaudeMessage(json, "<block>no</block>");
  });

  it("converts an already-OpenAI body that arrives under an Antigravity target (SSE-parsed body)", () => {
    const json = translateNonStreamingResponse(openAIBody, FORMATS.ANTIGRAVITY, FORMATS.CLAUDE);
    expectClaudeMessage(json, "<block>no</block>");
  });

  it("keeps the OpenAI client shape for the same provider bodies", () => {
    const fromGemini = translateNonStreamingResponse(geminiBody, FORMATS.ANTIGRAVITY, FORMATS.OPENAI);
    expect(fromGemini.choices[0].message.content).toBe("<block>no</block>");
    const fromResponses = translateNonStreamingResponse(responsesBody, FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI);
    expect(fromResponses.choices[0].message.content).toBe("<block>no</block>");
    expect(fromResponses.object).toBe("chat.completion");
  });

  it("handler returns an Anthropic Message for an Antigravity JSON response", async () => {
    const result = await handleNonStreamingResponse({
      providerResponse: new Response(JSON.stringify(geminiBody), { headers: { "content-type": "application/json" } }),
      provider: "antigravity",
      model: "claude-sonnet-4-6",
      sourceFormat: FORMATS.CLAUDE,
      targetFormat: FORMATS.ANTIGRAVITY,
      body: { model: "ag/claude-sonnet-4-6", stream: false, messages: [] },
      stream: false,
      requestStartTime: Date.now(),
      connectionId: "test-connection",
      clientRawRequest: { endpoint: "/v1/messages" },
      reqLogger: { logProviderResponse: vi.fn(), logConvertedResponse: vi.fn() },
      trackDone: vi.fn(),
      appendLog: vi.fn()
    });
    expect(result.success).toBe(true);
    const json = await result.response.json();
    // Shape assertions only: the handler additionally runs the usage through
    // addBufferToUsage (a fixed tracking buffer applied to every format), so
    // exact token counts are asserted at the translator level above instead.
    expect(json.type).toBe("message");
    expect(json.role).toBe("assistant");
    expect(json).not.toHaveProperty("choices");
    expect(json.content).toEqual([{ type: "text", text: "<block>no</block>" }]);
    expect(json.stop_reason).toBe("end_turn");
    expect(json.usage.output_tokens).toBe(137);
    expect(json.usage.input_tokens).toBeGreaterThanOrEqual(255);
  });
});
