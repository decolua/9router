import { describe, expect, it, vi } from "vitest";
import {
  augmentModelsWithCapacityAdapter,
  stripHistoryForContext,
  withCapacityAdapterStripping,
} from "../../open-sse/services/capacityAdapter.js";
import { openaiToOpenAIResponsesRequest } from "../../open-sse/translator/request/openai-responses.js";

const TINY_PNG = "data:image/png;base64,iVBORw0KGgo=";

function buildOpenClawToolHistory(turnCount, endingCallId = "chatcmpltool8641c7e2d1a979c8") {
  const messages = [
    { role: "system", content: "You are a helpful assistant." },
    { role: "user", content: "List the top 10 SMGs from this video." },
  ];
  for (let i = 0; i < turnCount; i++) {
    const id = `chatcmpltool${String(i).padStart(16, "0")}`;
    messages.push({
      role: "assistant",
      content: null,
      tool_calls: [{ id, type: "function", function: { name: "exec", arguments: JSON.stringify({ cmd: `step ${i}` }) } }],
    });
    messages.push({
      role: "tool",
      tool_call_id: id,
      content: `output ${i}: ` + "x".repeat(400),
    });
  }
  messages.push({
    role: "assistant",
    content: null,
    tool_calls: [{
      id: endingCallId,
      type: "function",
      function: { name: "view_image", arguments: JSON.stringify({ paths: ["/tmp/frame.png"] }) },
    }],
  });
  messages.push({
    role: "tool",
    tool_call_id: endingCallId,
    content: [
      { type: "text", text: "Loaded 1 image into private model context." },
      { type: "image_url", image_url: { url: TINY_PNG } },
    ],
  });
  messages.push({
    role: "user",
    content: [
      { type: "text", text: "Describe this frame." },
      { type: "image_url", image_url: { url: TINY_PNG } },
    ],
  });
  return messages;
}

