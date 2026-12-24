import { afterEach, describe, expect, it, vi } from "vitest";
import { getCapabilitiesForModel, setCatalogSource } from "open-sse/providers/capabilities.js";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { applyThinking } from "open-sse/translator/concerns/thinkingUnified.js";

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: async () => [{ id: "kimi-test", provider: "kimi", isActive: true }],
  getCombos: async () => [],
  getCustomModels: async () => [],
  getModelAliases: async () => ({}),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({ readProviderCatalogs: async () => new Map() }));

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");
afterEach(() => {
  vi.unstubAllGlobals();
  setCatalogSource(null);
});

describe("Kimi Code K3.2 Flash", () => {
  it("recognizes the official Coding Plan id", () => {
    expect(getCapabilitiesForModel("kimi", "k3.2-flash")).toMatchObject({
      contextWindow: 1048576,
      maxOutput: 131072,
      reasoning: true,
      thinkingFormat: "kimi",
      thinkingCanDisable: false,
      vision: true,
      videoInput: true,
    });
    expect(getModelsByProviderId("kimi").find(model => model.id === "k3.2-flash")).toBeDefined();
  });

  it.each(["low", "high", "max"])("forwards reasoning_effort %s", (effort) => {
    expect(applyThinking("openai", "k3.2-flash", { reasoning_effort: effort }, "kimi").reasoning_effort).toBe(effort);
  });

  it("advertises the context length and reasoning support to model clients", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Offline test")));
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    expect(models.find(model => model.id === "kimi/k3.2-flash")).toMatchObject({
      context_length: 1048576,
      capabilities: { contextWindow: 1048576, reasoning: true, vision: true },
    });
  });

  it("does not extend the profile to unknown bare ids", () => {
    expect(getCapabilitiesForModel("kimi", "k3.2-unknown").reasoning).toBe(false);
  });
});
