import { describe, expect, it } from "vitest";

import { getModelsByProviderId } from "../../open-sse/config/providerModels.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { shouldUseMidConversationSystem } from "../../open-sse/translator/formats/claude.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import "../translator/registerAll.js";

// Opus 5.6 and Sonnet 5.6: thinking is always on and forced tool_choice (any/tool)
// returns 400. Sonnet 5.6 has no "between_tools" either, unlike Sonnet 5.5.
const PRICES = {
  "claude-opus-5-6": { input: 4, output: 20, cached: 0.2, reasoning: 20, cache_creation: 5 },
  "claude-sonnet-5-6": { input: 2, output: 10, cached: 0.1, reasoning: 10, cache_creation: 2.5 },
};

describe.each(Object.keys(PRICES))("%s", (model) => {
  it("is listed for the claude provider at its own price", () => {
    expect(getModelsByProviderId("claude").some((m) => m.id === model)).toBe(true);
    expect(getPricingForModel("claude", model)).toEqual(PRICES[model]);
  });

  it("has always-on adaptive thinking, no forced tools, 1M context and 128k output", () => {
    const caps = getCapabilitiesForModel("claude", model);
    expect(caps).toMatchObject({
      thinkingFormat: "claude-adaptive", thinkingCanDisable: false, forcedToolChoice: false,
      contextWindow: 1000000, maxOutput: 128000,
    });
    expect(caps.thinkingOffType).toBeFalsy();
    expect(getThinkingLevels("claude", model)).not.toContain("none");
  });

  it("never sends the thinking switch or the forced tool the API rejects", () => {
    const out = translateRequest(FORMATS.OPENAI, FORMATS.CLAUDE, model, {
      model, reasoning_effort: "none", tool_choice: "required",
      tools: [{ type: "function", function: { name: "run", parameters: { type: "object", properties: {} } } }],
      messages: [{ role: "user", content: "hi" }],
    }, true, null, "claude");
    expect(["disabled", "between_tools", "enabled"]).not.toContain(out.thinking?.type);
    expect(out.output_config).toEqual({ effort: "low" });
    expect(out.tool_choice.type).toBe("auto");
  });

  it("keeps mid-conversation system turns", () => {
    const body = { system: "s", tools: [{ name: "run" }], messages: [{ role: "user", content: "a" }, { role: "system", content: "b" }] };
    expect(shouldUseMidConversationSystem(body, model)).toBe(true);
  });
});
