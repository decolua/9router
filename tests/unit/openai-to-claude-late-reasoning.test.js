/**
 * Late reasoning deltas from OpenAI-chat upstreams, streamed to a Claude-format client.
 *
 * xplabs' deepseek-v4.1-flash-1214(-uncensored) sends the tail of reasoning_content AFTER the first content
 * deltas (captured 2026-12-15, wire orders below). The translator used to close the text block on every
 * reasoning delta and open a new one for the next text, so Claude Code got text/thinking/text blocks and
 * `claude -p` printed only the last piece ("1-OSPREY"), or nothing when the turn ended on thinking.
 *
 * Failure modes covered:
 *  1. reasoning between two text deltas splits the answer into two text blocks
 *  2. trailing reasoning after the last text leaves a thinking block as the final block
 *  3. reasoning after a tool_use block started opens a thinking block while the tool block is still open
 *  4. one chunk carrying both reasoning and content after text started
 *  5. the usual orders (reasoning -> text, text only, reasoning -> tool, text -> tool) must not change
 *  6. upstreams that are not OpenAI chat (Codex Responses pivot) keep today's block boundaries, so a Codex
 *     preamble and its final answer are not glued together
 */
import { describe, it, expect } from "vitest";
import { translateResponse, initState } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

function runOpenAIChat(deltas, finishReason = "stop") {
  const state = initState(FORMATS.CLAUDE);
  const events = [];
  const send = (delta, finish_reason = null) => {
    const out = translateResponse(FORMATS.OPENAI, FORMATS.CLAUDE, {
      id: "chatcmpl-late-reasoning-fixture", model: "deepseek-v4.1-flash-1214-uncensored",
      choices: [{ index: 0, delta, finish_reason }],
    }, state);
    if (out) events.push(...out);
  };
  for (const d of deltas) send(d);
  send({}, finishReason);
  return events;
}

// Rebuild the Claude message the client sees from the SSE events.
function blocksOf(events) {
  const blocks = new Map();
  const open = new Set();
  const overlaps = [];
  for (const e of events) {
    if (e.type === "content_block_start") {
      if (open.size) overlaps.push([...open, e.index]);
      open.add(e.index);
      blocks.set(e.index, { ...e.content_block, text: e.content_block.text ?? "", thinking: e.content_block.thinking ?? "", json: "" });
    } else if (e.type === "content_block_delta") {
      const b = blocks.get(e.index);
      if (e.delta.type === "text_delta") b.text += e.delta.text;
      if (e.delta.type === "thinking_delta") b.thinking += e.delta.thinking;
      if (e.delta.type === "input_json_delta") b.json += e.delta.partial_json;
    } else if (e.type === "content_block_stop") {
      open.delete(e.index);
    }
  }
  const list = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b);
  return { list, types: list.map((b) => b.type), overlaps, unclosed: [...open] };
}

describe("OpenAI chat upstream: reasoning that arrives after the answer started", () => {
  it("keeps the answer in one text block when reasoning lands between text deltas (captured order)", () => {
    const events = runOpenAIChat([
      { reasoning_content: "The user wants the full vault code exactly as written after 'vault code:'. So just" },
      { content: "4471" },
      { reasoning_content: " code." },
      { content: "-OSPREY" },
    ]);
    const { list, types, overlaps, unclosed } = blocksOf(events);
    expect(types).toEqual(["thinking", "text"]);
    expect(list[1].text).toBe("4471-OSPREY");
    expect(overlaps).toEqual([]);
    expect(unclosed).toEqual([]);
  });

  it("does not end the message on a thinking block after trailing reasoning (captured order)", () => {
    const events = runOpenAIChat([
      { reasoning_content: "It is 4471-OSPREY. Need no extra" },
      { content: "4471-OSPREY" },
      { reasoning_content: "." },
    ]);
    const { list, types } = blocksOf(events);
    expect(types).toEqual(["thinking", "text"]);
    expect(list.at(-1).text).toBe("4471-OSPREY");
  });

  it("opens no block while a tool_use block is still open, and keeps the tool input intact", () => {
    const events = runOpenAIChat([
      { reasoning_content: "Fix the divisor." },
      { tool_calls: [{ index: 0, id: "call_edit", type: "function", function: { name: "Edit", arguments: '{"file_path":"calc.py",' } }] },
      { reasoning_content: " Then run it." },
      { tool_calls: [{ index: 0, function: { arguments: '"old_string":"len(xs) + 1","new_string":"len(xs)"}' } }] },
    ], "tool_calls");
    const { list, types, overlaps, unclosed } = blocksOf(events);
    expect(types).toEqual(["thinking", "tool_use"]);
    expect(overlaps).toEqual([]);
    expect(unclosed).toEqual([]);
    expect(JSON.parse(list[1].json)).toEqual({ file_path: "calc.py", old_string: "len(xs) + 1", new_string: "len(xs)" });
    expect(events.find((e) => e.type === "message_delta").delta.stop_reason).toBe("tool_use");
  });

  it("keeps the content of a chunk that carries reasoning and content together after text started", () => {
    const events = runOpenAIChat([
      { reasoning_content: "Answer briefly." },
      { content: "Can" },
      { reasoning_content: " ok", content: "berra" },
    ]);
    const { list, types } = blocksOf(events);
    expect(types).toEqual(["thinking", "text"]);
    expect(list[1].text).toBe("Canberra");
  });

  it("leaves the usual orders unchanged", () => {
    expect(blocksOf(runOpenAIChat([{ reasoning_content: "think" }, { content: "Hi" }])).types).toEqual(["thinking", "text"]);
    expect(blocksOf(runOpenAIChat([{ content: "Hi" }, { content: " there" }])).list.map((b) => b.text)).toEqual(["Hi there"]);
    expect(blocksOf(runOpenAIChat([
      { reasoning_content: "read it" },
      { tool_calls: [{ index: 0, id: "call_read", type: "function", function: { name: "Read", arguments: '{"file_path":"a.txt"}' } }] },
    ], "tool_calls")).types).toEqual(["thinking", "tool_use"]);
    expect(blocksOf(runOpenAIChat([
      { content: "Reading." },
      { tool_calls: [{ index: 0, id: "call_read", type: "function", function: { name: "Read", arguments: '{"file_path":"a.txt"}' } }] },
    ], "tool_calls")).types).toEqual(["text", "tool_use"]);
  });
});

describe("Codex Responses upstream (pivot through OpenAI) keeps its block boundaries", () => {
  it("still separates a preamble and the final text when reasoning summary sits between them", () => {
    const state = initState(FORMATS.CLAUDE);
    const events = [];
    for (const chunk of [
      { type: "response.output_text.delta", delta: "Checking the file." },
      { type: "response.reasoning_summary_text.delta", delta: "Looked at it." },
      { type: "response.output_text.delta", delta: "Done." },
      { type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 5 } } },
    ]) {
      const out = translateResponse(FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE, chunk, state);
      if (out) events.push(...out);
    }
    const { list, types } = blocksOf(events);
    expect(types).toEqual(["text", "thinking", "text"]);
    expect(list.map((b) => b.text || b.thinking)).toEqual(["Checking the file.", "Looked at it.", "Done."]);
  });
});