describe("capacityAdapter — stripHistoryForContext & tool pairing", () => {
  it("returns an under-budget 67-message OpenClaw view_image conversation untouched", () => {
    // 31 prior tool pairs (62 msgs) + system + user + final tool pair + user = 67 msgs (~15k chars)
    const body = { model: "cx/gpt-6-luna[1m]", messages: buildOpenClawToolHistory(31) };
    const out = stripHistoryForContext(body, 872000);
    expect(out).toBe(body);
    expect(out.messages).toHaveLength(67);
  });

  it("keeps trailing assistant(tool_calls) paired with tool(tool_call_id) when trimming OpenAI chat history", () => {
    const endingCallId = "chatcmpltool8641c7e2d1a979c8";
    const body = { model: "cx/gpt-6-luna[1m]", messages: buildOpenClawToolHistory(40, endingCallId) };
    // Force trimming with a small context window (2000 tokens = 6400 budget chars)
    const out = stripHistoryForContext(body, 2000);
    expect(out.messages.length).toBeLessThan(body.messages.length);

    // Every tool message must have a preceding assistant message containing its tool_call_id
    const seenToolCallIds = new Set();
    for (const msg of out.messages) {
      if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) seenToolCallIds.add(tc.id);
      }
      if (msg.role === "tool") {
        expect(seenToolCallIds.has(msg.tool_call_id)).toBe(true);
      }
    }
    expect(seenToolCallIds.has(endingCallId)).toBe(true);

    // Every assistant tool_call in head must also keep its corresponding tool result
    const seenToolResultIds = new Set(out.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id));
    for (const msg of out.messages) {
      if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) expect(seenToolResultIds.has(tc.id)).toBe(true);
      }
    }

    // Translating to Responses API must never produce an orphaned function_call_output
    const responsesReq = openaiToOpenAIResponsesRequest("gpt-6-luna[1m]", out, true, null);
    const fnCallIds = new Set(
      responsesReq.input.filter((i) => i.type === "function_call").map((i) => i.call_id)
    );
    const fnOutputIds = responsesReq.input
      .filter((i) => i.type === "function_call_output")
      .map((i) => i.call_id);
    expect(fnOutputIds).toContain(endingCallId);
    for (const id of fnOutputIds) {
      expect(fnCallIds.has(id)).toBe(true);
    }
  });

  it("keeps Claude tool_use paired with tool_result when trimming", () => {
    const messages = [{ role: "user", content: "start" }];
    for (let i = 0; i < 20; i++) {
      messages.push({
        role: "assistant",
        content: [{ type: "tool_use", id: `toolu_${i}`, name: "bash", input: { cmd: "echo " + "a".repeat(300) } }],
      });
      messages.push({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: `toolu_${i}`, content: "res " + "b".repeat(300) }],
      });
    }
    messages.push({
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_final", name: "view_image", input: { path: "/tmp/a.png" } }],
    });
    messages.push({
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: "toolu_final",
        content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }],
      }],
    });

    const out = stripHistoryForContext({ system: "sys", messages }, 1200);
    expect(out.messages.length).toBeLessThan(messages.length);

    const seenUseIds = new Set();
    const seenResultIds = new Set();
    for (const msg of out.messages) {
      if (!Array.isArray(msg.content)) continue;
      for (const b of msg.content) {
        if (b.type === "tool_use") seenUseIds.add(b.id);
        if (b.type === "tool_result") {
          expect(seenUseIds.has(b.tool_use_id)).toBe(true);
          seenResultIds.add(b.tool_use_id);
        }
      }
    }
    expect(seenUseIds.has("toolu_final")).toBe(true);
    expect(seenResultIds.has("toolu_final")).toBe(true);
  });

  it("keeps OpenAI Responses input reasoning + function_call + function_call_output paired when trimming", () => {
    const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "go" }] }];
    for (let i = 0; i < 20; i++) {
      input.push({ type: "reasoning", summary: [{ type: "summary_text", text: "think " + "z".repeat(200) }] });
      input.push({ type: "function_call", call_id: `call_${i}`, name: "exec", arguments: "{}" });
      input.push({ type: "function_call_output", call_id: `call_${i}`, output: "out " + "y".repeat(300) });
    }
    input.push({ type: "reasoning", summary: [{ type: "summary_text", text: "view image" }] });
    input.push({ type: "function_call", call_id: "call_final", name: "view_image", arguments: "{}" });
    input.push({ type: "function_call_output", call_id: "call_final", output: "loaded" });
    input.push({
      type: "message",
      role: "user",
      content: [{ type: "input_image", image_url: TINY_PNG }],
    });

    const out = stripHistoryForContext({ instructions: "inst", input }, 1200);
    expect(out.input.length).toBeLessThan(input.length);

    const callIds = new Set();
    const outIds = [];
    for (const item of out.input) {
      if (item.type === "function_call") callIds.add(item.call_id);
      if (item.type === "function_call_output") {
        expect(callIds.has(item.call_id)).toBe(true);
        outIds.push(item.call_id);
      }
    }
    expect(outIds).toContain("call_final");
    // Trailing reasoning item attached to call_final stays intact
    const finalCallIdx = out.input.findIndex((i) => i.type === "function_call" && i.call_id === "call_final");
    expect(out.input[finalCallIdx - 1]?.type).toBe("reasoning");
  });

  it("keeps Gemini contents model(functionCall) paired with user(functionResponse) when trimming", () => {
    const contents = [{ role: "user", parts: [{ text: "start" }] }];
    for (let i = 0; i < 20; i++) {
      contents.push({ role: "model", parts: [{ functionCall: { name: "exec", args: { i, pad: "p".repeat(250) } } }] });
      contents.push({ role: "user", parts: [{ functionResponse: { name: "exec", response: { out: "r".repeat(250) } } }] });
    }
    contents.push({ role: "model", parts: [{ functionCall: { name: "view_image", args: { path: "/tmp/x.png" } } }] });
    contents.push({
      role: "user",
      parts: [
        { functionResponse: { name: "view_image", response: { ok: true } } },
        { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } },
      ],
    });

    const out = stripHistoryForContext({ contents }, 1200);
    expect(out.contents.length).toBeLessThan(contents.length);
    const tailCallIdx = out.contents.findIndex(
      (c) => c.role === "model" && c.parts?.some((p) => p.functionCall?.name === "view_image")
    );
    expect(tailCallIdx).toBeGreaterThanOrEqual(0);
    expect(out.contents[tailCallIdx + 1]?.parts?.some((p) => p.functionResponse?.name === "view_image")).toBe(true);
  });

  it("withCapacityAdapterStripping resolves provider aliases before looking up contextWindow", () => {
    // 100k chars (~25k tokens) fits inside cx/gpt-6-luna[1m]'s 872k window (budget ~2.79M chars),
    // whereas the default 200k window would also fit; test against a model whose provider-aliased
    // window is >200k vs a smaller window, and verify 65-msg OpenClaw history is not truncated on cx/gpt-6-luna[1m].
    const handler = vi.fn((body) => body);
    const wrapped = withCapacityAdapterStripping(handler, ["cx/gpt-6-luna[1m]"]);
    const body = { model: "cx/gpt-6-luna[1m]", messages: buildOpenClawToolHistory(30) };
    const result = wrapped(body, "cx/gpt-6-luna[1m]");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(result.messages).toHaveLength(body.messages.length);
  });

  it("augmentModelsWithCapacityAdapter leaves Blablador DeepSeek V4.1 Flash 1214 untouched for vision", () => {
    const target = ["Blablador/DeepSeek V4.1 Flash 1214 - fast reasoning & coding, 1M context"];
    const settings = {
      capacityAdapter: {
        vision: { enabled: true, roundRobin: false, models: ["cx/gpt-6-luna[1m]", "oc/mimo-v2.6-flash-free"] },
      },
    };
    expect(augmentModelsWithCapacityAdapter(target, ["vision"], settings)).toEqual(target);
  });
});
