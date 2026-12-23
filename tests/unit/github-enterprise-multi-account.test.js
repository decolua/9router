import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  connections: [],
  models: new Map(),
  resolveCopilotModels: vi.fn(),
  updateProviderCredentials: vi.fn(async () => true),
  getDisabledModels: vi.fn(async () => ({})),
}));
const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(async () => state.connections),
  getProviderConnectionById: vi.fn(async (id) => state.connections.find((conn) => conn.id === id)),
  getCombos: vi.fn(async () => []),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
  getSettings: vi.fn(async () => ({})),
  getProxyPools: vi.fn(async () => []),
  validateApiKey: vi.fn(),
  updateProviderConnection: vi.fn(),
}));

vi.mock("@/lib/localDb", () => db);
vi.mock("@/models", () => ({
  getProviderConnectionById: db.getProviderConnectionById,
  getProviderConnections: db.getProviderConnections,
  getProviderNodes: vi.fn(async () => []),
  createProviderConnection: vi.fn(),
  getProviderNodeById: vi.fn(),
  getProxyPoolById: vi.fn(),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: state.getDisabledModels }));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({
  readProviderCatalogs: vi.fn(async () => new Map()),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
  pickProxyPoolId: vi.fn(),
}));
vi.mock("@/sse/services/tokenRefresh", () => ({
  updateProviderCredentials: state.updateProviderCredentials,
  checkAndRefreshToken: vi.fn(async (_provider, credentials) => credentials),
}));
vi.mock("open-sse/services/copilotModels.js", () => ({
  resolveCopilotModels: state.resolveCopilotModels,
}));

const { getProviderCredentials } = await import("../../src/sse/services/auth.js");
const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");
const { GET } = await import("../../src/app/api/providers/[id]/models/route.js");
const { GET: getProviders } = await import("../../src/app/api/providers/route.js");

function connection(id, tenant, extra = {}) {
  return {
    id, provider: "github-enterprise", isActive: true, accessToken: `fake-${id}`,
    providerSpecificData: { enterpriseUrl: `https://${tenant}.ghe.com`, ...extra },
  };
}

beforeEach(() => {
  db.getProviderConnections.mockReset().mockImplementation(async () => state.connections);
  state.getDisabledModels.mockReset().mockResolvedValue({});
  state.connections = [connection("a", "one"), connection("b", "two")];
  state.models = new Map([
    ["a", [{ id: "shared" }, { id: "only-a" }]],
    ["b", [{ id: "shared" }, { id: "only-b" }]],
  ]);
  state.resolveCopilotModels.mockReset().mockImplementation(async (conn) => {
    const models = state.models.get(conn.id);
    return models ? { models } : null;
  });
});

describe("Enterprise account model isolation", () => {
  it("advertises the union of active accounts, without duplicates", async () => {
    state.connections.push({ ...connection("inactive", "three"), isActive: false });
    state.models.set("inactive", [{ id: "inactive-only" }]);
    const scheduler = globalThis.__routerModelSync;
    globalThis.__routerModelSync = {};
    try {
      const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
      expect(models.filter((model) => model.owned_by === "ghe").map((model) => model.id).sort())
        .toEqual(["ghe/only-a", "ghe/only-b", "ghe/shared"]);
    } finally {
      globalThis.__routerModelSync = scheduler;
    }
  });

  it("returns each account's own catalog from its models endpoint", async () => {
    const res = await GET(new Request("http://localhost/api/providers/b/models"), {
      params: Promise.resolve({ id: "b" }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).models.map((model) => model.id)).toEqual(["shared", "only-b"]);
    expect(state.resolveCopilotModels).toHaveBeenCalledWith(
      expect.objectContaining({ id: "b" }), expect.objectContaining({ enterprise: true }),
    );
  });

  it("does not fetch an Enterprise catalog when the provider is disabled", async () => {
    state.getDisabledModels.mockResolvedValue({ ghe: ["*"] });
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    expect(models.some((model) => model.owned_by === "ghe")).toBe(false);
    expect(state.resolveCopilotModels).not.toHaveBeenCalled();
  });

  it("returns the union to the dashboard without disclosing Copilot credentials", async () => {
    state.connections[0].providerSpecificData.copilotToken = "fake-copilot-secret";
    const res = await getProviders(new Request("http://localhost/api/providers?include=models"));
    const data = await res.json();
    expect(data.liveModels["github-enterprise"].map((model) => model.id).sort())
      .toEqual(["only-a", "only-b", "shared"]);
    expect(JSON.stringify(data)).not.toContain("fake-copilot-secret");
    expect(data.connections[0].providerSpecificData.enterpriseUrl).toBe("https://one.ghe.com");
  });

  it("selects only accounts permitted to serve the requested model", async () => {
    expect((await getProviderCredentials("github-enterprise", null, "only-b")).connectionId).toBe("b");
    expect((await getProviderCredentials("github-enterprise", null, "only-a")).connectionId).toBe("a");
    expect((await getProviderCredentials("github-enterprise", new Set(["a"]), "shared")).connectionId).toBe("b");
  });

  it("does not use a catalog after the connection identity changes", async () => {
    const changed = {
      ...state.connections[1],
      accessToken: "fake-changed",
      providerSpecificData: { ...state.connections[1].providerSpecificData, githubUserId: 99 },
    };
    db.getProviderConnections
      .mockResolvedValueOnce(state.connections)
      .mockResolvedValueOnce([state.connections[0], changed]);
    expect(await getProviderCredentials("github-enterprise", null, "only-b")).toBeNull();
  });

  it("does not route or advertise models from unavailable or disabled catalogs", async () => {
    state.models.delete("a");
    state.connections[1].providerSpecificData.enabledModels = ["only-b"];
    expect(await getProviderCredentials("github-enterprise", null, "shared"))
      .toEqual({ noEligibleEnterpriseAccounts: true });
    expect((await getProviderCredentials("github-enterprise", null, "only-b")).connectionId).toBe("b");
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    expect(models.filter((model) => model.owned_by === "ghe").map((model) => model.id))
      .toEqual(["ghe/only-b"]);
  });
});
