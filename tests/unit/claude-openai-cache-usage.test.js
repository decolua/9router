import { expect, it } from "vitest";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { createSSEStream } from "../../open-sse/utils/stream.js";

async function streamUsage(format, events, options = {}) {
  const sse = events.map(data => `data: ${JSON.stringify(data)}\n\n`).join("");
  const stream = new Response(sse).body.pipeThrough(createSSEStream({
    targetFormat: format,
    sourceFormat: FORMATS.OPENAI,
    ...options,
  }));
  const text = await new Response(stream).text();
  const chunks = text.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
  expect(chunks.find(chunk => chunk.choices?.[0]?.finish_reason)?.choices[0].finish_reason).toBe("stop");
  return chunks.find(chunk => chunk.choices?.[0]?.finish_reason)?.usage;
}

it.each([
  [{ cache_read_input_tokens: 2400 }, {}, { cached_tokens: 2400 }, 2416],
  [{ cache_creation_input_tokens: 2400 }, {}, { cache_creation_tokens: 2400 }, 2416],
  [{}, {}, undefined, 16],
])("reports exact Claude stream usage for start %j and delta %j", async (start, delta, details, promptTokens) => {
  const usage = await streamUsage(FORMATS.CLAUDE, [
    { type: "message_start", message: { id: "msg_fixture", model: "claude-sonnet", usage: { input_tokens: 16, ...start } } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7, ...delta } },
    { type: "message_stop" },
  ]);
  expect(usage).toEqual({
    prompt_tokens: promptTokens,
    completion_tokens: 7,
    total_tokens: promptTokens + 7,
    ...(details ? { prompt_tokens_details: details } : {}),
  });
});

it("does not pad an estimated OpenAI passthrough finish", async () => {
  const usage = await streamUsage(FORMATS.OPENAI, [
    { id: "chatcmpl-fixture", choices: [{ delta: { content: "Hello" }, finish_reason: null }] },
    { id: "chatcmpl-fixture", choices: [{ delta: {}, finish_reason: "stop" }] },
  ], { mode: "passthrough", body: {} });
  expect(usage).toEqual({ prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, estimated: true });
});

it("keeps Claude cache usage when message_stop synthesizes the finish", async () => {
  const { claudeToOpenAIResponse } = await import("../../open-sse/translator/response/claude-to-openai.js");
  const [chunk] = claudeToOpenAIResponse({ type: "message_stop" }, {
    toolCalls: new Map(),
    usage: { input_tokens: 16, output_tokens: 7, cache_read_input_tokens: 2400 },
  });
  expect(chunk.usage).toEqual({ prompt_tokens: 2416, completion_tokens: 7, total_tokens: 2423, prompt_tokens_details: { cached_tokens: 2400 } });
});
