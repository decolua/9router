// Real Codex CLI requests (OpenAI Responses API: { input:[], instructions }) → providers.
import { describe, it, expect } from "vitest";
import "./registerAll.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const R2O = (body) => translateRequest(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, "m", body, true, null, null);
const O2R = (body) => translateRequest(FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, "m", body, true, null, null);

describe("Codex CLI Responses → OpenAI", () => {
  // openai-responses.js:103 — function_call with empty name skipped, can leave tool_calls: []
  // KNOWN BUG: empty tool_calls array is rejected by OpenAI/Codex
  it.fails("assistant has no empty tool_calls array when all names are empty", () => {
    const out = R2O({
      input: [
        { type: "function_call", call_id: "c1", name: "", arguments: "{}" },
      ],
    });
    const asst = out.messages.find((m) => m.role === "assistant" && m.tool_calls);
    expect(asst?.tool_calls?.length ?? 0, "empty tool_calls[] produced").toBeGreaterThan(0);
  });

  it("function_call arguments end up as a string", () => {
    const out = R2O({
      input: [{ type: "function_call", call_id: "c1", name: "f", arguments: { a: 1 } }],
    });
    const asst = out.messages.find((m) => m.tool_calls);
    expect(typeof asst.tool_calls[0].function.arguments).toBe("string");
  });

  // openai-responses.js:75-77 — input_image uses file_id as raw url
  // KNOWN BUG
  it.fails("input_image with file_id is not used as a raw url", () => {
    const out = R2O({
      input: [{ type: "message", role: "user", content: [
        { type: "input_image", file_id: "file-abc" },
      ] }],
    });
    const userMsg = out.messages.find((m) => m.role === "user");
    const img = Array.isArray(userMsg?.content) ? userMsg.content.find((c) => c.type === "image_url") : null;
    // A bare file_id is not a valid image URL
    expect(img?.image_url?.url === "file-abc").toBe(false);
  });
});

describe("OpenAI → Codex Responses (reverse)", () => {
  it("maps developer messages to Responses API instructions", () => {
    const out = O2R({
      messages: [
        { role: "developer", content: "Follow the project rules." },
        { role: "user", content: "Hello" },
      ],
    });

    expect(out.instructions).toBe("Follow the project rules.");
    expect(out.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "Hello" }] },
    ]);
  });

  // openai-responses.js:13 — clampCallId NOT applied on Responses→Chat; but here Chat→Responses must clamp
  it("call_id longer than 64 chars is clamped", () => {
    const longId = "call_" + "x".repeat(80);
    const out = O2R({
      messages: [
        { role: "assistant", content: null, tool_calls: [
          { id: longId, type: "function", function: { name: "f", arguments: "{}" } },
        ] },
        { role: "tool", tool_call_id: longId, content: "ok" },
      ],
    });
    const fc = out.input.find((i) => i.type === "function_call");
    expect(fc.call_id.length).toBeLessThanOrEqual(64);
  });
});

describe("Codex tool images on Gemini", () => {
  const image = { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=", detail: "high" };
  const text = { type: "input_text", text: "preview" };
  const call = id => ({ type: "function_call", call_id: id, name: "view_image", arguments: "{}" });
  const output = (id, output) => ({ type: "function_call_output", call_id: id, output });

  it.each([FORMATS.ANTIGRAVITY, FORMATS.GEMINI, FORMATS.GEMINI_CLI, FORMATS.VERTEX])(
    "keeps images on their matching function responses for %s", target => {
      const input = [
        call("a"), call("b"), call("c"),
        output("b", [text, image, { type: "input_image", image_url: "data:image/jpeg;base64,/9j/" }]),
        output("c", "done"), output("a", [image]),
      ];
      const body = translateRequest(FORMATS.OPENAI_RESPONSES, target, "gemini-4-neon", { input });
      const parts = (body.request || body).contents.at(-1).parts;
      const [a, b, c] = parts.map(p => p.functionResponse);
      if (target !== FORMATS.VERTEX) expect([a.id, b.id, c.id]).toEqual(["a", "b", "c"]);
      const png = { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } };
      expect(a.parts).toEqual([png]);
      expect(a.response.result).toEqual([]);
      expect(b.parts).toEqual([png, { inlineData: { mimeType: "image/jpeg", data: "/9j/" } }]);
      expect(b.response.result).toEqual([text]);
      expect(c.parts).toBeUndefined();
      expect(c.response.result).toEqual({ result: "done" });
    }
  );

  it("leaves file IDs and URLs in the result alongside an inline WebP", () => {
    const file = { type: "input_image", file_id: "file-abc" };
    const remote = { type: "input_image", image_url: "https://example.org/image.png" };
    const webp = { type: "input_image", image_url: "data:image/webp;base64,UklGRg==" };
    const input = [call("a"), output("a", [file, webp, remote])];
    const body = translateRequest(FORMATS.OPENAI_RESPONSES, FORMATS.GEMINI, "gemini-3-pro", { input });
    const { functionResponse } = body.contents.at(-1).parts[0];
    expect(functionResponse.parts).toEqual([{ inlineData: { mimeType: "image/webp", data: "UklGRg==" } }]);
    expect(functionResponse.response.result).toEqual([file, remote]);
  });

  it("only treats structured image blocks as media on supported routes", () => {
    const input = [call("a"), output("a", [image])];
    expect(R2O({ input }).messages.at(-1).content).toBe(JSON.stringify([image]));
    for (const [model, result] of [["gemini-2.5-flash", [image]], ["gemini-3-pro", JSON.stringify([image])]]) {
      const body = translateRequest(FORMATS.OPENAI_RESPONSES, FORMATS.GEMINI, model, {
        input: [call("a"), output("a", result)],
      });
      const { functionResponse } = body.contents.at(-1).parts[0];
      expect(functionResponse.parts).toBeUndefined();
      expect(functionResponse.response.result).toEqual([image]);
    }
  });
});
