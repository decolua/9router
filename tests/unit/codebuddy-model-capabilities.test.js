import { describe, expect, it } from "vitest";

import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { getProviderModels } from "../../open-sse/config/providerModels.js";
import { getStaticCodeBuddyCaps } from "../../open-sse/providers/codebuddyCatalog.js";

const INTL_CHAT_IDS = [
  "default-model", "fast-model", "balanced-model", "primary-model",
  "deepseek-v4.1-flash", "deepseek-v4.1-flash-sg", "glm-5.3-flash", "gpt-6-astra",
  "hy4-preview", "hy3", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5",
  "gpt-5.4", "glm-5.3", "glm-5.2", "minimax-m3.1-flash", "kimi-k3.1-pro",
  "kimi-k3.1-pro-highspeed", "kimi-k3", "grok-4.7", "gemini-3.8-flash",
  "gpt-6-sol", "gpt-6-luna", "gpt-6.1-sol",
];

// Snapshot of copilot.tencent.com/v3/config (2026-12-16). The static table is
// the fallback when the live product-config refresh has not run or is down; it
// must match the server's maxInputTokens/maxOutputTokens/supportsImages and
// reasoning.canDisableThinking/supportedEfforts values.
const MODELS = [
  ["minimax-m4", { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 128000, thinkingFormat: "openai", thinkingCanDisable: false }, ["low", "medium", "high", "xhigh", "max"]],
  ["minimax-m3.1-flash", { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 128000, thinkingFormat: "openai", thinkingCanDisable: false }, ["low", "medium", "high", "xhigh", "max"]],
  ["hy4", { vision: true, reasoning: true, contextWindow: 960000, maxOutput: 64000, thinkingFormat: "openai", thinkingCanDisable: false }, ["high"]],
  ["hy4-flash", { vision: true, reasoning: true, contextWindow: 960000, maxOutput: 64000, thinkingFormat: "openai", thinkingCanDisable: false }, ["high"]],
  ["glm-5.4", { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 32768, thinkingFormat: "openai", thinkingCanDisable: true }, ["low", "high", "max"]],
  ["glm-5.3", { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 64000, thinkingFormat: "openai", thinkingCanDisable: false }, ["low", "high", "max"]],
  ["glm-5.3-flash", { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 131072, thinkingFormat: "openai", thinkingCanDisable: false }, ["low", "high", "max"]],
  ["glm-5.2", { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 64000, thinkingFormat: "openai", thinkingCanDisable: false }, null],
  ["kimi-k3.1-pro", { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 32000, thinkingFormat: "openai", thinkingCanDisable: false }, ["low", "high", "max"]],
  ["kimi-k2.8-preview", { vision: true, reasoning: true, contextWindow: 300000, maxOutput: 64000, thinkingFormat: "openai", thinkingCanDisable: true }, ["low", "high", "max"]],
  ["kimi-k3-1", { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 32000, thinkingFormat: "openai", thinkingCanDisable: false }, null],
  ["deepseek-v4.1-flash", { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 128000, thinkingFormat: "openai", thinkingCanDisable: true }, ["low", "high", "max"]],
  ["deepseek-v4-pro", { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 128000, thinkingFormat: "openai", thinkingCanDisable: false }, null],
  ["space-bunny", { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 128000, thinkingFormat: "openai", thinkingCanDisable: false }, ["low", "medium", "high", "xhigh", "max"]],
  ["step-5", { vision: true, reasoning: true, contextWindow: 1000000, maxOutput: 64000, thinkingFormat: "openai", thinkingCanDisable: false }, ["low", "medium", "high"]],
];

