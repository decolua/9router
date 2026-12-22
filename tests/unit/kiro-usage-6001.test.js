// Regression for #6001 — Kiro streaming responses report usage 0/0 to
// OpenAI clients, and non-streaming reports prompt_tokens:2000/completion:0.
//
// The Kiro executor already converts metricsEvent into real
// prompt_tokens/completion_tokens on the finish chunk. The loss happens
// downstream between the executor and the client.
import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
}));

const { createSSEStream } = await import("../../open-sse/utils/stream.js");
const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { kiroToOpenAIResponse } = await import("../../open-sse/translator/response/kiro-to-openai.js");
const { parseSSEToOpenAIResponse } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");

const enc = new TextEncoder();

async function collect(stream, lines) {
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const decoder = new TextDecoder();
  let out = "";
  const pump = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
  })();
  for (const line of lines) await writer.write(enc.encode(line));
  await writer.close();
  await pump;
  return out;
}

function sse(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

// Exactly what KiroExecutor.transformEventStreamToSSE emits for a tool turn:
// content/tool chunks have NO usage; only the finish chunk carries it.
function executorLines({ usage, finishReason = "tool_calls", toolTurn = true }) {
  const lines = [];
  if (toolTurn) {
    lines.push(sse({
      id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "grok-4.7",
      choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "ping", arguments: "{}" } }] }, finish_reason: null }],
    }));
  } else {
    lines.push(sse({
      id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "grok-4.7",
      choices: [{ index: 0, delta: { role: "assistant", content: "pong" }, finish_reason: null }],
    }));
  }
  const finish = {
    id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "grok-4.7",
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
  };
  if (usage !== undefined) finish.usage = usage;
  lines.push(sse(finish));
  lines.push("data: [DONE]\n\n");
  return lines;
}

function finishUsageOf(sseText) {
  const usages = sseText.split("\n")
    .filter((l) => l.startsWith("data: ") && l.includes('"usage"'))
    .map((l) => { try { return JSON.parse(l.slice(6)).usage; } catch { return null; } })
    .filter(Boolean);
  return usages[usages.length - 1];
}

const REAL = { prompt_tokens: 2064, completion_tokens: 12, total_tokens: 2076 };

describe("#6001 streaming: kiro -> openai (translate mode)", () => {
  it("tool turn: real metrics usage reaches the finish chunk", async () => {
    const stream = createSSEStream({
      mode: "translate", targetFormat: FORMATS.KIRO, sourceFormat: FORMATS.OPENAI,
      provider: "kiro", model: "grok-4.7",
      body: { model: "kr/grok-4.7", messages: [{ role: "user", content: "Reply with the single word pong." }] },
    });
    const out = await collect(stream, executorLines({ usage: REAL }));
    // Client-facing usage carries the standard +2000 buffer (addBufferToUsage),
    // same as every other provider; completion is untouched.
    expect(finishUsageOf(out)?.prompt_tokens).toBe(2064 + 2000);
    expect(finishUsageOf(out)?.completion_tokens).toBe(12);
    expect(finishUsageOf(out)?.total_tokens).toBe(2076 + 2000);
  });

  it("plain-text turn: real metrics usage reaches the finish chunk", async () => {
    const stream = createSSEStream({
      mode: "translate", targetFormat: FORMATS.KIRO, sourceFormat: FORMATS.OPENAI,
      provider: "kiro", model: "grok-4.7",
      body: { model: "kr/grok-4.7", messages: [{ role: "user", content: "ping" }] },
    });
    const out = await collect(stream, executorLines({ usage: REAL, finishReason: "stop", toolTurn: false }));
    expect(finishUsageOf(out)?.prompt_tokens).toBe(2064 + 2000);
  });

  it("zero usage on finish chunk does not suppress estimate for tool turns", async () => {
    const stream = createSSEStream({
      mode: "translate", targetFormat: FORMATS.KIRO, sourceFormat: FORMATS.OPENAI,
      provider: "kiro", model: "grok-4.7",
      body: { model: "kr/grok-4.7", messages: [{ role: "user", content: "ping" }] },
    });
    const out = await collect(stream, executorLines({ usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }));
    const usage = finishUsageOf(out);
    // Not 0/0: a tool-call turn must not estimate as zero output tokens, and
    // the input estimate must come from the request body.
    expect(usage).toBeTruthy();
    expect(usage.completion_tokens).toBeGreaterThan(0);
    expect(usage.prompt_tokens).toBeGreaterThan(0);
  });
});

describe("#6001 translator: raw metricsEvent", () => {
  it("maps metricsEvent inputTokens/outputTokens into state.usage", () => {
    const state = { chunkIndex: 0 };
    kiroToOpenAIResponse(
      { _eventType: "metricsEvent", metricsEvent: { inputTokens: 2064, outputTokens: 12 } },
      state,
    );
    expect(state.usage).toMatchObject({ prompt_tokens: 2064, completion_tokens: 12, total_tokens: 2076 });
  });

  it("messageStopEvent chunk carries state.usage set by metricsEvent", () => {
    const state = { chunkIndex: 0 };
    kiroToOpenAIResponse(
      { _eventType: "metricsEvent", metricsEvent: { inputTokens: 2064, outputTokens: 12 } },
      state,
    );
    const chunk = kiroToOpenAIResponse({ _eventType: "messageStopEvent", messageStopEvent: {} }, state);
    expect(chunk.usage).toMatchObject({ prompt_tokens: 2064, completion_tokens: 12 });
  });
});

