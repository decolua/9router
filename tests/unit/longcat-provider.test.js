import { describe, expect, it } from "vitest";

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDERS, PROVIDER_MODELS } from "../../open-sse/providers/index.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getModelsByProviderId } from "../../open-sse/config/providerModels.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { parseModel, resolveProviderAlias } from "../../open-sse/services/model.js";
import { APIKEY_PROVIDERS } from "../../src/shared/constants/providers.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";

const OPENAI_CHAT_URL = "https://api.longcat.chat/openai/v1/chat/completions";
const OPENAI_MODELS_URL = "https://api.longcat.chat/openai/v1/models";
const ANTHROPIC_MESSAGES_URL = "https://api.longcat.chat/anthropic/v1/messages";

describe("LongCat provider", () => {
  const entry = REGISTRY.find((candidate) => candidate.id === "longcat");

  it("registers longcat as an API-key provider with unique registry ids", () => {
    expect(entry).toBeDefined();
    expect(entry.category).toBe("apikey");
    expect(entry.authType).toBe("apikey");
    expect(entry.alias).toBe("longcat");
    expect(entry.display.name).toBe("LongCat");
    expect(entry.display.notice.apiKeyUrl).toBe("https://longcat.chat/platform/api_keys");

    const ids = REGISTRY.map((candidate) => candidate.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("resolves longcat aliases without colliding with opencode-go", () => {
    for (const alias of ["longcat", "lc", "meituan-longcat"]) {
      expect(resolveProviderAlias(alias)).toBe("longcat");
    }
    expect(resolveProviderAlias("ocg")).toBe("opencode-go");
    expect(parseModel("longcat/LongCat-2.5")).toMatchObject({
      provider: "longcat",
      model: "LongCat-2.5",
    });
  });

  it("targets the documented LongCat OpenAI and Anthropic endpoints", () => {
    expect(PROVIDERS.longcat).toBeDefined();
    expect(PROVIDERS.longcat.format).toBe("openai");
    expect(PROVIDERS.longcat.baseUrl).toBe(OPENAI_CHAT_URL);
    expect(PROVIDERS.longcat.validateUrl).toBe(OPENAI_MODELS_URL);
    expect(PROVIDERS.longcat.transports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ format: "openai", baseUrl: OPENAI_CHAT_URL }),
        expect.objectContaining({ format: "claude", baseUrl: ANTHROPIC_MESSAGES_URL }),
      ]),
    );
  });

  it("authenticates chat requests with Authorization: Bearer via DefaultExecutor", () => {
    expect(PROVIDERS.longcat.auth).toEqual({
      combined: true,
      header: "Authorization",
      scheme: "bearer",
    });
    const executor = getExecutor("longcat");
    expect(executor).toBeInstanceOf(DefaultExecutor);
    expect(executor.buildUrl("LongCat-2.5", true, 0, { apiKey: "test-key" })).toBe(OPENAI_CHAT_URL);
    expect(executor.buildHeaders({ apiKey: "test-key" }, true).Authorization).toBe("Bearer test-key");
  });

  it("seeds the LongCat model ids in the published model list", () => {
    const expectedIds = ["LongCat-2.5", "LongCat-2.6-Flash-Preview"];
    expect((PROVIDER_MODELS.longcat || []).map((model) => model.id)).toEqual(expectedIds);
    expect(getModelsByProviderId("longcat").map((model) => model.id)).toEqual(expectedIds);
    expect(entry.passthroughModels).toBe(true);
  });

  it("publishes verified context, output, vision and video limits for LongCat 2.5 and 2.6 Flash Preview", () => {
    for (const model of ["LongCat-2.5", "LongCat-2.6-Flash-Preview"]) {
      expect(getCapabilitiesForModel("longcat", model)).toMatchObject({
        vision: true,
        videoInput: true,
        reasoning: true,
        contextWindow: 1048576,
        maxOutput: 262144,
      });
    }
  });

  it("sends thinking.type on OpenAI chat without unsupported reasoning_effort", () => {
    const executor = getExecutor("longcat");
    const body = applyThinking("openai", "LongCat-2.5", {
      model: "LongCat-2.5",
      messages: [{ role: "user", content: "hi" }],
      reasoning_effort: "high",
    }, "longcat");
    const transformed = executor.transformRequest("LongCat-2.5", body, true, { apiKey: "test-key" });
    expect(transformed.thinking).toEqual({ type: "enabled" });
    expect(transformed.reasoning_effort).toBeUndefined();

    const off = applyThinking("openai", "LongCat-2.5", {
      model: "LongCat-2.5",
      messages: [{ role: "user", content: "hi" }],
      reasoning_effort: "none",
    }, "longcat");
    expect(executor.transformRequest("LongCat-2.5", off, true, { apiKey: "test-key" }).thinking).toEqual({ type: "disabled" });
  });

  it("exposes LongCat in dashboard API-key provider metadata", () => {
    expect(APIKEY_PROVIDERS.longcat).toMatchObject({
      id: "longcat",
      name: "LongCat",
    });
  });
});
