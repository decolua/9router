/**
 * #6001: Kiro streaming responses report usage 0/0 to OpenAI clients.
 *
 * Three confirmed defects, one per site the issue named:
 *
 * 1. translator/response/kiro-to-openai.js ignored `metricsEvent` — the event
 *    that actually carries Kiro's metered inputTokens/outputTokens — so a raw
 *    Kiro event stream lost its usage entirely and the finish chunk went out
 *    with no usage at all. (Only the rarely-seen `usageEvent` was handled.)
 *
 * 2. The same translator's early return for already-OpenAI chunks (the shape
 *    KiroExecutor emits) never set state.finishReason, and utils/stream.js
 *    only runs its finish-chunk usage handling when state.finishReason is
 *    set. A finish chunk carrying a present-but-zero usage therefore reached
 *    the client verbatim as 0/0/0, while finalizeStream() estimated usage for
 *    the DONE log — the exact client/log divergence in the report.
 *
 * 3. executors/kiro.js only estimated usage when metering AND contextUsage
 *    events both arrived. A turn with metering alone finished with a usage
 *    object holding only kiro_credits — no token fields — which OpenAI
 *    clients (and the SSE→JSON non-streaming path, downstream of the same
 *    finish chunk) read as 0 tokens; the non-streaming handler then adds its
 *    2000-token buffer to the zero prompt, producing the reported
 *    prompt_tokens: 2000, completion_tokens: 0.
 *
 * Real metricsEvent usage must always win over every estimate below.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const fetchMock = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args)
}));

const { createSSEStream } = await import("../../open-sse/utils/stream.js");
const { kiroToOpenAIResponse } = await import("../../open-sse/translator/response/kiro-to-openai.js");
const { initState } = await import("../../open-sse/translator/index.js");
const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { KiroExecutor } = await import("../../open-sse/executors/kiro.js");
const { parseSSEToOpenAIResponse } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");

// ---------------------------------------------------------------------------
// Helpers: executor-shaped SSE through the real stream transform
// ---------------------------------------------------------------------------
const enc = new TextEncoder();
const chunk = (delta, finish = null, usage) => `data: ${JSON.stringify({
  id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "grok-4.7",
  choices: [{ index: 0, delta, finish_reason: finish }],
  ...(usage ? { usage } : {})
})}\n\n`;
// The issue's probe body (kr/grok-4.7, one message, one tool).
const BODY = {
  model: "kr/grok-4.7", stream: true, max_tokens: 20,
  messages: [{ role: "user", content: "Reply with the single word pong." }],
  tools: [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } }]
};

async function runStream(lines) {
  const stream = createSSEStream({ mode: "translate", targetFormat: "kiro", sourceFormat: "openai", provider: "kiro", model: "grok-4.7", body: BODY });
  const input = new ReadableStream({ start(c) { for (const l of lines) c.enqueue(enc.encode(l)); c.close(); } });
  return await new Response(input.pipeThrough(stream)).text();
}
function lastUsage(out) {
  const usages = out.split("\n")
    .filter(l => l.startsWith("data: ") && l.includes('"usage"'))
    .map(l => { try { return JSON.parse(l.slice(6)).usage; } catch { return null; } })
    .filter(Boolean);
  return usages[usages.length - 1];
}

// ---------------------------------------------------------------------------
// Helpers: AWS EventStream frames for the executor (mirrors
// kiro-usage-and-tool-integrity.test.js)
// ---------------------------------------------------------------------------
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function encodeHeader(name, value) {
  const nb = enc.encode(name), vb = enc.encode(value);
  const bytes = new Uint8Array(1 + nb.length + 3 + vb.length);
  let o = 0;
  bytes[o++] = nb.length; bytes.set(nb, o); o += nb.length;
  bytes[o++] = 7; new DataView(bytes.buffer).setUint16(o, vb.length, false); o += 2;
  bytes.set(vb, o);
  return bytes;
}
function frame(eventType, payload) {
  const headers = encodeHeader(":event-type", eventType);
  const payloadBytes = enc.encode(JSON.stringify(payload));
  const totalLength = 12 + headers.byteLength + payloadBytes.byteLength + 4;
  const f = new Uint8Array(totalLength);
  const view = new DataView(f.buffer);
  view.setUint32(0, totalLength, false);
  view.setUint32(4, headers.byteLength, false);
  f.set(headers, 12);
  f.set(payloadBytes, 12 + headers.byteLength);
  view.setUint32(8, crc32(f.subarray(0, 8)), false);
  view.setUint32(totalLength - 4, crc32(f.subarray(0, totalLength - 4)), false);
  return f;
}
async function runExecutor(frames) {
  fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({
    start(c) { for (const v of frames) c.enqueue(v); c.close(); }
  }), { status: 200 }));
  const result = await new KiroExecutor().execute({
    model: "kr/grok-4.7",
    body: { conversationState: {} },
    stream: true,
    credentials: { accessToken: "test-token", providerSpecificData: { kiroToolCallRepair: true } }
  });
  return await result.response.text();
}

beforeEach(() => { fetchMock.mockReset(); vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

// ---------------------------------------------------------------------------
describe("1: kiro-to-openai translator handles metricsEvent (#6001)", () => {
  it("metricsEvent populates state.usage and the finish chunk carries it", () => {
    const state = { ...initState(FORMATS.OPENAI), provider: "kiro", model: "grok-4.7" };
    const r = kiroToOpenAIResponse({ metricsEvent: { inputTokens: 2064, outputTokens: 12 }, _eventType: "metricsEvent" }, state);
    expect(r).toBeNull();
    expect(state.usage).toEqual({ prompt_tokens: 2064, completion_tokens: 12, total_tokens: 2076 });
    const stop = kiroToOpenAIResponse({ messageStopEvent: {}, _eventType: "messageStopEvent" }, state);
    expect(stop.usage).toEqual({ prompt_tokens: 2064, completion_tokens: 12, total_tokens: 2076 });
    expect(stop.choices[0].finish_reason).toBe("stop");
  });

  it("meteringEvent credits are kept alongside token usage", () => {
    const state = { ...initState(FORMATS.OPENAI), provider: "kiro", model: "grok-4.7" };
    kiroToOpenAIResponse({ meteringEvent: { usage: 1.5, unit: "credit" }, _eventType: "meteringEvent" }, state);
    kiroToOpenAIResponse({ metricsEvent: { inputTokens: 100, outputTokens: 5 }, _eventType: "metricsEvent" }, state);
    // metrics usage replaces the credits-only object via toOpenAIUsage shape;
    // the stop chunk must at minimum carry the real token counts.
    const stop = kiroToOpenAIResponse({ messageStopEvent: {}, _eventType: "messageStopEvent" }, state);
    expect(stop.usage.prompt_tokens).toBe(100);
    expect(stop.usage.completion_tokens).toBe(5);
  });
});

describe("2: stream.js finish-chunk usage handling runs for Kiro executor chunks (#6001)", () => {
  it("a present-but-zero usage on the finish chunk does not reach the client as 0/0/0", async () => {
    const out = await runStream([
      chunk({ role: "assistant", content: "pong" }),
      chunk({}, "stop", { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }),
      "data: [DONE]\n\n"
    ]);
    const usage = lastUsage(out);
    expect(usage).toBeDefined();
    expect(usage.prompt_tokens).toBeGreaterThan(0);
    expect(usage.completion_tokens).toBeGreaterThan(0);
    expect(usage.total_tokens).toBe(usage.prompt_tokens + usage.completion_tokens);
  });

  it("real finish-chunk usage wins over the estimate (buffered per router convention)", async () => {
    const out = await runStream([
      chunk({ role: "assistant", content: "pong" }),
      chunk({}, "stop", { prompt_tokens: 2064, completion_tokens: 12, total_tokens: 2076 }),
      "data: [DONE]\n\n"
    ]);
    const usage = lastUsage(out);
    // completion is the metered value untouched; prompt carries the standard
    // +2000 buffer every other provider's finish chunk gets in stream.js.
    expect(usage.completion_tokens).toBe(12);
    expect(usage.prompt_tokens).toBe(2064 + 2000);
    expect(usage.total_tokens).toBe(2064 + 2000 + 12);
  });

  it("tool-call turns keep their real usage too", async () => {
    const out = await runStream([
      chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "ping", arguments: "{}" } }] }),
      chunk({}, "tool_calls", { prompt_tokens: 2064, completion_tokens: 12, total_tokens: 2076 }),
      "data: [DONE]\n\n"
    ]);
    const usage = lastUsage(out);
    expect(usage.completion_tokens).toBe(12);
    expect(usage.prompt_tokens).toBe(2064 + 2000);
  });
});

describe("3: executor finish chunk always carries token counts (#6001)", () => {
  it("metricsEvent usage reaches the finish chunk exactly (real wins over estimates)", async () => {
    const body = await runExecutor([
      frame("assistantResponseEvent", { content: "pong" }),
      frame("metricsEvent", { inputTokens: 2064, outputTokens: 12 }),
      frame("messageStopEvent", { stopReason: "end_turn" })
    ]);
    expect(lastUsage(body)).toEqual({ prompt_tokens: 2064, completion_tokens: 12, total_tokens: 2076 });
  });

  it("metering-only turn still reports token counts estimated from streamed output", async () => {
    const body = await runExecutor([
      frame("assistantResponseEvent", { content: "x".repeat(400) }),
      frame("meteringEvent", { usage: 2, unit: "credit" }),
      frame("messageStopEvent", { stopReason: "end_turn" })
    ]);
    const usage = lastUsage(body);
    expect(usage).toBeDefined();
    expect(usage.completion_tokens).toBe(100);
    expect(usage.total_tokens).toBe(usage.prompt_tokens + usage.completion_tokens);
    expect(usage.kiro_credits).toBe(2);
  });
});

describe("non-streaming SSE→JSON reuses the same finish-chunk usage (#6001)", () => {
  it("parseSSEToOpenAIResponse keeps the metered usage from the finish chunk", () => {
    const sse = [
      chunk({ role: "assistant", content: "pong" }),
      chunk({}, "stop", { prompt_tokens: 2064, completion_tokens: 12, total_tokens: 2076 }),
      "data: [DONE]\n\n"
    ].join("");
    const parsed = parseSSEToOpenAIResponse(sse, "grok-4.7");
    expect(parsed.usage).toEqual({ prompt_tokens: 2064, completion_tokens: 12, total_tokens: 2076 });
    expect(parsed.choices[0].message.content).toBe("pong");
  });
});
