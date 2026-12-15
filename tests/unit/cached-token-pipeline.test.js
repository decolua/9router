import { beforeEach, describe, expect, it, vi } from "vitest";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { createSSEStream } from "../../open-sse/utils/stream.js";
import { estimateInputTokens } from "../../open-sse/utils/usageTracking.js";
import { handleChatCore } from "../../open-sse/handlers/chatCore.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { buildOnStreamComplete } from "../../open-sse/handlers/chatCore/streamingHandler.js";
import { extractUsageFromResponse, saveUsageStats } from "../../open-sse/handlers/chatCore/requestDetail.js";
import { handleForcedSSEToJson } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";
import { saveRequestUsage, saveRequestDetail } from "@/lib/usageDb.js";

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
}));
vi.mock("../../open-sse/executors/index.js", () => ({ getExecutor: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

const data = (chunk) => `data: ${JSON.stringify(chunk)}\n\n`;
const claudeUsage = {
  input_tokens: 1500, cache_read_input_tokens: 12000, cache_creation_input_tokens: 300, output_tokens: 42,
};
const claudeStream = [
  { type: "message_start", message: { id: "msg_test", usage: { ...claudeUsage, output_tokens: 1 } } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 42 } },
  { type: "message_stop" },
].map(data).join("");

const responsesUsage = {
  input_tokens: 25421, input_tokens_details: { cached_tokens: 24320 },
  output_tokens: 5, total_tokens: 25426,
};
const codexStream = "event: response.completed\n" + data({ type: "response.completed", response: { usage: responsesUsage } });

function context(provider, targetFormat, sourceFormat) {
  return {
    provider, model: "test-model", targetFormat, sourceFormat, requestStartTime: Date.now(),
    body: { messages: [] }, trackDone: vi.fn(), appendLog: vi.fn(),
  };
}

async function stream(raw, ctx) {
  const { onStreamComplete } = buildOnStreamComplete({ ...ctx, stream: true });
  const transform = createSSEStream({
    ...ctx, onStreamComplete, mode: ctx.targetFormat === ctx.sourceFormat ? "passthrough" : "translate",
  });
  return new Response(new Response(raw).body.pipeThrough(transform)).text();
}

function expectCounts(input, cached, written, output) {
  expect(saveRequestUsage).toHaveBeenCalledTimes(1);
  for (const save of [saveRequestUsage, saveRequestDetail]) {
    // Streaming writes a temporary detail before the completed one.
    expect(save.mock.lastCall[0].tokens).toMatchObject({
      prompt_tokens: input, cached_tokens: cached, cache_creation_input_tokens: written,
      completion_tokens: output,
    });
  }
}

describe("usage saved by the response pipeline", () => {
  it("keeps a JSON Responses write-only breakdown inside input", () => {
    const tokens = extractUsageFromResponse({ object: "response", usage: {
      input_tokens: 1500, output_tokens: 10, input_tokens_details: { cache_creation_tokens: 300 },
    } });
    saveUsageStats({ provider: "codex", tokens, silent: true });
    expect(saveRequestUsage.mock.lastCall[0].tokens).toMatchObject({
      prompt_tokens: 1500, completion_tokens: 10, cached_tokens: 0, cache_creation_input_tokens: 300,
    });
  });

  it.each([FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE])(
    "counts Claude cache exactly once for a %s streaming client", async (sourceFormat) => {
      await stream(claudeStream, context("claude", FORMATS.CLAUDE, sourceFormat));
      expectCounts(13800, 12000, 300, 42);
    },
  );

  it.each([FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, FORMATS.CLAUDE])(
    "keeps cached input when Codex SSE is buffered for a %s JSON client", async (sourceFormat) => {
      const result = await handleForcedSSEToJson({
        ...context("codex", FORMATS.OPENAI_RESPONSES, sourceFormat),
        providerResponse: new Response(codexStream, { headers: { "content-type": "text/event-stream" } }),
        stream: false,
      });
      expect(result.success).toBe(true);
      expectCounts(25421, 24320, 0, 5);
      const { usage } = await result.response.json();
      if (sourceFormat === FORMATS.OPENAI_RESPONSES) expect(usage).toEqual(responsesUsage);
      if (sourceFormat === FORMATS.OPENAI) expect(usage).toMatchObject({
        prompt_tokens: 25421, prompt_tokens_details: { cached_tokens: 24320 }, total_tokens: 25426,
      });
      if (sourceFormat === FORMATS.CLAUDE) expect(usage).toMatchObject({
        input_tokens: 1101, cache_read_input_tokens: 24320, output_tokens: 5,
      });
    },
  );

  it.each([true, false])("prefers real Chat usage after finish_reason (newline=%s)", async (newline) => {
    const raw = data({ choices: [{ delta: { content: "hi" } }] })
      + data({ choices: [{ delta: {}, finish_reason: "stop" }] })
      + data({ choices: [], usage: {
        prompt_tokens: 884, prompt_tokens_details: { cached_tokens: 768 }, completion_tokens: 37,
      } });
    await stream(newline ? raw : raw.trimEnd(), context("openai", FORMATS.OPENAI, FORMATS.OPENAI));
    expectCounts(884, 768, 0, 37);
  });

  it("keeps the client context buffer out of estimates stored for billing and limits", async () => {
    const ctx = context("openai", FORMATS.OPENAI, FORMATS.OPENAI);
    const input = estimateInputTokens(ctx.body);
    const result = await stream(data({ choices: [{ delta: { content: "abcd" } }] })
      + data({ choices: [{ delta: {}, finish_reason: "stop" }] }), ctx);
    expectCounts(input, 0, 0, 1);
    expect(saveRequestUsage.mock.lastCall[0].tokens.estimated).toBe(true);
    expect(result).toContain(`"prompt_tokens":${input + 2000}`);
  });

  it("counts a fully cached Claude request with zero native input and output", async () => {
    const raw = data({ type: "message_start", message: {
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 12000 },
    } }) + data({ type: "message_stop" });
    await stream(raw, context("claude", FORMATS.CLAUDE, FORMATS.OPENAI));
    expectCounts(12000, 12000, 0, 0);
  });

  it.each([[{}, 12500], [{ input_tokens: 0 }, 12000]])(
    "distinguishes absent and zero Claude input when cache arrives late (%j)", async (fields, total) => {
      const raw = data({ type: "message_start", message: { usage: { input_tokens: 500, output_tokens: 1 } } })
        + data({ type: "message_delta", delta: { stop_reason: "end_turn" },
          usage: { ...fields, cache_read_input_tokens: 12000, output_tokens: 10 } })
        + data({ type: "message_stop" });
      await stream(raw, context("claude", FORMATS.CLAUDE, FORMATS.OPENAI));
      expectCounts(total, 12000, 0, 10);
    },
  );

  it("does not fold Chat cache writes into prompt_tokens twice", async () => {
    const raw = data({ choices: [], usage: {
      prompt_tokens: 1500, prompt_tokens_details: { cache_creation_tokens: 300 }, completion_tokens: 25,
    } });
    await stream(raw, context("openai", FORMATS.OPENAI, FORMATS.OPENAI));
    expectCounts(1500, 0, 300, 25);
  });

  it("preserves a CRLF Responses trailer without an event line or final newline", async () => {
    const raw = data({ type: "response.created", response: { id: "resp_test" } }).replaceAll("\n", "\r\n")
      + data({ type: "response.done", response: { usage: {
        ...responsesUsage, output_tokens_details: { reasoning_tokens: 3 },
      } } }).trimEnd();
    const result = await handleForcedSSEToJson({
      ...context("codex", FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI),
      providerResponse: new Response(raw, { headers: { "content-type": "text/event-stream" } }),
      stream: false,
    });
    expectCounts(25421, 24320, 0, 5);
    expect(saveRequestUsage.mock.lastCall[0].tokens.reasoning_tokens).toBeUndefined();
    expect((await result.response.json()).usage.completion_tokens_details.reasoning_tokens).toBe(3);
  });
});

describe("Chat Completions API routing", () => {
  it.each([
    ["claude", "claude-opus-5-5", true, "text/event-stream", true],
    ["claude", "claude-opus-5-5", false, "application/json", false],
    ["claude", "claude-opus-5-5", undefined, "application/json", false],
    ["claude", "claude-opus-5-5", undefined, "*/*", true],
    ["codex", "gpt-6.1-terra", true, "text/event-stream", true],
    ["codex", "gpt-6.1-terra", false, "application/json", true],
    ["codex", "gpt-6.1-terra", undefined, "application/json", true],
    ["codex", "gpt-6.1-terra", undefined, "*/*", true],
  ])("tracks %s/%s with stream=%s and Accept=%s", async (provider, model, requestedStream, accept, upstreamStream) => {
    const body = { model, messages: [{ role: "user", content: "hello" }] };
    if (requestedStream !== undefined) body.stream = requestedStream;
    const execute = vi.fn(async ({ body: transformedBody, stream }) => {
      const response = stream
        ? new Response(provider === "codex" ? codexStream : claudeStream, { headers: { "content-type": "text/event-stream" } })
        : Response.json({ type: "message", content: [{ type: "text", text: "hi" }], usage: claudeUsage });
      return { response, transformedBody, url: "https://mock.invalid/", headers: {} };
    });
    getExecutor.mockReturnValue({ execute });
    const result = await handleChatCore({
      body, modelInfo: { provider, model }, credentials: { connectionId: "test" },
      connectionId: "test", apiKey: "test-key", userAgent: "test-client",
      clientRawRequest: {
        endpoint: "/v1/chat/completions", body,
        headers: { accept },
      },
    });
    expect(result.success).toBe(true);
    const text = await result.response.text();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0].stream).toBe(upstreamStream);
    expect(saveRequestUsage.mock.lastCall[0]).toMatchObject({ provider, model, apiKey: "test-key" });
    if (provider === "claude") expectCounts(13800, 12000, 300, 42);
    else expectCounts(25421, 24320, 0, 5);
    expect(text).toContain(`"cached_tokens":${provider === "claude" ? 12000 : 24320}`);
  });
});
