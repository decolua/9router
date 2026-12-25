import { describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getCombos: vi.fn(async () => []),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));

vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: vi.fn(async () => ({})),
}));

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

describe("/v1/models enabledModels aggregation across active connections", () => {
  it("exposes full provider catalog when a later active connection is unrestricted", async () => {
    db.getProviderConnections.mockResolvedValue([
      {
        id: "free-1",
        provider: "codex",
        isActive: true,
        priority: 1,
        providerSpecificData: { enabledModels: ["gpt-6-luna"] },
      },
      {
        id: "plus-1",
        provider: "codex",
        isActive: true,
        priority: 2,
        providerSpecificData: {},
      },
    ]);

    const models = await buildModelsList(["llm"]);
    const ids = models.map((m) => m.id);
    expect(ids).toContain("cx/gpt-6-luna");
    expect(ids).toContain("cx/gpt-6.2-sol");
    expect(ids).toContain("cx/gpt-6.3-astra");
  });

  it("unions enabledModels when every active connection is restricted", async () => {
    db.getProviderConnections.mockResolvedValue([
      {
        id: "c1",
        provider: "codex",
        isActive: true,
        priority: 1,
        providerSpecificData: { enabledModels: ["gpt-6-luna"] },
      },
      {
        id: "c2",
        provider: "codex",
        isActive: true,
        priority: 2,
        providerSpecificData: { enabledModels: ["gpt-6.2-sol"] },
      },
    ]);

    const models = await buildModelsList(["llm"]);
    const ids = models.filter((m) => m.id.startsWith("cx/")).map((m) => m.id).sort();
    expect(ids).toEqual(["cx/gpt-6-luna", "cx/gpt-6.2-sol"]);
  });
});
