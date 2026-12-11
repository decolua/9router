import { describe, expect, it, vi } from "vitest";

import { handleSystemoneCore } from "../../open-sse/handlers/systemoneCore.js";
import { getProvidersByKind } from "@/shared/constants/providers";
import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDERS, PROVIDER_MODELS } from "../../open-sse/providers/index.js";

describe("Alibaba Token Plan provider", () => {
  const entry = REGISTRY.find((e) => e.id === "alitp-intl");

  it("is registered as an OpenAI-compatible apikey provider", () => {
    expect(entry).toBeDefined();
    expect(entry.category).toBe("apikey");
    expect(PROVIDERS["alitp-intl"]).toBeDefined();
    expect(PROVIDERS["alitp-intl"].format).toBe("openai");
  });

  it("targets the Singapore Token Plan host in compatible mode", () => {
    // eu-central-1 answers IllegalEndpoint; the plan is Singapore-only.
    expect(PROVIDERS["alitp-intl"].baseUrl).toBe(
      "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions",
    );
  });

  it("does not collide with the other three Alibaba key types", () => {
    const hosts = ["alicode", "alicode-intl", "alims-intl", "alitp-intl"]
      .map((id) => new URL(PROVIDERS[id].baseUrl).host);
    expect(new Set(hosts).size).toBe(hosts.length);
  });

  it("exposes the models the plan actually serves", () => {
    const ids = (PROVIDER_MODELS["alitp-intl"] || []).map((m) => m.id);
    expect(ids).toEqual(expect.arrayContaining([
      "qwen3.8-max-preview",
      "qwen3.7-max",
      "qwen3.7-plus",
      "qwen3.6-flash",
      "glm-5.2",
      "deepseek-v4-pro",
    ]));
  });

  it("lists the Token Plan for both chat and System One with a typed decision model", () => {
    for (const kind of ["llm", "systemone"]) {
      expect(getProvidersByKind(kind).some((p) => p.id === entry.id)).toBe(true);
    }
    expect(PROVIDER_MODELS[entry.id]).toContainEqual(
      expect.objectContaining({ id: "decision-model", kind: "systemone" }),
    );
  });

  it("sends decision requests to the compatible-mode System One endpoint", async () => {
    const model = "decision-model";
    const body = {
      model: `${entry.id}/${model}`,
      state: "I was charged twice.",
      questions: { urgent: { type: "noul", instructions: "Is this urgent?" } },
    };
    const reply = { answers: { urgent: { type: "noul", noul: 0.81 } }, usage: { input_tokens: 89 } };
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(reply));
    try {
      const result = await handleSystemoneCore({
        body, modelInfo: { provider: entry.id, model }, credentials: { apiKey: "test-key" },
      });
      expect(result.success).toBe(true);
      expect(fetchMock).toHaveBeenCalledWith(
        "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/systemone",
        expect.objectContaining({
          method: "POST", headers: expect.objectContaining({ Authorization: "Bearer test-key" }),
          body: JSON.stringify({ ...body, model }),
        }),
      );
      expect(await result.response.json()).toEqual(reply);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("keeps every registry id unique after adding the provider", () => {
    const ids = REGISTRY.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
