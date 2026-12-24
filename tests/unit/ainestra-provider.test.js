import { describe, expect, it } from "vitest";

import ainestra from "../../open-sse/providers/registry/ainestra.js";
import { PROVIDERS, PROVIDER_MODELS } from "../../open-sse/providers/index.js";
import { getDefaultModel } from "../../open-sse/config/providerModels.js";
import { resolveTransport } from "../../open-sse/services/provider.js";
import { parseModel, resolveProviderAlias } from "../../open-sse/services/model.js";

describe("ainestra registry entry", () => {
  it("targets api.ainestracloud.com on OpenAI, Anthropic, and Responses lanes", () => {
    expect(PROVIDERS.ainestra.transports.map((t) => t.format))
      .toEqual(["openai", "claude", "openai-responses"]);
    expect(PROVIDERS.ainestra.format).toBe("openai");
    expect(PROVIDERS.ainestra.baseUrl).toBe("https://api.ainestracloud.com/v1/chat/completions");
    expect(PROVIDERS.ainestra.validateUrl).toBe("https://api.ainestracloud.com/v1/models");
    expect(resolveTransport("ainestra", "openai").baseUrl).toBe("https://api.ainestracloud.com/v1/chat/completions");
    expect(resolveTransport("ainestra", "claude").baseUrl).toBe("https://api.ainestracloud.com/v1/messages");
    expect(resolveTransport("ainestra", "openai-responses").baseUrl).toBe("https://api.ainestracloud.com/v1/responses");
    expect(ainestra.transports.every((t) => t.auth.scheme === "bearer")).toBe(true);
  });

  it("publishes live public catalog models without duplicates", () => {
    const ids = ainestra.models.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(PROVIDER_MODELS.ainestra.length).toBe(ids.length);
    expect(getDefaultModel("ainestra")).toBe("claude-opus-4-8");
    expect(ids).toEqual(
      expect.arrayContaining([
        "claude-opus-4-8",
        "claude-fable-5",
        "gpt-5.6-sol",
        "gpt-5.6-terra",
        "gpt-5.6-luna",
        "deepseek-v4-pro",
        "glm-5.2",
        "kimi-k3",
      ]),
    );
    expect(ainestra.passthroughModels).toBe(true);
  });

  it("routes the ain and ainestracloud aliases", () => {
    expect(resolveProviderAlias("ain")).toBe("ainestra");
    expect(resolveProviderAlias("ainestracloud")).toBe("ainestra");
    expect(parseModel("ain/deepseek-v4-pro")).toEqual({
      provider: "ainestra",
      model: "deepseek-v4-pro",
      isAlias: false,
      providerAlias: "ain",
    });
  });
});
