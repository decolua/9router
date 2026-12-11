import { describe, expect, it } from "vitest";
import { getModelsByProviderId } from "../../open-sse/config/providerModels.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { prepareClaudeRequest } from "../../open-sse/translator/formats/claude.js";

describe.each(["minimax", "minimax-cn"])("%s direct API-key models", (provider) => {
  const model = "MiniMax-M4";
  it("offers M4 with its limits, reasoning levels and API pricing", () => {
    expect(getModelsByProviderId(provider).map((m) => m.id)).toContain(model);
    expect(getCapabilitiesForModel(provider, model)).toMatchObject({ contextWindow: 1000000, maxOutput: 262144 });
    expect(getThinkingLevels(provider, model)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(getPricingForModel(provider, model)).toMatchObject({ input: 0.8, output: 3.1, cached: 0.05 });
  });

  it.each(["low", "medium", "high", "xhigh", "max"])("preserves the %s effort on both formats", (effort) => {
    const messages = [{ role: "user", content: "Hi" }];
    const body = { model, messages, max_tokens: 262144, reasoning_effort: effort };
    const chat = applyThinking("openai", model, { ...body }, provider);
    expect(chat.reasoning_effort).toBe(effort);
    const anthropic = applyThinking("claude", model, { ...body }, provider);
    const sent = prepareClaudeRequest(anthropic, provider);
    expect(sent.output_config?.effort).toBe(effort);
    expect(sent.max_tokens).toBe(262144);
    const legacy = prepareClaudeRequest({ model: "MiniMax-M3", messages, output_config: { effort } }, provider);
    expect(legacy.output_config).toBeUndefined();
  });
});