describe("#6001 adversarial: adjacent paths unchanged", () => {
  it("passthrough mode still forwards executor finish usage", async () => {
    const stream = createSSEStream({
      mode: "passthrough", provider: "kiro", model: "grok-4.7",
      body: { model: "kr/grok-4.7", messages: [{ role: "user", content: "ping" }] },
    });
    const out = await collect(stream, executorLines({ usage: REAL }));
    expect(finishUsageOf(out)?.prompt_tokens).toBeGreaterThan(0);
    expect(finishUsageOf(out)?.completion_tokens).toBe(12);
  });

  it("kiro -> claude direct route keeps real usage on message_delta", async () => {
    const stream = createSSEStream({
      mode: "translate", targetFormat: FORMATS.KIRO, sourceFormat: FORMATS.CLAUDE,
      provider: "kiro", model: "grok-4.7",
      body: { model: "kr/grok-4.7", messages: [{ role: "user", content: "ping" }] },
    });
    const out = await collect(stream, executorLines({ usage: REAL, finishReason: "stop", toolTurn: false }));
    const deltas = out.split("\n").filter((l) => l.includes('"message_delta"')).map((l) => JSON.parse(l.replace(/^event: message_delta\s*/, "").replace(/^data: /, "")));
    expect(deltas.length).toBeGreaterThan(0);
    expect(deltas[deltas.length - 1].usage.input_tokens).toBeGreaterThan(0);
    expect(deltas[deltas.length - 1].usage.output_tokens).toBe(12);
  });

  it("finish chunk with NO usage and tool-only turn estimates > 0 output", async () => {
    const stream = createSSEStream({
      mode: "translate", targetFormat: FORMATS.KIRO, sourceFormat: FORMATS.OPENAI,
      provider: "kiro", model: "grok-4.7",
      body: { model: "kr/grok-4.7", messages: [{ role: "user", content: "ping" }] },
    });
    const out = await collect(stream, executorLines({ usage: undefined }));
    expect(finishUsageOf(out)?.completion_tokens).toBeGreaterThan(0);
  });

  it("metricsEvent with zero counts does not fabricate usage", () => {
    const state = { chunkIndex: 0 };
    kiroToOpenAIResponse({ _eventType: "metricsEvent", metricsEvent: { inputTokens: 0, outputTokens: 0 } }, state);
    expect(state.usage).toBeUndefined();
  });
});

describe("#6001 non-streaming: SSE-to-JSON keeps executor usage", () => {
  it("finish-chunk usage survives aggregation", () => {
    const raw = executorLines({ usage: REAL }).join("");
    const parsed = parseSSEToOpenAIResponse(raw, "grok-4.7");
    expect(parsed.usage).toMatchObject({ prompt_tokens: 2064, completion_tokens: 12, total_tokens: 2076 });
  });
});

describe("#6001 non-streaming: zero usage is dropped, not buffered into 2000/0", () => {
  it("handleNonStreamingResponse strips all-zero usage", async () => {
    const { handleNonStreamingResponse } = await import("../../open-sse/handlers/chatCore/nonStreamingHandler.js");
    const sseText = executorLines({ usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }).join("");
    const providerResponse = new Response(sseText, { status: 200, headers: { "content-type": "text/event-stream" } });
    const result = await handleNonStreamingResponse({
      providerResponse, provider: "kiro", model: "grok-4.7",
      sourceFormat: FORMATS.OPENAI, targetFormat: FORMATS.KIRO,
      body: { model: "kr/grok-4.7", messages: [{ role: "user", content: "ping" }] },
      stream: false, translatedBody: null, finalBody: null,
      requestStartTime: Date.now(), connectionId: null, apiKey: null,
      clientRawRequest: {}, onRequestSuccess: null,
      reqLogger: { logProviderResponse: () => {}, logConvertedResponse: () => {} },
      toolNameMap: null, customToolNames: null,
      appendLog: () => {}, trackDone: () => {},
    });
    const body = await result.response.json();
    expect(body.usage).toBeUndefined();
  });

  it("handleNonStreamingResponse buffers real usage (prompt +2000, completion intact)", async () => {
    const { handleNonStreamingResponse } = await import("../../open-sse/handlers/chatCore/nonStreamingHandler.js");
    const sseText = executorLines({ usage: REAL }).join("");
    const providerResponse = new Response(sseText, { status: 200, headers: { "content-type": "text/event-stream" } });
    const result = await handleNonStreamingResponse({
      providerResponse, provider: "kiro", model: "grok-4.7",
      sourceFormat: FORMATS.OPENAI, targetFormat: FORMATS.KIRO,
      body: { model: "kr/grok-4.7", messages: [{ role: "user", content: "ping" }] },
      stream: false, translatedBody: null, finalBody: null,
      requestStartTime: Date.now(), connectionId: null, apiKey: null,
      clientRawRequest: {}, onRequestSuccess: null,
      reqLogger: { logProviderResponse: () => {}, logConvertedResponse: () => {} },
      toolNameMap: null, customToolNames: null,
      appendLog: () => {}, trackDone: () => {},
    });
    const body = await result.response.json();
    expect(body.usage.prompt_tokens).toBe(2064 + 2000);
    expect(body.usage.completion_tokens).toBe(12);
  });
});
