import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ connection: null }));

vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({
  getProviderConnections: async (filter = {}) => {
    const conn = db.connection;
    if (!conn || conn.isActive === false) return [];
    if (filter.provider && conn.provider !== filter.provider) return [];
    return [conn];
  },
  listCatalogProviders: async () => [],
  readProviderCatalogs: async () => new Map(),
  saveProviderCatalog: async () => true,
}));
vi.mock("@/models", () => ({
  getProviderConnectionById: async (id) => (id === db.connection?.id ? db.connection : null),
}));

const { GET } = await import("../../src/app/api/providers/[id]/models/route.js");
const { clearCodeBuddyModelCache } = await import("../../open-sse/services/codebuddyModels.js");
const { getCapabilitiesForModel, setProviderCapsSource } = await import("../../open-sse/providers/capabilities.js");
const { getThinkingLevels, setProviderThinkingLevelsSource } = await import("../../open-sse/providers/thinkingLevels.js");
const { LIVE_CATALOG_PROVIDERS, supportsLiveCatalog } = await import("../../src/shared/utils/selectableModels.js");

const liveModels = [{
  id: "minimax-m4",
  name: "MiniMax-M4",
  maxInputTokens: 1200000,
  maxOutputTokens: 222000,
  supportsImages: true,
  supportsReasoning: true,
  supportsToolCall: true,
  onlyReasoning: true,
  reasoning: { canDisableThinking: false, supportedEfforts: ["low", "high"] },
}];

beforeEach(() => {
  clearCodeBuddyModelCache();
  setProviderCapsSource(null);
  setProviderThinkingLevelsSource(null);
  db.connection = {
    id: "cb-conn-1",
    provider: "codebuddy-cn",
    isActive: true,
    accessToken: "token-1",
    providerSpecificData: {},
  };
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ data: { models: liveModels } }),
  })));
});

afterEach(() => {
  clearCodeBuddyModelCache();
  setProviderCapsSource(null);
  setProviderThinkingLevelsSource(null);
  vi.unstubAllGlobals();
});

describe("CodeBuddy dashboard live catalog", () => {
  it("serves the live catalog through the provider-models route and installs live caps and levels", async () => {
    const res = await GET(new Request("http://localhost/api/providers/cb-conn-1/models"), {
      params: Promise.resolve({ id: "cb-conn-1" }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.warning).toBeUndefined();
    const model = data.models.find((entry) => entry.id === "minimax-m4");
    expect(model).toMatchObject({ id: "minimax-m4", name: "MiniMax-M4" });
    // Live product-config metadata feeds the capability/thinking-level hooks.
    expect(getCapabilitiesForModel("codebuddy-cn", "minimax-m4")).toMatchObject({
      vision: true,
      reasoning: true,
      contextWindow: 1200000,
      maxOutput: 222000,
      thinkingCanDisable: false,
    });
    expect(getThinkingLevels("codebuddy-cn", "minimax-m4")).toEqual(["low", "high"]);
  });

  it("returns an empty list with a warning on upstream failure so callers keep static rows", async () => {
    // Use codebuddy-intl so sync pool retry state from the previous case is independent.
    db.connection = { ...db.connection, id: "cb-intl-conn", provider: "codebuddy-intl" };
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 503 })));
    const res = await GET(new Request("http://localhost/api/providers/cb-intl-conn/models"), {
      params: Promise.resolve({ id: "cb-intl-conn" }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.models).toEqual([]);
    expect(data.warning).toMatch(/CodeBuddy returned no models/i);
  });

  it("registers both CodeBuddy providers in the shared and provider-page live catalog checks", () => {
    expect(LIVE_CATALOG_PROVIDERS).toEqual(expect.arrayContaining(["codebuddy-cn", "codebuddy-intl"]));
    expect(supportsLiveCatalog({ provider: "codebuddy-cn", isActive: true })).toBe(true);
    expect(supportsLiveCatalog({ provider: "codebuddy-intl", isActive: true })).toBe(true);
  });
});
