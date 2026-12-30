import { describe, expect, it } from "vitest";

import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getModelTargetFormat } from "../../open-sse/config/providerModels.js";
import { opencodeFamilyFormats } from "../../open-sse/providers/models/helpers.js";

// Muse Ember had no capabilities entry, so every route fell back to the defaults:
// a 200k window, 64k output and no reasoning. models.dev lists muse-ember-1.1 with a
// 1048576 context and reasoning; output is 524288 from Meta/OpenRouter and 270000 on
// OpenCode Go. OpenCode Go serves it on /responses only, but no family regex matched
// "muse-ember", so it was sent to /chat/completions.

describe("Muse Ember capabilities", () => {
  it("opencode-go/muse-ember-1.1 has a 1M window, 270000 output, vision and reasoning", () => {
    const caps = getCapabilitiesForModel("opencode-go", "muse-ember-1.1");
    expect(caps.contextWindow).toBe(1048576);
    expect(caps.maxOutput).toBe(270000);
    expect(caps.vision).toBe(true);
    expect(caps.reasoning).toBe(true);
    expect(caps.thinkingFormat).toBe("openai");
  });

  it("openrouter/meta/muse-ember-1.1 has a 1M window and 524288 output", () => {
    const caps = getCapabilitiesForModel("openrouter", "meta/muse-ember-1.1");
    expect(caps.contextWindow).toBe(1048576);
    expect(caps.maxOutput).toBe(524288);
    expect(caps.vision).toBe(true);
    expect(caps.reasoning).toBe(true);
  });

  it("does not change Muse Spark", () => {
    const caps = getCapabilitiesForModel("opencode-go", "muse-spark-1.2-contributor");
    expect(caps.contextWindow).toBe(1048576);
    expect(caps.maxOutput).toBe(131072);
  });
});

describe("Muse Ember on OpenCode Go uses /responses", () => {
  it("the curated opencode-go entry targets openai-responses", () => {
    expect(getModelTargetFormat("opencode-go", "muse-ember-1.1")).toBe("openai-responses");
  });

  it("the family fallback routes other muse-ember ids to /responses", () => {
    expect(opencodeFamilyFormats("muse-ember-1.2")?.targetFormat).toBe("openai-responses");
    expect(opencodeFamilyFormats("muse-spark-1.3-contributor")?.targetFormat).toBe("openai-responses");
  });
});
