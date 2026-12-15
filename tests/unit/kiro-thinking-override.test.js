import { describe, expect, it } from "vitest";
import {
  applyKiroThinkingOverride,
  buildKiroAdditionalModelRequestFieldsForModel,
  resolveKiroThinkingBudget,
} from "../../open-sse/config/kiroConstants.js";
import { openaiToKiroRequest } from "../../open-sse/translator/request/openai-to-kiro.js";
import { claudeToKiroRequest } from "../../open-sse/translator/request/claude-to-kiro.js";

const model = "claude-opus-5.5";
const contentOf = (payload) => payload.conversationState.currentMessage.userInputMessage.content;

// A client budget controls prompt tags; native additional fields are a separate boundary.
describe("applyKiroThinkingOverride", () => {
  it.each([2048, 8192, 9000])("preserves prompt budget %i without native additional fields", (budget) => {
    const original = { reasoning_effort: "high", reasoning: { effort: "max" }, output_config: { effort: "high" } };
    const body = applyKiroThinkingOverride(original, { mode: "budget", budget });

    expect(body.thinking).toEqual({ type: "enabled", budget_tokens: budget });
    expect(resolveKiroThinkingBudget(body, {}, model)).toBe(budget);
    expect(buildKiroAdditionalModelRequestFieldsForModel(body, model)).toBeUndefined();
    expect(body.output_config).toBeUndefined();
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.reasoning).toBeUndefined();
    expect(original).toEqual({ reasoning_effort: "high", reasoning: { effort: "max" }, output_config: { effort: "high" } });
  });

  it("keeps level mode on the effort field", () => {
    const body = applyKiroThinkingOverride({}, { mode: "level", level: "xhigh" });
    expect(body.output_config).toEqual({ effort: "xhigh" });
    expect(buildKiroAdditionalModelRequestFieldsForModel(body, model)).toEqual({
      thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "xhigh" },
    });
  });
});

for (const [format, translate] of [["OpenAI", openaiToKiroRequest], ["Anthropic", claudeToKiroRequest]]) {
  describe(`${format} request to Kiro`, () => {
    const body = () => ({ messages: [{ role: "user", content: "Check the thinking request" }] });

    it.each([{ reasoning_effort: "high" }, { output_config: { effort: "high" } }])("maps effort high to native adaptive fields from %j", (fields) => {
      const payload = translate(model, { ...body(), ...fields }, true, {});
      expect(payload.additionalModelRequestFields).toEqual({
        thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "high" },
      });
      expect(payload.additionalModelRequestFields.thinking.budget_tokens).toBeUndefined();
      expect(contentOf(payload)).toContain("<max_thinking_length>24576</max_thinking_length>");
    });

    it.each([2048, 8192, 9000])("keeps model budget override %i in prompt only", (budget) => {
      const payload = translate(`${model}-thinking(${budget})`, {
        ...body(), reasoning_effort: "high", output_config: { effort: "max" },
      }, true, {});
      expect(contentOf(payload)).toContain(`<max_thinking_length>${budget}</max_thinking_length>`);
      expect(payload.additionalModelRequestFields).toBeUndefined();
      expect(payload.conversationState.currentMessage.userInputMessage.modelId).toBe(model);
    });

    it("keeps an explicit client budget in prompt only", () => {
      const payload = translate(model, { ...body(), thinking: { type: "enabled", budget_tokens: 4096 } }, true, {});
      expect(contentOf(payload)).toContain("<max_thinking_length>4096</max_thinking_length>");
      expect(payload.additionalModelRequestFields).toBeUndefined();
    });

    it("preserves the GPT native effort shape", () => {
      const payload = translate("gpt-5.6-sol", { ...body(), reasoning_effort: "high" }, true, {});
      expect(payload.additionalModelRequestFields).toEqual({ reasoning: { effort: "high" } });
    });
  });
}
