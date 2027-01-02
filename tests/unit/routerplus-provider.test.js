import { describe, expect, it } from "vitest";

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDERS, PROVIDER_MODELS } from "../../open-sse/providers/index.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { resolveProviderAlias, parseModel } from "../../open-sse/services/model.js";
import {
  AI_PROVIDERS,
  APIKEY_PROVIDERS,
  USAGE_SUPPORTED_PROVIDERS,
  USAGE_APIKEY_PROVIDERS,
} from "../../src/shared/constants/providers.js";

describe("RouterPlus provider", () => {
  const entry = REGISTRY.find((e) => e.id === "routerplus");

  it("registers identity, transport, discovery and quota support", () => {
    expect(entry).toBeDefined();
    expect(entry.alias).toBe("routerplus");
    expect(entry.category).toBe("apikey");
    expect(entry.passthroughModels).toBe(true);
    expect(entry.modelsFetcher).toEqual({
      url: "https://api.routerplus.com/v1/models",
      type: "openai",
    });
    expect(entry.features).toEqual({ usage: true, usageApikey: true });
    expect(entry.display.name).toBe("RouterPlus");
    expect(entry.display.website).toBe("https://routerplus.com");
    expect(PROVIDERS.routerplus).toEqual({
      baseUrl: "https://api.routerplus.com/v1/chat/completions",
      validateUrl: "https://api.routerplus.com/v1/models",
      usage: { url: "https://api.routerplus.com/v1/usage/t3code" },
      format: "openai",
    });
    expect(getExecutor("routerplus")).toBeInstanceOf(DefaultExecutor);
    expect(USAGE_SUPPORTED_PROVIDERS).toContain("routerplus");
    expect(USAGE_APIKEY_PROVIDERS).toContain("routerplus");
  });

  it("is selectable and routable with seeded chat models", () => {
    expect(AI_PROVIDERS.routerplus).toBeDefined();
    expect(APIKEY_PROVIDERS.routerplus).toBeDefined();
    expect(resolveProviderAlias("routerplus")).toBe("routerplus");
    expect(parseModel("routerplus/claude-haiku-4-5")).toMatchObject({
      provider: "routerplus",
      model: "claude-haiku-4-5",
    });
    expect(parseModel("routerplus/deepseek/deepseek-v4.1-flash-1017")).toMatchObject({
      provider: "routerplus",
      model: "deepseek/deepseek-v4.1-flash-1017",
    });
    const ids = PROVIDER_MODELS.routerplus.map((m) => m.id);
    for (const id of ["claude-haiku-4-5", "gpt-4o-mini", "moonshotai/kimi-k3", "z-ai/glm-5.3", "x-ai/grok-4.6"]) {
      expect(ids).toContain(id);
    }
  });
});
