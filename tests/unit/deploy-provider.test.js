import { describe, expect, it } from "vitest";

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDERS, PROVIDER_MODELS } from "../../open-sse/providers/index.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { parseModel } from "../../open-sse/services/model.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { APIKEY_PROVIDERS } from "../../src/shared/constants/providers.js";

const deepseek = "deepseek-ai/deepseek-v4.1-flash-1214";
const glm = "zai-org/glm-5.3-flash";
const chatUrl = "https://api.deploy.com/api/v1/chat/completions";

describe("Deploy provider", () => {
  it("registers the runtime, dashboard and public catalogue", () => {
    const entry = REGISTRY.find((e) => e.id === "deploy");
    expect(entry).toMatchObject({ category: "apikey", authType: "apikey", alias: "deploy" });
    expect(APIKEY_PROVIDERS.deploy).toMatchObject({ id: "deploy", name: "Deploy" });
    expect(PROVIDERS.deploy).toMatchObject({ baseUrl: chatUrl, format: "openai", thinkingFormat: "deploy" });
    expect(entry.modelsFetcher).toEqual({ url: "https://api.deploy.com/api/v1/models", type: "openai" });
    expect(PROVIDER_MODELS.deploy.map((m) => m.id)).toEqual([
      deepseek, "deepseek-ai/deepseek-v4.1-flash-1017", glm,
    ]);
    expect(new Set(REGISTRY.map((e) => e.id)).size).toBe(REGISTRY.length);
  });

  it.each([deepseek, "deepseek-ai/deepseek-v4.1-flash-1017", glm])("preserves vendor-prefixed model %s", (model) => {
    expect(parseModel(`deploy/${model}`)).toMatchObject({ provider: "deploy", model });
  });

  it("uses the shared executor, Bearer auth and fixed HTTPS destination", () => {
    const executor = getExecutor("deploy");
    expect(executor).toBeInstanceOf(DefaultExecutor);
    const credentials = { apiKey: "test-secret", providerSpecificData: { baseUrl: "https://untrusted.invalid/v1" } };
    expect(executor.buildUrl(deepseek, true, 0, credentials)).toBe(chatUrl);
    expect(executor.buildHeaders(credentials)).toMatchObject({ Authorization: "Bearer test-secret" });
  });

  it("uses the documented output cap field without overwriting an explicit cap", () => {
    const executor = getExecutor("deploy");
    expect(executor.transformRequest(deepseek, { max_tokens: 128 }, false, {})).toEqual({ max_completion_tokens: 128 });
    expect(executor.transformRequest(deepseek, { max_tokens: 128, max_completion_tokens: 64 }, false, {})).toEqual({ max_completion_tokens: 64 });
  });

  it("declares provider-specific multimodal capabilities without first-party thinking objects", () => {
    expect(getCapabilitiesForModel("deploy", deepseek)).toMatchObject({ vision: true, reasoning: true, contextWindow: 1000000, thinkingFormat: "openai" });
    expect(getCapabilitiesForModel("deploy", glm)).toMatchObject({ vision: true, videoInput: true, reasoning: true, thinkingCanDisable: false, contextWindow: 1000000, thinkingFormat: "openai" });
    expect(getThinkingLevels("deploy", deepseek)).toEqual(["none", "low", "high", "max"]);
    expect(getThinkingLevels("deploy", glm)).toEqual(["low", "high", "max"]);
  });

  it.each([
    [deepseek, "none", "none"], [deepseek, "low", "low"], [deepseek, "high", "high"],
    [deepseek, "max", "max"], [deepseek, "medium", "high"], [deepseek, "xhigh", "max"],
    [glm, "none", "low"], [glm, "low", "low"], [glm, "max", "max"],
  ])("normalizes %s effort %s to %s", (model, effort, expected) => {
    const body = { reasoning_effort: effort };
    applyThinking("openai", model, body, "deploy");
    expect(body).toEqual({ reasoning_effort: expected });
  });

  it("leaves auto at the upstream default and translates Claude thinking intent", () => {
    const auto = { reasoning_effort: "auto" };
    applyThinking("openai", deepseek, auto, "deploy");
    expect(auto).toEqual({});
    const body = { thinking: { type: "enabled", budget_tokens: 8192 } };
    applyThinking("openai", deepseek, body, "deploy");
    expect(body).toEqual({ reasoning_effort: "high" });
  });

  it.each([
    [deepseek, { input: 0.10, output: 0.35, cached: 0.003, reasoning: 0.35 }],
    [glm, { input: 0.05, output: 0.17, cached: 0.01, reasoning: 0.17 }],
  ])("uses Deploy pricing for %s", (model, price) => {
    expect(getPricingForModel("deploy", model)).toEqual(price);
  });
});
