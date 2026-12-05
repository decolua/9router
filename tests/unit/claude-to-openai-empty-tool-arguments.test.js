// claude→openai stream: a tool call with no input must yield valid JSON arguments.
//
// Claude emits a `tool_use` block with `input: {}`, then no `input_json_delta`,
// then `content_block_stop`. The OpenAI-format stream therefore carries
// `arguments: ""` from `content_block_start` and nothing more, so clients that
// JSON-parse the joined arguments reject the call before the tool runs.
// The non-streaming path already sends `"{}"`; the stream must match. (#5955)
import { describe, it, expect } from "vitest";
import { claudeToOpenAIResponse } from "../../open-sse/translator/response/claude-to-openai.js";

const MESSAGE_START = {
  type: "message_start",
  message: { id: "msg_1", model: "claude-opus-5", role: "assistant", content: [], usage: { input_tokens: 1, output_tokens: 0 } },
};
const MESSAGE_DELTA = { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } };
const MESSAGE_STOP = { type: "message_stop" };

function runStream(events) {
  const state = { toolCalls: new Map() };
  const chunks = [];
  for (const ev of events) {
    const r = claudeToOpenAIResponse(ev, state);
    // Snapshot immediately: chunks may share a reference with mutable state,
    // but real SSE output is serialized as each chunk is emitted.
    if (r) chunks.push(...JSON.parse(JSON.stringify(r)));
  }
  return chunks;
}

// Join every streamed `arguments` fragment for a given tool-call index.
function joinedArguments(chunks, index = 0) {
  let args = "";
  for (const chunk of chunks) {
    for (const call of chunk.choices?.[0]?.delta?.tool_calls || []) {
      if ((call.index ?? 0) === index && typeof call.function?.arguments === "string") {
        args += call.function.arguments;
      }
    }
  }
  return args;
}

describe("claude→openai stream: tool call with no input (#5955)", () => {
  it("emits arguments \"{}\" when a tool_use block has no input_json_delta", () => {
    const chunks = runStream([
      MESSAGE_START,
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "ping", input: {} } },
      { type: "content_block_stop", index: 0 },
      MESSAGE_DELTA,
      MESSAGE_STOP,
    ]);

    const args = joinedArguments(chunks);
    expect(args).toBe("{}");
    // The joined stream must be valid JSON the client can parse.
    expect(() => JSON.parse(args)).not.toThrow();
  });

  it("does not append \"{}\" when the tool call already streamed real arguments", () => {
    const chunks = runStream([
      MESSAGE_START,
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_2", name: "search", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"q\":\"x\"}" } },
      { type: "content_block_stop", index: 0 },
      MESSAGE_DELTA,
      MESSAGE_STOP,
    ]);

    const args = joinedArguments(chunks);
    expect(args).toBe("{\"q\":\"x\"}");
    expect(() => JSON.parse(args)).not.toThrow();
  });
});
