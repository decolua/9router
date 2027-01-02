import { afterAll, describe, expect, it, vi } from "vitest";
import { buildModelGroups, collectModelValues } from "@/shared/utils/selectableModels.js";

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getCombos: vi.fn(async () => []),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
  readProviderCatalogs: vi.fn(async () => new Map()),
}));

vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({ readProviderCatalogs: db.readProviderCatalogs }));
vi.mock("@/shared/constants/providers", async (importOriginal) => ({
  ...await importOriginal(), FREE_PROVIDERS: {},
}));
vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("No live discovery in catalog tests")));
afterAll(() => vi.unstubAllGlobals());

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

async function listMuse(...authTypes) {
  db.getProviderConnections.mockResolvedValue(authTypes.map((authType, id) => ({
    id: String(id), provider: "muse", authType, isActive: true,
  })));
  const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
  return models.filter((m) => m.owned_by === "muse").map((m) => m.id);
}

describe("Muse Model API catalog", () => {
  it("filters only direct API keys in the picker, leaving subscriptions and OpenCode alone", () => {
    const connections = [{ provider: "muse", authType: "apikey", isActive: true }];
    const picker = () => collectModelValues(buildModelGroups({ connections, allConnections: connections }));
    const values = picker();
    expect(values).not.toContain("muse/muse-spark-1.3-contributor");
    expect(values).toContain("muse/muse-spark-1.3");
    expect(values).toContain("oc/muse-spark-1.3-contributor-free");
    connections.push({ provider: "muse", authType: "oauth", isActive: true });
    expect(picker()).toContain("muse/muse-spark-1.3-contributor");
  });

  it("omits retired Contributor variants for API keys and keeps Standard models", async () => {
    const ids = await listMuse("apikey");
    for (const version of ["1.2", "1.3"]) {
      expect(ids).toContain(`muse/muse-spark-${version}`);
      expect(ids).not.toContain(`muse/muse-spark-${version}-contributor`);
    }
  });

  it("preserves subscription models even when an API key comes first", async () => {
    const ids = await listMuse("apikey", "oauth");
    expect(ids).toContain("muse/muse-spark-1.2-contributor");
    expect(ids).toContain("muse/muse-spark-1.3-contributor");
  });

  it("filters a stale saved catalog without dropping new models", async () => {
    db.readProviderCatalogs.mockResolvedValueOnce(new Map([["muse", {
      models: [{ id: "muse-spark-1.3-contributor" }, { id: "muse-new" }],
    }]]));
    const ids = await listMuse("apikey");
    expect(ids).not.toContain("muse/muse-spark-1.3-contributor");
    expect(ids).toContain("muse/muse-new");
  });
});
