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

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

// devin-cli's executor spawns `devin acp` on the host running 9router, so work
// sent to it executes on the gateway host — a network caller's own repo paths
// don't exist there (observed: the "devin-swe" combo silently ran a task
// against a scratch tmpdir). /v1/models must flag such entries `remote_only`,
// directly and through any combo containing them, so routers and agents send
// local-repo work to caller-host models instead.
describe("remote_only marking in /v1/models", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getProviderConnections.mockResolvedValue([]);
    mocks.getCustomModels.mockResolvedValue([]);
    mocks.getModelAliases.mockResolvedValue({});
    mocks.getDisabledModels.mockResolvedValue({});
  });

  it("marks combos containing a remote-only provider seat", async () => {
    mocks.getCombos.mockResolvedValue([
      { name: "devin-swe", kind: null, models: ["dv/swe-1.6"] },
      { name: "local-only", kind: null, models: ["cx/gpt-6.1-sol"] },
    ]);

    const models = await buildModelsList(["llm"]);
    expect(models.find((m) => m.id === "devin-swe")?.remote_only).toBe(true);
    expect(models.find((m) => m.id === "local-only")?.remote_only).toBeUndefined();
  });

  it("marks remote-only through nested combos", async () => {
    mocks.getCombos.mockResolvedValue([
      { name: "inner", kind: null, models: ["dv/swe-1.6"] },
      { name: "outer", kind: null, models: ["cx/gpt-6.1-sol", "inner"] },
    ]);

    const models = await buildModelsList(["llm"]);
    expect(models.find((m) => m.id === "outer")?.remote_only).toBe(true);
  });

  it("marks remote-only provider models on the connected path", async () => {
    mocks.getCombos.mockResolvedValue([]);
    mocks.getProviderConnections.mockResolvedValue([
      { provider: "devin-cli", isActive: true, providerSpecificData: { enabledModels: ["swe-1.6"] } },
    ]);

    const models = await buildModelsList(["llm"]);
    const dv = models.find((m) => m.id === "devin-cli/swe-1.6");
    expect(dv).toBeTruthy();
    expect(dv.remote_only).toBe(true);
  });

  it("marks remote-only custom models on the db-unavailable path", async () => {
    mocks.getCombos.mockResolvedValue([]);
    mocks.getProviderConnections.mockResolvedValue([]);
    mocks.getCustomModels.mockResolvedValue([{ providerAlias: "dv", id: "swe-1.6", type: "llm" }]);

    const models = await buildModelsList(["llm"]);
    const dv = models.find((m) => m.id === "dv/swe-1.6");
    expect(dv).toBeTruthy();
    expect(dv.remote_only).toBe(true);
  });
});
