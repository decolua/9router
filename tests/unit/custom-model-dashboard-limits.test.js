// /api/models feeds every capability badge on the dashboard, combos included.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getCustomModels: vi.fn(), getProviderNodes: vi.fn() }));

vi.mock("@/models", () => ({
  getModelAliases: vi.fn(async () => ({})),
  setModelAlias: vi.fn(),
  getCustomModels: mocks.getCustomModels,
  getProviderNodes: mocks.getProviderNodes,
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: vi.fn(async () => ({})) }));

const { GET } = await import("../../src/app/api/models/route.js");

const NODE = "openai-compatible-chat-1";
const list = async () => (await (await GET()).json()).models;

describe("/api/models saved limits", () => {
  beforeEach(() => {
    mocks.getCustomModels.mockReset().mockResolvedValue([]);
    mocks.getProviderNodes.mockReset().mockResolvedValue([{ id: NODE, prefix: "mynode" }]);
  });

  it("serves a node's model with its saved limits and its prefixed name", async () => {
    mocks.getCustomModels.mockResolvedValue([
      { providerAlias: NODE, id: "m", type: "llm", caps: { contextWindow: 131072, maxOutput: 8192 } },
    ]);
    expect((await list()).find((m) => m.fullModel === `${NODE}/m`)).toMatchObject({
      prefixedModel: "mynode/m",
      caps: { contextWindow: 131072, maxOutput: 8192 },
    });
  });

  it("applies limits saved for a built-in model without listing it twice", async () => {
    mocks.getCustomModels.mockResolvedValue([
      { providerAlias: "cc", id: "claude-opus-5-5", type: "llm", caps: { contextWindow: 345678 } },
    ]);
    const matches = (await list()).filter((m) => m.routedModel === "cc/claude-opus-5-5");
    expect(matches).toHaveLength(1);
    expect(matches[0].caps.contextWindow).toBe(345678);
  });

  it("keeps the resolved defaults for a model saved without limits", async () => {
    mocks.getCustomModels.mockResolvedValue([{ providerAlias: NODE, id: "m", type: "llm" }]);
    const caps = (await list()).find((m) => m.fullModel === `${NODE}/m`).caps;
    expect(caps.contextWindow).toBe(200000);
  });

  it("reports no limits where only the defaults would answer", async () => {
    mocks.getCustomModels.mockResolvedValue([
      { providerAlias: NODE, id: "m", type: "llm" },
      { providerAlias: NODE, id: "half", type: "llm", caps: { contextWindow: 131072 } },
      { providerAlias: NODE, id: "gpt-6.1-sol", type: "llm" },
    ]);
    const models = await list();
    const limits = (id) => models.find((m) => m.fullModel === `${NODE}/${id}`).limits;
    expect(limits("m")).toEqual({ contextWindow: null, maxOutput: null });
    expect(limits("half")).toEqual({ contextWindow: 131072, maxOutput: null });
    expect(limits("gpt-6.1-sol")).toEqual({ contextWindow: 1050000, maxOutput: 128000 });
  });

  it("does not read the nodes when no model needs them", async () => {
    mocks.getCustomModels.mockResolvedValue([{ providerAlias: "cmc", id: "m", type: "llm" }]);
    await list();
    expect(mocks.getProviderNodes).not.toHaveBeenCalled();
  });
});
