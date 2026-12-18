import { describe, expect, it } from "vitest";
import { applyThinking, clampThinkingLevel } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { normalizeClaudePassthrough } from "../../open-sse/translator/formats/claude.js";
import { stripUnsupportedParams } from "../../open-sse/translator/concerns/paramSupport.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

describe("Global Thinking & Reasoning Effort Clamping", () => {
  describe("clampThinkingLevel", () => {
    const standardOpenAILadders = ["low", "medium", "high"];

    it("clamps max to high when model only supports low, medium, high", () => {
      expect(clampThinkingLevel("max", standardOpenAILadders)).toBe("high");
    });

    it("clamps xhigh to high when model only supports low, medium, high", () => {
      expect(clampThinkingLevel("xhigh", standardOpenAILadders)).toBe("high");
    });

    it("clamps ultra to high when model only supports low, medium, high", () => {
      expect(clampThinkingLevel("ultra", standardOpenAILadders)).toBe("high");
    });

    it("clamps mode thinking to high on discrete level ladders", () => {
      expect(clampThinkingLevel("thinking", standardOpenAILadders)).toBe("high");
    });

    it("preserves valid levels within supported ladder", () => {
      expect(clampThinkingLevel("low", standardOpenAILadders)).toBe("low");
      expect(clampThinkingLevel("medium", standardOpenAILadders)).toBe("medium");
      expect(clampThinkingLevel("high", standardOpenAILadders)).toBe("high");
    });

    it("preserves max and ultra when model declared them", () => {
      const codexUltraLadder = ["low", "medium", "high", "xhigh", "max", "ultra"];
      expect(clampThinkingLevel("max", codexUltraLadder)).toBe("max");
      expect(clampThinkingLevel("ultra", codexUltraLadder)).toBe("ultra");
    });

    it("clamps ultra to max when max is supported but ultra is not", () => {
      const codexMaxLadder = ["low", "medium", "high", "xhigh", "max"];
      expect(clampThinkingLevel("ultra", codexMaxLadder)).toBe("max");
    });
  });

  describe("applyThinking on non-reasoning models", () => {
    it("strips reasoning_effort, thinking, and output_config from gpt-4o", () => {
      const body = {
        messages: [{ role: "user", content: "hi" }],
        reasoning_effort: "high",
        thinking: { type: "enabled", budget_tokens: 10000 },
        output_config: { effort: "high" },
      };
      const out = applyThinking(FORMATS.OPENAI, "gpt-4o", body, "openai");
      expect(out.reasoning_effort).toBeUndefined();
      expect(out.thinking).toBeUndefined();
      expect(out.output_config).toBeUndefined();
    });

    it("strips thinking parameters from deepseek-chat", () => {
      const body = {
        messages: [{ role: "user", content: "hi" }],
        reasoning_effort: "max",
      };
      const out = applyThinking(FORMATS.OPENAI, "deepseek-chat", body, "deepseek");
      expect(out.reasoning_effort).toBeUndefined();
      expect(out.thinking).toBeUndefined();
    });
  });

  describe("Claude passthrough & budget token clamping", () => {
    it("removes foreign reasoning_effort from claude passthrough", () => {
      const body = {
        messages: [{ role: "user", content: "hi" }],
        reasoning_effort: "xhigh",
        max_tokens: 4096,
      };
      normalizeClaudePassthrough(body, "claude-3-7-sonnet-20250219");
      expect(body.reasoning_effort).toBeUndefined();
    });

    it("ensures budget_tokens is smaller than max_tokens to prevent Anthropic 400", () => {
      const body = {
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 4096,
        thinking: { type: "enabled", budget_tokens: 10000 },
      };
      normalizeClaudePassthrough(body, "claude-3-7-sonnet-20250219");
      expect(body.thinking.budget_tokens).toBeLessThan(body.max_tokens);
    });

    it("applyThinking clamps claude-budget below max_tokens", () => {
      const body = {
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 4096,
        reasoning_effort: "high",
      };
      const out = applyThinking(FORMATS.CLAUDE, "claude-haiku-4.5", body, "claude");
      expect(out.thinking.type).toBe("enabled");
      expect(out.thinking.budget_tokens).toBeLessThan(out.max_tokens);
    });
  });

  describe("paramSupport stripping for DeepSeek", () => {
    it("drops thinking and reasoning_effort for provider deepseek", () => {
      const body = {
        messages: [{ role: "user", content: "hi" }],
        reasoning_effort: "max",
        thinking: { type: "enabled" },
      };
      stripUnsupportedParams("deepseek", "deepseek-reasoner", body);
      expect(body.reasoning_effort).toBeUndefined();
      expect(body.thinking).toBeUndefined();
    });
  });
});
