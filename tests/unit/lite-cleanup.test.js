import { describe, it, expect } from "vitest";
import { cleanText, applyLiteCleanup } from "../../open-sse/rtk/liteCleanup.js";
import { injectAntislopUi } from "../../open-sse/rtk/antislop.js";
import { ANTISLOP_UI_PROMPTS } from "../../open-sse/rtk/antislopPrompts.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

describe("cleanText", () => {
  it("collapses 3+ newlines to one blank line and strips trailing spaces", () => {
    expect(cleanText("a  \n\n\n\nb\t\nc")).toBe("a\n\nb\nc");
  });

  it("keeps CRLF line endings usable", () => {
    expect(cleanText("a \r\n\r\n\r\n\r\nb")).toBe("a\r\n\r\nb");
  });

  it("returns the same string when nothing changes", () => {
    const s = "a\n\nb";
    expect(cleanText(s)).toBe(s);
  });

  it("leaves fenced code blocks byte-for-byte", () => {
    const s = "intro  \n\n\n\n```py\nx = 1   \n\n\n\ny = 2\n```\n\n\n\nend  ";
    expect(cleanText(s)).toBe("intro\n\n```py\nx = 1   \n\n\n\ny = 2\n```\n\nend");
  });

  it("leaves text with an unterminated fence alone", () => {
    const s = "a  \n\n\n\n```py\nx";
    expect(cleanText(s)).toBe(s);
  });

  it("never empties a message", () => {
    expect(cleanText("   \n\n\n  ")).toBe("   \n\n\n  ");
    expect(cleanText("")).toBe("");
  });

  it("is deterministic and idempotent", () => {
    const once = cleanText("a  \n\n\n\nb");
    expect(cleanText(once)).toBe(once);
  });

  it("passes non-strings through", () => {
    expect(cleanText(null)).toBe(null);
    expect(cleanText(5)).toBe(5);
  });
});

describe("applyLiteCleanup", () => {
  const messy = "a  \n\n\n\nb";
  const clean = "a\n\nb";

  it("cleans OpenAI chat system/user/tool but not assistant text or tool_calls", () => {
    const args = '{"x":"a  \\n\\n\\n\\nb"}';
    const body = {
      messages: [
        { role: "system", content: messy },
        { role: "user", content: [{ type: "text", text: messy }, { type: "image_url", image_url: { url: "data:x" } }] },
        { role: "assistant", content: messy, tool_calls: [{ id: "1", function: { name: "f", arguments: args } }] },
        { role: "tool", tool_call_id: "1", content: messy },
      ],
    };
    const { saved } = applyLiteCleanup(body);
    expect(saved).toBeGreaterThan(0);
    expect(body.messages[0].content).toBe(clean);
    expect(body.messages[1].content[0].text).toBe(clean);
    expect(body.messages[1].content[1].image_url.url).toBe("data:x");
    expect(body.messages[2].content).toBe(messy);
    expect(body.messages[2].tool_calls[0].function.arguments).toBe(args);
    expect(body.messages[3].content).toBe(clean);
  });

  it("cleans Claude system + tool_result but leaves thinking, tool_use and assistant text", () => {
    const body = {
      system: [{ type: "text", text: messy }],
      messages: [
        { role: "assistant", content: [
          { type: "thinking", thinking: messy, signature: "sig" },
          { type: "text", text: messy },
          { type: "tool_use", id: "t", name: "f", input: { v: messy } },
        ] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "text", text: messy }] }, { type: "text", text: messy }] },
      ],
    };
    applyLiteCleanup(body);
    expect(body.system[0].text).toBe(clean);
    const [thinking, text, toolUse] = body.messages[0].content;
    expect(thinking.thinking).toBe(messy);
    expect(text.text).toBe(messy);
    expect(toolUse.input.v).toBe(messy);
    expect(body.messages[1].content[0].content[0].text).toBe(clean);
    expect(body.messages[1].content[1].text).toBe(clean);
  });

  it("cleans a Claude string system and string tool_result content", () => {
    const body = {
      system: messy,
      messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: messy }] }],
    };
    applyLiteCleanup(body);
    expect(body.system).toBe(clean);
    expect(body.messages[0].content[0].content).toBe(clean);
  });

  it("cleans Responses instructions, user input and function_call_output", () => {
    const body = {
      instructions: messy,
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: messy }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: messy }] },
        { type: "function_call_output", call_id: "c", output: messy },
      ],
    };
    applyLiteCleanup(body);
    expect(body.instructions).toBe(clean);
    expect(body.input[0].content[0].text).toBe(clean);
    expect(body.input[1].content[0].text).toBe(messy);
    expect(body.input[2].output).toBe(clean);
  });

  it("cleans Gemini systemInstruction and user turns, not model turns", () => {
    const body = {
      systemInstruction: { parts: [{ text: messy }] },
      contents: [
        { role: "user", parts: [{ text: messy }] },
        { role: "model", parts: [{ text: messy }] },
      ],
    };
    applyLiteCleanup(body);
    expect(body.systemInstruction.parts[0].text).toBe(clean);
    expect(body.contents[0].parts[0].text).toBe(clean);
    expect(body.contents[1].parts[0].text).toBe(messy);
  });

  it("handles the Antigravity request wrapper", () => {
    const body = { request: { contents: [{ role: "user", parts: [{ text: messy }] }] } };
    applyLiteCleanup(body);
    expect(body.request.contents[0].parts[0].text).toBe(clean);
  });

  it("fails open on odd input", () => {
    expect(applyLiteCleanup(null)).toEqual({ saved: 0 });
    expect(applyLiteCleanup({ messages: [null, 5, { role: "user", content: 7 }] })).toEqual({ saved: 0 });
  });

  it("is idempotent", () => {
    const body = { messages: [{ role: "user", content: messy }] };
    applyLiteCleanup(body);
    const second = applyLiteCleanup(body);
    expect(second.saved).toBe(0);
  });
});

describe("antislop UI prompts", () => {
  it("has a distinct, non-empty prompt per level, shorter at lite/ultra than full", () => {
    const { lite, full, ultra } = ANTISLOP_UI_PROMPTS;
    expect(new Set([lite, full, ultra]).size).toBe(3);
    expect(lite.length).toBeLessThan(full.length);
    expect(ultra.length).toBeLessThan(full.length);
    for (const p of [lite, full, ultra]) {
      expect(p).toMatch(/no dead buttons/);
      expect(p).toMatch(/ACTIVE EVERY RESPONSE/);
    }
  });

  it("injects once into an OpenAI system message (idempotent) and falls back to full", () => {
    const body = { messages: [{ role: "system", content: "base" }, { role: "user", content: "hi" }] };
    injectAntislopUi(body, FORMATS.OPENAI, "lite");
    injectAntislopUi(body, FORMATS.OPENAI, "lite");
    expect(body.messages[0].content).toBe(`base\n\n${ANTISLOP_UI_PROMPTS.lite}`);

    const other = { messages: [{ role: "user", content: "hi" }] };
    injectAntislopUi(other, FORMATS.OPENAI, "bogus");
    expect(other.messages[0].content).toBe(ANTISLOP_UI_PROMPTS.full);
  });

  it("injects into the Claude system field", () => {
    const body = { system: "base", messages: [{ role: "user", content: "hi" }] };
    injectAntislopUi(body, FORMATS.CLAUDE, "ultra");
    expect(JSON.stringify(body.system)).toContain("Antislop UI (ultra)");
  });
});
