// Regression for #6101 — OpenAI-compatible streams often report usage in a
// trailing chunk with no content (either `choices: []` or an empty delta).
// That chunk was dropped by the valuable-content gate before usage was
// extracted, so successful responses were recorded as 0/0 tokens.
import { describe, it, expect } from "vitest";

import { createSSEStream } from "../../open-sse/utils/stream.js";

const sse = (value) => `data: ${JSON.stringify(value)}\n\n`;

const contentChunk = (content) => ({
  id: "chatcmpl-abc12345",
  object: "chat.completion.chunk",
  created: 1700000000,
  model: "m",
  choices: [{ index: 0, delta: { content }, finish_reason: null }],
});

const finishChunk = () => ({
  id: "chatcmpl-abc12345",
  object: "chat.completion.chunk",
  created: 1700000000,
  model: "m",
  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
});

async function run(payload, { body = { messages: [{ role: "user", content: "hi" }] } } = {}) {
  let completed = null;
  const stream = createSSEStream({
    mode: "passthrough",
    provider: "openai",
    body,
    onStreamComplete: (_content, usage) => {
      completed = usage;
    },
  });

  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const readPromise = (async () => {
    let out = "";
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
    return out;
  })();

  await writer.write(new TextEncoder().encode(payload));
  await writer.close();
  const output = await readPromise;
  return { completed, output };
}

const USAGE = { prompt_tokens: 1200, completion_tokens: 34, total_tokens: 1234 };

describe("passthrough usage-only trailer", () => {
  it("records usage from a trailing chunk with empty choices", async () => {
    const payload =
      sse(contentChunk("hello")) +
      sse(finishChunk()) +
      sse({ id: "chatcmpl-abc12345", object: "chat.completion.chunk", created: 1700000000, model: "m", choices: [], usage: USAGE }) +
      "data: [DONE]\n\n";

    const { completed } = await run(payload);

    expect(completed).toMatchObject({ prompt_tokens: USAGE.prompt_tokens, completion_tokens: USAGE.completion_tokens });
    expect(completed.estimated).toBeUndefined();
  });

  it("records usage from a trailing chunk with an empty delta", async () => {
    const payload =
      sse(contentChunk("hello")) +
      sse(finishChunk()) +
      sse({
        id: "chatcmpl-abc12345",
        object: "chat.completion.chunk",
        created: 1700000000,
        model: "m",
        choices: [{ index: 0, delta: {}, finish_reason: null }],
        usage: USAGE,
      }) +
      "data: [DONE]\n\n";

    const { completed } = await run(payload);

    expect(completed).toMatchObject({ prompt_tokens: USAGE.prompt_tokens, completion_tokens: USAGE.completion_tokens });
    expect(completed.estimated).toBeUndefined();
  });

  it("still reports 0/0-style empty usage for a genuinely empty stream", async () => {
    const payload = "data: [DONE]\n\n";

    let calls = 0;
    let completed = null;
    const stream = createSSEStream({
      mode: "passthrough",
      provider: "openai",
      body: { messages: [{ role: "user", content: "hi" }] },
      onStreamComplete: (_content, usage) => {
        calls += 1;
        completed = usage;
      },
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const drain = (async () => {
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
      }
    })();
    await writer.write(new TextEncoder().encode(payload));
    await writer.close();
    await drain;

    expect(calls).toBe(1);
    expect(completed ?? null).toBeNull();
  });
});
