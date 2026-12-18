// Some OpenAI-compatible providers stream complete tool_calls deltas and then
// finish the choice with "stop" instead of "tool_calls". Seen live on kiraai
// (deepseek-v4.1-flash-free): reasoning, a short preamble ("Let me check..."),
// the tool calls, then finish_reason "stop".
//
// Clients trust the finish reason. OpenClaw drops the calls when the turn also
// has text and ends the turn on the preamble; the openai→claude translation maps
// "stop" to end_turn, so Claude clients stop before running the tools as well.
import { describe, it, expect } from "vitest";

import { normalizeStreamToolCallFinish } from "../../open-sse/utils/streamHelpers.js";
import { createSSEStream } from "../../open-sse/utils/stream.js";
import { translateResponse, initState } from "../../open-sse/translator/index.js";
import { parseSSEToOpenAIResponse } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";
import { openAICompletionToClaudeMessage } from "../../open-sse/translator/concerns/claudeMessage.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import "../translator/registerAll.js";

const chunk = (delta, finish = null, extra = {}) => ({
  id: "chatcmpl-abc12345",
  object: "chat.completion.chunk",
  created: 1700000000,
  model: "deepseek-v4.1-flash-free",
  choices: [{ index: 0, delta, finish_reason: finish }],
  ...extra,
});

// The shape captured from the provider: every tool-call fragment repeats the id.
function toolCallTurn({ preamble = "Let me check the config.", finish = "stop" } = {}) {
  const chunks = [
    chunk({ role: "assistant", content: "" }),
    chunk({ reasoning_content: "The user asks which model has vision. Let me check." }),
  ];
  if (preamble) chunks.push(chunk({ content: preamble }));
  chunks.push(
    chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "exec", arguments: "" } }] }),
    chunk({ tool_calls: [{ index: 0, id: "call_1", function: { arguments: "{\"command\":" } }] }),
    chunk({ tool_calls: [{ index: 0, id: "call_1", function: { arguments: "\"openclaw config get models\"}" } }] }),
    chunk({}, finish, { usage: null }),
    { ...chunk({}), choices: [], usage: { prompt_tokens: 14489, completion_tokens: 204, total_tokens: 14693 } },
  );
  return chunks;
}

function textTurn() {
  return [
    chunk({ role: "assistant", content: "" }),
    chunk({ content: "Vision models read images." }),
    chunk({}, "stop", { usage: null }),
  ];
}

const toSSE = (chunks) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";

async function runPassthrough(chunks) {
  const stream = createSSEStream({ mode: "passthrough", provider: "openai-compatible-chat-test" });
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const decoder = new TextDecoder();
  const readAll = (async () => {
    let out = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return out;
      out += decoder.decode(value, { stream: true });
    }
  })();
  await writer.write(new TextEncoder().encode(toSSE(chunks)));
  await writer.close();
  return (await readAll)
    .split("\n")
    .filter((l) => l.startsWith("data: ") && l.slice(6).trim() !== "[DONE]")
    .map((l) => JSON.parse(l.slice(6)));
}

const finishReasons = (chunks) => chunks.flatMap((c) => (c.choices || []).map((ch) => ch.finish_reason).filter(Boolean));

describe("normalizeStreamToolCallFinish", () => {
  it("turns stop into tool_calls for a choice that streamed tool calls", () => {
    const seen = new Set();
    normalizeStreamToolCallFinish(chunk({ tool_calls: [{ index: 0, id: "c", function: { name: "exec" } }] }), seen);
    const end = chunk({}, "stop");

    expect(normalizeStreamToolCallFinish(end, seen)).toBe(true);
    expect(end.choices[0].finish_reason).toBe("tool_calls");
  });

  it("handles tool calls and the finish reason in the same chunk", () => {
    const c = chunk({ tool_calls: [{ index: 0, id: "c", function: { name: "exec", arguments: "{}" } }] }, "stop");

    expect(normalizeStreamToolCallFinish(c, new Set())).toBe(true);
    expect(c.choices[0].finish_reason).toBe("tool_calls");
  });

  it("keeps stop for a text-only choice", () => {
    const seen = new Set();
    normalizeStreamToolCallFinish(chunk({ content: "hello" }), seen);
    const end = chunk({}, "stop");

    expect(normalizeStreamToolCallFinish(end, seen)).toBe(false);
    expect(end.choices[0].finish_reason).toBe("stop");
  });

  it("keeps length and content_filter: a cut-off turn is not a finished tool call", () => {
    for (const reason of ["length", "content_filter"]) {
      const seen = new Set();
      normalizeStreamToolCallFinish(chunk({ tool_calls: [{ index: 0, id: "c", function: { name: "exec" } }] }), seen);
      const end = chunk({}, reason);

      expect(normalizeStreamToolCallFinish(end, seen)).toBe(false);
      expect(end.choices[0].finish_reason).toBe(reason);
    }
  });

  it("ignores an empty tool_calls array", () => {
    const seen = new Set();
    normalizeStreamToolCallFinish(chunk({ content: "hi", tool_calls: [] }), seen);
    const end = chunk({}, "stop");

    expect(normalizeStreamToolCallFinish(end, seen)).toBe(false);
    expect(end.choices[0].finish_reason).toBe("stop");
  });

  it("tracks each choice index on its own", () => {
    const seen = new Set();
    normalizeStreamToolCallFinish({
      choices: [{ index: 1, delta: { tool_calls: [{ index: 0, id: "c", function: { name: "exec" } }] }, finish_reason: null }],
    }, seen);
    const end = {
      choices: [
        { index: 0, delta: {}, finish_reason: "stop" },
        { index: 1, delta: {}, finish_reason: "stop" },
      ],
    };

    normalizeStreamToolCallFinish(end, seen);
    expect(end.choices[0].finish_reason).toBe("stop");
    expect(end.choices[1].finish_reason).toBe("tool_calls");
  });

  it("leaves chunks without choices alone", () => {
    expect(normalizeStreamToolCallFinish({ choices: [], usage: {} }, new Set())).toBe(false);
    expect(normalizeStreamToolCallFinish(null, new Set())).toBe(false);
  });
});

