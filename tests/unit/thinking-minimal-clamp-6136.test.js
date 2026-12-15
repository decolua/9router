import { describe, expect, it } from "vitest";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";

// #6136: thinkingCanDisable:false models clamp "none" to "minimal" in
// applyFormat, but models like gemini-4-hydrogen ([low medium high xhigh])
// reject "minimal" upstream with 400. normalizeOpenAILevel must clamp
// minimal/auto to the lowest supported non-"none" tier on openai wires.
describe("#6136 openai wire: minimal clamp for thinkingCanDisable:false models", () => {
  const NODE = "openai-compatible-acedata";
  const MODEL = "gemini-4-hydrogen";

  it("declares levels without minimal/none (fixture precondition)", () => {
    expect(getThinkingLevels(NODE, MODEL)).toEqual(["low", "medium", "high", "xhigh"]);
  });

  it('openai: reasoning_effort "none" → "low" (not "minimal")', () => {
    const out = applyThinking(FORMATS.OPENAI, MODEL, { messages: [], reasoning_effort: "none" }, NODE);
    expect(out.reasoning_effort).toBe("low");
  });

  it('openai-responses: "none" → reasoning.effort "low" (via opencode-go Responses transport)', () => {
    // A bare openai-compatible node resolves to the "openai" wire even for a
    // Responses targetFormat (thinkingFormat "gemini-level" is native-only),
    // so exercise the Responses branch through a provider that declares it.
    const body = { input: [], reasoning_effort: "none" };
    applyThinking(FORMATS.OPENAI_RESPONSES, MODEL, body, "opencode-go");
    expect(body.reasoning?.effort).toBe("low");
    expect(body.reasoning_effort).toBeUndefined();
    const minimal = { input: [], reasoning_effort: "minimal" };
    applyThinking(FORMATS.OPENAI_RESPONSES, MODEL, minimal, "opencode-go");
    expect(minimal.reasoning?.effort).toBe("low");
  });

  it('openai: explicit "minimal" → "low"', () => {
    const out = applyThinking(FORMATS.OPENAI, MODEL, { reasoning_effort: "minimal" }, NODE);
    expect(out.reasoning_effort).toBe("low");
  });

  it('openai: "auto" passes through (strict executors drop it downstream)', () => {
    const out = applyThinking(FORMATS.OPENAI, MODEL, { reasoning_effort: "auto" }, NODE);
    expect(out.reasoning_effort).toBe("auto");
  });

  it("supported levels pass through unchanged", () => {
    for (const level of ["low", "medium", "high", "xhigh"]) {
      const out = applyThinking(FORMATS.OPENAI, MODEL, { reasoning_effort: level }, NODE);
      expect(out.reasoning_effort).toBe(level);
    }
  });

  it('upper-bound clamp unchanged: "max" → "xhigh"', () => {
    const out = applyThinking(FORMATS.OPENAI, MODEL, { reasoning_effort: "max" }, NODE);
    expect(out.reasoning_effort).toBe("xhigh");
  });

  it('gpt-5 keeps "minimal" (supported there)', () => {
    const out = applyThinking(FORMATS.OPENAI, "gpt-5", { reasoning_effort: "minimal" }, "openai");
    expect(out.reasoning_effort).toBe("minimal");
  });

  it('gpt-5 "auto" passes through unchanged', () => {
    const out = applyThinking(FORMATS.OPENAI, "gpt-5", { reasoning_effort: "auto" }, "openai");
    expect(out.reasoning_effort).toBe("auto");
  });

  it('glm-5.3-flash-free "none" → "minimal" (supported there, clamp unchanged)', () => {
    const out = applyThinking(FORMATS.OPENAI, "glm-5.3-flash-free", { reasoning_effort: "none" }, "opencode");
    expect(out.reasoning_effort).toBe("minimal");
  });
});
