import { afterEach, describe, expect, it, vi } from "vitest";
import { FREE_PROVIDERS } from "../../src/shared/constants/providers.js";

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

const noAuthFreeAliases = new Set(
  Object.values(FREE_PROVIDERS).filter((p) => p.noAuth).map((p) => p.alias),
);

const opencodeCatalog = () => Response.json({
  models: [
    { id: "deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Flash Free" },
    { id: "jev-1.13-free", name: "Jev 1.13 Free" },
  ],
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("/v1/models exposes only connected or no-auth free providers", () => {
  it("does not fall back to every provider catalog when no connection is active", async () => {
    db.getProviderConnections.mockResolvedValue([]);
    vi.stubGlobal("fetch", vi.fn(async () => opencodeCatalog()));

    const models = await buildModelsList(["llm"]);

    expect(models.map((m) => m.id)).toContain("oc/deepseek-v4.1-flash-free");
    expect(models.every((m) => noAuthFreeAliases.has(m.owned_by))).toBe(true);
  });

  it("does not advertise an inactive connection's provider", async () => {
    db.getProviderConnections.mockResolvedValue([
      { id: "c1", provider: "qoder", isActive: false, providerSpecificData: {} },
    ]);
    vi.stubGlobal("fetch", vi.fn(async () => opencodeCatalog()));

    const models = await buildModelsList(["llm"]);

    expect(models.every((m) => noAuthFreeAliases.has(m.owned_by))).toBe(true);
    expect(models.some((m) => m.id.startsWith("qd/"))).toBe(false);
    expect(models.some((m) => m.id.startsWith("qdcn/"))).toBe(false);
  });
});
