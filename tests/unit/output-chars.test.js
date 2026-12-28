import { describe, expect, it } from "vitest";
import { countOutputChars } from "../../open-sse/utils/outputChars.js";

describe("countOutputChars", () => {
  it.each([
    ["Claude text", { type: "content_block_delta", delta: { type: "text_delta", text: "hello" } }, 5],
    ["Claude thinking", { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hmm" } }, 3],
    ["Claude tool input", { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: '{"a":1}' } }, 7],
    ["OpenAI content", { choices: [{ delta: { content: "hello" } }] }, 5],
    ["OpenAI reasoning", { choices: [{ delta: { reasoning_content: "hmm" } }] }, 3],
    ["OpenRouter reasoning alias", { choices: [{ delta: { reasoning: "hmm" } }] }, 3],
    ["OpenAI tool arguments", { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "x", arguments: '{"a"' } }, { index: 1, function: { arguments: "12" } }] } }] }, 6],
    ["Responses text", { type: "response.output_text.delta", delta: "hello" }, 5],
    ["Responses tool arguments", { type: "response.function_call_arguments.delta", delta: "abc" }, 3],
    ["Gemini parts", { candidates: [{ content: { parts: [{ text: "hello" }, { thought: true, text: "hmm" }] } }] }, 8],
    ["Antigravity wrapper", { response: { candidates: [{ content: { parts: [{ functionCall: { name: "x", args: { a: 1 } } }] } }] } }, 7],
    ["Ollama message", { message: { content: "hello", thinking: "hmm" }, done: false }, 8],
    ["CommandCode text", { type: "text-delta", text: "hello" }, 5],
    ["CommandCode tool input", { type: "tool-input-delta", delta: "abc" }, 3],
  ])("counts %s", (_name, chunk, expected) => {
    expect(countOutputChars(chunk)).toBe(expected);
  });

  it.each([
    ["null", null],
    ["done sentinel", { done: true }],
    ["Claude ping", { type: "ping" }],
    ["Claude message_start", { type: "message_start", message: { role: "assistant", content: [] } }],
    ["usage-only chunk", { choices: [], usage: { completion_tokens: 9 } }],
    ["role-only chunk", { choices: [{ delta: { role: "assistant", content: null } }] }],
    ["Responses completion", { type: "response.completed", response: { output: [{ content: "full text" }] } }],
  ])("ignores %s", (_name, chunk) => {
    expect(countOutputChars(chunk)).toBe(0);
  });
});