describe("CodeBuddy static model capability snapshot", () => {
  it.each(MODELS)("%s matches the product-config limits and capability flags", (model, caps) => {
    expect(getCapabilitiesForModel("codebuddy-cn", model)).toMatchObject(caps);
  });

  it.each(MODELS.filter(([, , levels]) => levels))("%s advertises its supported efforts", (model, _caps, levels) => {
    expect(getThinkingLevels("codebuddy-cn", model)).toEqual(levels);
  });

  it("maps the legacy hy ids to their product-config entries", () => {
    expect(getCapabilitiesForModel("codebuddy-cn", "hy4-preview")).toMatchObject({
      vision: true,
      reasoning: true,
      contextWindow: 1000000,
      maxOutput: 64000,
      thinkingCanDisable: false,
    });
    expect(getThinkingLevels("codebuddy-cn", "hy4-preview")).toEqual(["high"]);
  });

  it("uses the separate intl static snapshot and caps instead of CN tables", () => {
    expect(getStaticCodeBuddyCaps("codebuddy-intl", "minimax-m4")).toBeNull();
    expect(getStaticCodeBuddyCaps("codebuddy-intl", "hy4std")).toBeNull();

    // hy4-preview on intl is a real model (1M), not CN's hy4-preview-x alias target (960k).
    expect(getCapabilitiesForModel("codebuddy-intl", "hy4-preview")).toMatchObject({
      vision: true,
      contextWindow: 1000000,
      maxOutput: 64000,
      thinkingCanDisable: false,
    });
    expect(getThinkingLevels("codebuddy-intl", "hy4-preview")).toEqual(["high"]);

    expect(getCapabilitiesForModel("codebuddy-intl", "glm-5.3-flash")).toMatchObject({
      maxOutput: 32000,
      thinkingCanDisable: true,
    });
    expect(getThinkingLevels("codebuddy-intl", "glm-5.3-flash")).toEqual(["low", "high", "max"]);
    expect(getCapabilitiesForModel("codebuddy-cn", "glm-5.3-flash")).toMatchObject({
      maxOutput: 131072,
      thinkingCanDisable: false,
    });

    expect(getCapabilitiesForModel("codebuddy-intl", "glm-5.3")).toMatchObject({
      maxOutput: 48000,
      thinkingCanDisable: true,
    });
    expect(getCapabilitiesForModel("codebuddy-intl", "gpt-6-astra")).toMatchObject({
      contextWindow: 1000000,
      maxOutput: 128000,
      thinkingFormat: "openai",
      thinkingCanDisable: true,
    });
    expect(getThinkingLevels("codebuddy-intl", "gpt-6-astra")).toEqual([
      "low", "medium", "high", "xhigh", "max",
    ]);
    expect(getCapabilitiesForModel("codebuddy-intl", "default-model")).toMatchObject({
      vision: true,
      reasoning: false,
      contextWindow: 176000,
      maxOutput: 24000,
    });
    expect(getThinkingLevels("codebuddy-intl", "default-model")).toBeNull();
    // CN pattern fallback that used to ride the cross-provider intl rule stays put.
    expect(getThinkingLevels("codebuddy-cn", "deepseek-v4-flash")).toEqual(["low", "high", "xhigh"]);
  });

  it("normalizes short provider aliases before capability and level lookups", () => {
    const caps = {
      vision: true,
      reasoning: true,
      contextWindow: 1000000,
      maxOutput: 128000,
      thinkingFormat: "openai",
      thinkingCanDisable: false,
    };
    expect(getCapabilitiesForModel("cbcn", "minimax-m4")).toMatchObject(caps);
    expect(getCapabilitiesForModel("cbai", "gpt-6-astra")).toMatchObject({
      ...caps,
      thinkingCanDisable: true,
    });
    expect(getThinkingLevels("cbai", "gpt-6-astra")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(getThinkingLevels("codebuddy-intl", "glm-5.2")).toEqual(["high", "xhigh"]);
  });

  it("publishes the current CodeBuddy chat catalog, not the stale subset", () => {
    const ids = getProviderModels("cbcn").map((model) => model.id);
    for (const id of ["minimax-m4", "minimax-m3.1-flash", "glm-5.4", "kimi-k3.1-pro", "step-5", "space-bunny"]) {
      expect(ids).toContain(id);
    }
    // Legacy published ids stay selectable, while product-config entries the
    // gateway rejects with 11102 are not added to the catalog.
    for (const id of ["glm-5.1", "minimax-m3", "hy3", "hy4-preview"]) {
      expect(ids).toContain(id);
    }
    for (const id of ["glm-5.0", "glm-4.7", "hy4-preview-x"]) {
      expect(ids).not.toContain(id);
    }
    const intlIds = getProviderModels("cbai").map((model) => model.id);
    expect(intlIds).toEqual(INTL_CHAT_IDS);
    for (const id of ["minimax-m3", "minimax-m4", "glm-5.1", "glm-5.4", "hy4std", "glm-5.0-turbo", "hy-image-3.5", "kling-video-v3", "default"]) {
      expect(intlIds).not.toContain(id);
    }
    for (const id of ["hunyuan-image-alpha", "kling-video-v3", "minimax-video-h3", "default"]) {
      expect(ids).not.toContain(id);
    }
  });
});
