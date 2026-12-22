import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getCombos: vi.fn(),
  getCustomModels: vi.fn(),
  getModelAliases: vi.fn(),
  getDisabledModels: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getCombos: mocks.getCombos,
  getCustomModels: mocks.getCustomModels,
  getModelAliases: mocks.getModelAliases,
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: mocks.getDisabledModels }));

const { DEFAULT_CAPABILITIES } = await import("open-sse/providers/capabilities.js");
const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

describe("custom model /v1/models metadata", () => {
  beforeEach(() => {
    mocks.getCombos.mockResolvedValue([]);
    mocks.getModelAliases.mockResolvedValue({});
    mocks.getDisabledModels.mockResolvedValue({});
    mocks.getProviderConnections.mockResolvedValue([
      {
        provider: "openai-compatible-node-a",
        isActive: true,
        providerSpecificData: { prefix: "prefix-a", enabledModels: ["shared", "unknown"] },
      },
      {
        provider: "openai-compatible-node-b",
        isActive: true,
        providerSpecificData: { prefix: "prefix-b", enabledModels: ["shared"] },
      },
    ]);
    mocks.getCustomModels.mockResolvedValue([
      {
        providerAlias: "openai-compatible-node-a",
        id: "shared",
        type: "llm",
        caps: { contextWindow: 131072, maxOutput: 8192 },
      },
      {
        providerAlias: "openai-compatible-node-b",
        id: "shared",
        type: "llm",
        caps: { contextWindow: 262144, maxOutput: 16384 },
      },
      { providerAlias: "openai-compatible-node-a", id: "unknown", type: "llm" },
    ]);
  });

  it("exposes provider-scoped saved limits under configured prefixes", async () => {
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    const a = models.find((model) => model.id === "prefix-a/shared");
    const b = models.find((model) => model.id === "prefix-b/shared");

    expect(a).toMatchObject({
      context_length: 131072,
      max_input_tokens: 131072,
      max_completion_tokens: 8192,
      max_output_tokens: 8192,
      capabilities: { contextWindow: 131072, maxOutput: 8192 },
    });
    expect(b).toMatchObject({
      context_length: 262144,
      max_completion_tokens: 16384,
      capabilities: { contextWindow: 262144, maxOutput: 16384 },
    });
  });

  it("keeps publishing the resolved defaults for a custom model saved without limits", async () => {
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    const unknown = models.find((model) => model.id === "prefix-a/unknown");

    expect(unknown).toBeDefined();
    expect(unknown.context_length).toBe(DEFAULT_CAPABILITIES.contextWindow);
    expect(unknown.max_completion_tokens).toBe(DEFAULT_CAPABILITIES.maxOutput);
  });

  it("lets saved limits override a built-in model of the same id", async () => {
    mocks.getProviderConnections.mockResolvedValue([{ provider: "claude", isActive: true, providerSpecificData: {} }]);
    mocks.getCustomModels.mockResolvedValue([
      { providerAlias: "cc", id: "claude-opus-5-5", type: "llm", caps: { contextWindow: 345678 } },
    ]);
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    const matches = models.filter((model) => model.id === "cc/claude-opus-5-5");

    expect(matches).toHaveLength(1);
    expect(matches[0].context_length).toBe(345678);
  });

  it("publishes saved limits when no connection is available", async () => {
    mocks.getProviderConnections.mockRejectedValue(new Error("database is locked"));
    mocks.getCustomModels.mockResolvedValue([
      { providerAlias: "custom-node", id: "saved", type: "llm", caps: { contextWindow: 131072 } },
    ]);
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });

    expect(models.find((model) => model.id === "custom-node/saved")?.context_length).toBe(131072);
  });
});

describe("combos of models with saved limits", () => {
  const comboEntry = async (combos, name) => {
    mocks.getCombos.mockResolvedValue(combos);
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    return models.find((model) => model.id === name);
  };

  beforeEach(() => {
    mocks.getModelAliases.mockResolvedValue({});
    mocks.getDisabledModels.mockResolvedValue({});
    mocks.getProviderConnections.mockResolvedValue([
      { provider: "openai-compatible-node-a", isActive: true, providerSpecificData: { prefix: "prefix-a" } },
      { provider: "claude", isActive: true, providerSpecificData: {} },
    ]);
    mocks.getCustomModels.mockResolvedValue([
      { providerAlias: "openai-compatible-node-a", id: "big", type: "llm", caps: { contextWindow: 1000000, maxOutput: 128000 } },
      { providerAlias: "openai-compatible-node-a", id: "huge", type: "llm", caps: { contextWindow: 2000000, maxOutput: 150000 } },
      { providerAlias: "openai-compatible-node-a", id: "small", type: "llm", caps: { contextWindow: 32768 } },
      { providerAlias: "cc", id: "brand-new-model", type: "llm", caps: { contextWindow: 700000 } },
    ]);
  });

  it("uses the smallest saved window instead of the 200k default", async () => {
    const entry = await comboEntry([{ name: "c", models: ["prefix-a/big", "prefix-a/huge"] }], "c");
    expect(entry.context_length).toBe(1000000);
    expect(entry.max_completion_tokens).toBe(128000);
    expect(entry.capabilities.contextWindow).toBe(1000000);
  });

  it("lowers the combo to a saved window below the default", async () => {
    const entry = await comboEntry([{ name: "c", models: ["prefix-a/big", "prefix-a/small"] }], "c");
    expect(entry.context_length).toBe(32768);
  });

  it("keeps the default for a seat without saved limits", async () => {
    const entry = await comboEntry([{ name: "c", models: ["prefix-a/big", "prefix-a/unlisted"] }], "c");
    expect(entry.context_length).toBe(DEFAULT_CAPABILITIES.contextWindow);
  });

  it.each(["cc/brand-new-model", "claude/brand-new-model", "cc/brand-new-model(high)"])(
    "resolves the seat spelled %s", async (seat) => {
      const entry = await comboEntry([{ name: "c", models: [seat] }], "c");
      expect(entry.context_length).toBe(700000);
    },
  );

  it("reaches nested combos", async () => {
    const entry = await comboEntry([
      { name: "inner", models: ["prefix-a/big"] },
      { name: "outer", models: ["inner", "prefix-a/huge"] },
    ], "outer");
    expect(entry.context_length).toBe(1000000);
    expect(entry.capabilities.contextWindow).toBe(1000000);
  });
});