describe("passthrough SSE stream (openai→openai)", () => {
  it("reports tool_calls when the provider finishes a tool-calling turn with stop", async () => {
    const out = await runPassthrough(toolCallTurn());

    expect(finishReasons(out)).toEqual(["tool_calls"]);
    const args = out.flatMap((c) => c.choices?.[0]?.delta?.tool_calls || []).map((tc) => tc.function?.arguments || "").join("");
    expect(JSON.parse(args)).toEqual({ command: "openclaw config get models" });
  });

  it("also fixes a turn with no preamble", async () => {
    const out = await runPassthrough(toolCallTurn({ preamble: "" }));
    expect(finishReasons(out)).toEqual(["tool_calls"]);
  });

  it("keeps stop for a text-only turn", async () => {
    const out = await runPassthrough(textTurn());
    expect(finishReasons(out)).toEqual(["stop"]);
  });

  it("keeps a correct tool_calls finish as is", async () => {
    const out = await runPassthrough(toolCallTurn({ finish: "tool_calls" }));
    expect(finishReasons(out)).toEqual(["tool_calls"]);
  });
});

describe("translated stream (openai upstream)", () => {
  const translateAll = (chunks, sourceFormat) => {
    const state = initState(sourceFormat);
    return chunks.flatMap((c) => translateResponse(FORMATS.OPENAI, sourceFormat, c, state) || []).filter(Boolean);
  };

  it("openai→claude: the turn ends with stop_reason tool_use", () => {
    const events = translateAll(toolCallTurn(), FORMATS.CLAUDE);
    const stopReasons = events.filter((e) => e.type === "message_delta").map((e) => e.delta?.stop_reason);

    expect(events.some((e) => e.type === "content_block_start" && e.content_block?.type === "tool_use")).toBe(true);
    expect(stopReasons).toEqual(["tool_use"]);
  });

  it("openai→claude: a text-only turn still ends with end_turn", () => {
    const events = translateAll(textTurn(), FORMATS.CLAUDE);
    const stopReasons = events.filter((e) => e.type === "message_delta").map((e) => e.delta?.stop_reason);

    expect(stopReasons).toEqual(["end_turn"]);
  });

  it("openai→openai in translate mode: the finish reason is tool_calls", () => {
    const out = translateAll(toolCallTurn(), FORMATS.OPENAI);
    expect(finishReasons(out)).toEqual(["tool_calls"]);
  });
});

describe("forced SSE to JSON", () => {
  it("reports tool_calls and maps to tool_use for Claude clients", () => {
    const parsed = parseSSEToOpenAIResponse(toSSE(toolCallTurn()), "deepseek-v4.1-flash-free");

    expect(parsed.choices[0].finish_reason).toBe("tool_calls");
    expect(parsed.choices[0].message.tool_calls).toHaveLength(1);
    expect(openAICompletionToClaudeMessage(parsed).stop_reason).toBe("tool_use");
  });

  it("keeps stop for a text-only response", () => {
    const parsed = parseSSEToOpenAIResponse(toSSE(textTurn()), "m");
    expect(parsed.choices[0].finish_reason).toBe("stop");
  });
});

describe("non-streaming OpenAI response to a Claude message", () => {
  const completion = (message, finish) => ({
    id: "chatcmpl-abc12345",
    object: "chat.completion",
    model: "deepseek-v4.1-flash-free",
    choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finish }],
  });
  const toolCalls = [{ id: "call_1", type: "function", function: { name: "exec", arguments: "{\"command\":\"ls\"}" } }];

  it("reports tool_use when the provider sent tool calls with stop", () => {
    const msg = openAICompletionToClaudeMessage(completion({ content: "Let me check.", tool_calls: toolCalls }, "stop"));

    expect(msg.stop_reason).toBe("tool_use");
    expect(msg.content.map((b) => b.type)).toEqual(["text", "tool_use"]);
  });

  it("reports tool_use when the finish reason is missing", () => {
    expect(openAICompletionToClaudeMessage(completion({ tool_calls: toolCalls }, null)).stop_reason).toBe("tool_use");
  });

  it("keeps max_tokens for a cut-off turn with tool calls", () => {
    expect(openAICompletionToClaudeMessage(completion({ tool_calls: toolCalls }, "length")).stop_reason).toBe("max_tokens");
  });

  it("keeps end_turn for a text-only answer", () => {
    expect(openAICompletionToClaudeMessage(completion({ content: "Hello." }, "stop")).stop_reason).toBe("end_turn");
  });
});
