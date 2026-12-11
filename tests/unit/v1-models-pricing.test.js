import { describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getCombos: vi.fn(),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));

vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: vi.fn(async () => ({})),
}));
// The billing resolver: a user override for one model, nothing for the rest.
vi.mock("@/lib/db/repos/pricingRepo.js", () => ({
  getPricingForModel: vi.fn(async (provider, model) =>
    provider === "anthropic" && model === "claude-override-1"
      ? { input: 1, output: 2, cached: 0.1, cache_creation: 1.25 }
      : null),
}));

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

async function list(provider, enabledModels, combos = []) {
  db.getProviderConnections.mockResolvedValue([{
    id: 1, provider, isActive: true, providerSpecificData: { enabledModels },
  }]);
  db.getCombos.mockResolvedValue(combos);
  return buildModelsList(["llm"]);
}

describe("/v1/models pricing", () => {
  it("publishes per-token prices from the billing table for provider models", async () => {
    const models = await list("anthropic", ["claude-sonnet-5-5"]);
    const model = models.find((m) => m.id.endsWith("/claude-sonnet-5-5"));
    expect(model.pricing).toEqual({
      prompt: "0.000002", completion: "0.00001",
      input_cache_read: "1e-7", input_cache_write: "0.0000025",
    });
  });

  it("prefers the billing resolver (user override) over the static table", async () => {
    const models = await list("anthropic", ["claude-override-1"]);
    const model = models.find((m) => m.id.endsWith("/claude-override-1"));
    expect(model.pricing).toEqual({
      prompt: "0.000001", completion: "0.000002",
      input_cache_read: "1e-7", input_cache_write: "0.00000125",
    });
  });

  it("prices a combo at its first priced seat, through nested combos", async () => {
    const combos = [
      { name: "outer", models: ["inner", "anthropic/claude-haiku-5-5"] },
      { name: "inner", models: ["unknown/not-a-model", "cc/claude-opus-5-5"] },
    ];
    const models = await list("anthropic", [], combos);
    expect(models.find((m) => m.id === "inner").pricing.prompt).toBe("0.000004");
    expect(models.find((m) => m.id === "outer").pricing.prompt).toBe("0.000004");
  });

  it("omits pricing when no table knows the model", async () => {
    const models = await list("anthropic", [], [{ name: "mystery", models: ["unknown/not-a-model"] }]);
    expect(models.find((m) => m.id === "mystery").pricing).toBeUndefined();
  });
});
