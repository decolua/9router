import { describe, expect, it } from "vitest";
import { initState, translateResponse } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { createSSEStream } from "../../open-sse/utils/stream.js";
import { canonicalizeUsage } from "../../open-sse/utils/usageTracking.js";
import { openAICompletionToClaudeMessage } from "../../open-sse/translator/concerns/claudeMessage.js";

const feed = (state, chunk) =>
  translateResponse(FORMATS.OPENAI, FORMATS.CLAUDE, chunk, state);

async function runSSE(chunks) {
  let completedUsage = null;
  let terminalCalls = 0;
  const stream = createSSEStream({
    targetFormat: FORMATS.OPENAI,
    sourceFormat: FORMATS.CLAUDE,
    provider: "openai-compatible",
    model: "deepseek-chat",
    body: { messages: [{ role: "user", content: "hi" }] },
    onTerminal: () => {
      terminalCalls++;
    },
    onStreamComplete: (_content, usage) => {
      completedUsage = usage;
    }
  });

  const encoder = new TextEncoder();
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();

  const readAll = (async () => {
    const decoder = new TextDecoder();
    let out = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
    return out;
  })();

  for (const chunk of chunks) {
    const line = typeof chunk === "string" ? chunk : `data: ${JSON.stringify(chunk)}\n\n`;
    await writer.write(encoder.encode(line));
  }
  await writer.close();

  const raw = await readAll;
  const events = [];
  for (const frame of raw.split("\n\n")) {
    const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
    if (!dataLine) continue;
    try {
      events.push(JSON.parse(dataLine.slice(6)));
    } catch { /* ignore */ }
  }
  return { events, completedUsage, terminalCalls };
}

describe("openai-to-claude cache token forwarding and usage trailers", () => {
  it("reads DeepSeek prompt_cache_hit_tokens on finish chunks", () => {
    const state = initState(FORMATS.CLAUDE);
    feed(state, { id: "c1", model: "deepseek-chat", choices: [{ delta: { content: "ok" } }] });
    const out = feed(state, {
      id: "c1",
      model: "deepseek-chat",
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 50000,
        completion_tokens: 120,
        prompt_cache_hit_tokens: 48000,
        prompt_cache_miss_tokens: 2000
      }
    });

    const delta = out.find((e) => e?.type === "message_delta");
    expect(delta.usage).toEqual({
      input_tokens: 2000,
      output_tokens: 120,
      cache_read_input_tokens: 48000
    });
  });

  it("defers message_delta on direct OpenAI->Claude streams until a trailing choices:[] usage chunk arrives", async () => {
    const { events, completedUsage, terminalCalls } = await runSSE([
      { id: "c2", model: "deepseek-chat", choices: [{ delta: { content: "hi" } }] },
      {
        id: "c2",
        model: "deepseek-chat",
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 104571,
          completion_tokens: 5434,
          completion_tokens_details: { reasoning_tokens: 5214 }
        }
      },
      {
        id: "c2",
        model: "deepseek-chat",
        choices: [],
        usage: {
          prompt_tokens: 104571,
          completion_tokens: 5434,
          prompt_tokens_details: { cached_tokens: 103552 },
          completion_tokens_details: { reasoning_tokens: 5214 }
        }
      },
      "data: [DONE]\n\n"
    ]);

    const deltas = events.filter((e) => e.type === "message_delta");
    const stops = events.filter((e) => e.type === "message_stop");
    expect(deltas).toHaveLength(1);
    expect(stops).toHaveLength(1);
    expect(terminalCalls).toBeGreaterThan(0);
    expect(deltas[0].usage).toEqual({
      input_tokens: 3019,
      output_tokens: 5434,
      cache_read_input_tokens: 103552
    });
    expect(canonicalizeUsage(completedUsage)).toEqual({
      prompt_tokens: 104571,
      completion_tokens: 5434,
      total_tokens: 110005,
      cached_tokens: 103552,
      cache_creation_input_tokens: 0,
      reasoning_tokens: 5214
    });
  });

  it("captures usage from a trailing choices:[] chunk when the finish_reason chunk omits usage", async () => {
    const { events, completedUsage, terminalCalls } = await runSSE([
      { id: "c3", model: "gpt-4o", choices: [{ delta: { content: "hello" } }] },
      { id: "c3", model: "gpt-4o", choices: [{ delta: {}, finish_reason: "stop" }] },
      {
        id: "c3",
        model: "gpt-4o",
        choices: [],
        usage: {
          prompt_tokens: 10000,
          completion_tokens: 50,
          prompt_tokens_details: { cached_tokens: 8500 }
        }
      },
      "data: [DONE]\n\n"
    ]);

    const deltas = events.filter((e) => e.type === "message_delta");
    expect(deltas).toHaveLength(1);
    expect(terminalCalls).toBeGreaterThan(0);
    expect(deltas[0].usage).toEqual({
      input_tokens: 3500,
      output_tokens: 50,
      cache_read_input_tokens: 8500
    });
    expect(canonicalizeUsage(completedUsage).cached_tokens).toBe(8500);
  });

  it("flushes deferred Claude completion at [DONE] when no trailing usage chunk is sent", async () => {
    const { events, terminalCalls } = await runSSE([
      { id: "c4", model: "deepseek-chat", choices: [{ delta: { content: "ok" } }] },
      {
        id: "c4",
        model: "deepseek-chat",
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 20000,
          completion_tokens: 80,
          prompt_cache_hit_tokens: 19000
        }
      },
      "data: [DONE]\n\n"
    ]);

    const deltas = events.filter((e) => e.type === "message_delta");
    const stops = events.filter((e) => e.type === "message_stop");
    expect(deltas).toHaveLength(1);
    expect(stops).toHaveLength(1);
    expect(terminalCalls).toBeGreaterThan(0);
    expect(deltas[0].usage).toEqual({
      input_tokens: 3000,
      output_tokens: 80,
      cache_read_input_tokens: 19000
    });
  });

  it("forwards cache tokens in non-streaming openAICompletionToClaudeMessage", () => {
    const msg = openAICompletionToClaudeMessage({
      id: "chatcmpl-123",
      model: "deepseek-chat",
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 12000,
        completion_tokens: 40,
        prompt_cache_hit_tokens: 10000
      }
    });
    expect(msg.usage).toEqual({
      input_tokens: 2000,
      output_tokens: 40,
      cache_read_input_tokens: 10000
    });

    const msgDetails = openAICompletionToClaudeMessage({
      id: "chatcmpl-124",
      model: "gpt-4o",
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 12000,
        completion_tokens: 40,
        prompt_tokens_details: { cached_tokens: 9000, cache_creation_tokens: 500 }
      }
    });
    expect(msgDetails.usage).toEqual({
      input_tokens: 2500,
      output_tokens: 40,
      cache_read_input_tokens: 9000,
      cache_creation_input_tokens: 500
    });
  });
});
