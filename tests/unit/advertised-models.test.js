import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADVERTISED_MODELS_MAX_ENTRIES,
  ADVERTISED_MODELS_MAX_ENTRY_LENGTH,
  ADVERTISED_MODELS_MAX_TOKEN_LIMIT,
  applyAdvertisedModelOverrides,
  filterAdvertisedModels,
  normalizeAdvertisedModelList,
  normalizeAdvertisedModelsConfig,
  validateAdvertisedModelsInput,
} from "@/shared/utils/advertisedModels";

const state = vi.hoisted(() => ({
  settings: { advertisedModels: { mode: "all", models: [] } },
  connections: [],
  combos: [],
  customModels: [],
  modelAliases: {},
  providerNodes: [],
  keys: {},
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(async () => state.settings),
  updateSettings: vi.fn(async (updates) => {
    state.settings = { ...state.settings, ...updates };
    return state.settings;
  }),
  getProviderConnections: vi.fn(async () => state.connections),
  getCombos: vi.fn(async () => state.combos),
  getCustomModels: vi.fn(async () => state.customModels),
  getModelAliases: vi.fn(async () => state.modelAliases),
  getProviderNodes: vi.fn(async () => state.providerNodes),
}));

vi.mock("@/lib/db/index.js", () => ({
  getSettings: vi.fn(async () => state.settings),
  updateSettings: vi.fn(async (updates) => {
    state.settings = { ...state.settings, ...updates };
    return state.settings;
  }),
  getProviderNodes: vi.fn(async () => state.providerNodes),
}));

vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: vi.fn(async () => ({})),
}));

vi.mock("@/lib/db/repos/combosRepo.js", () => ({
  getCombos: vi.fn(async () => state.combos),
}));

vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({
  getApiKeyByKey: vi.fn(async (key) => state.keys[key] || null),
}));

const v1ModelsRoute = await import("../../src/app/api/v1/models/route.js");
const v1ModelLookupRoute = await import("../../src/app/api/v1/models/[...model]/route.js");
const catalogRoute = await import("../../src/app/api/models/catalog/route.js");

describe("advertisedModels pure helpers", () => {
  it("normalizes lists by trimming, dropping empties, and deduping case-insensitively", () => {
    expect(
      normalizeAdvertisedModelList(["  cx/gpt-5  ", "", "CX/GPT-5", "cc/claude-sonnet-4-6", 123, null]),
    ).toEqual(["cx/gpt-5", "cc/claude-sonnet-4-6"]);
  });

  it("coerces missing or unknown config modes safely to 'all'", () => {
    expect(normalizeAdvertisedModelsConfig(null)).toEqual({ mode: "all", models: [], overrides: {} });
    expect(normalizeAdvertisedModelsConfig({ mode: "bogus", models: ["a/b"] })).toEqual({
      mode: "all",
      models: ["a/b"],
      overrides: {},
    });
    expect(normalizeAdvertisedModelsConfig({ mode: "allowlist", models: [" a/b ", "A/B"] })).toEqual({
      mode: "allowlist",
      models: ["a/b"],
      overrides: {},
    });
  });

  it("validates API input strictly and rejects invalid shapes/bounds", () => {
    expect(validateAdvertisedModelsInput(null).ok).toBe(false);
    expect(validateAdvertisedModelsInput({ mode: "allowlist", models: [], extra: 1 }).ok).toBe(false);
    expect(validateAdvertisedModelsInput({ mode: "deny", models: [] }).ok).toBe(false);
    expect(validateAdvertisedModelsInput({ mode: "allowlist", models: [42] }).ok).toBe(false);
    expect(
      validateAdvertisedModelsInput({
        mode: "allowlist",
        models: ["a".repeat(ADVERTISED_MODELS_MAX_ENTRY_LENGTH + 1)],
      }).ok,
    ).toBe(false);
    expect(
      validateAdvertisedModelsInput({
        mode: "allowlist",
        models: Array.from({ length: ADVERTISED_MODELS_MAX_ENTRIES + 1 }, (_, i) => `p/m-${i}`),
      }).ok,
    ).toBe(false);
    expect(
      validateAdvertisedModelsInput({
        mode: "all",
        models: [],
        overrides: { "crow/minimax-m4": { contextWindow: -10 } },
      }).ok,
    ).toBe(false);
    expect(
      validateAdvertisedModelsInput({
        mode: "all",
        models: [],
        overrides: { "crow/minimax-m4": { maxOutput: ADVERTISED_MODELS_MAX_TOKEN_LIMIT + 1 } },
      }).ok,
    ).toBe(false);
    expect(
      validateAdvertisedModelsInput({
        mode: "all",
        models: [],
        overrides: { "crow/minimax-m4": { unknown: 123 } },
      }).ok,
    ).toBe(false);

    const ok = validateAdvertisedModelsInput({
      mode: "allowlist",
      models: [" cx/gpt-5 ", "CX/GPT-5", "my-combo"],
      overrides: {
        " crow/minimax-m4 ": { contextWindow: 1000000, maxOutput: 131072 },
        "CROW/MINIMAX-M4": { contextWindow: 500000 },
        "empty/model": { contextWindow: null, maxOutput: undefined },
      },
    });
    expect(ok).toEqual({
      ok: true,
      value: {
        mode: "allowlist",
        models: ["cx/gpt-5", "my-combo"],
        overrides: { "crow/minimax-m4": { contextWindow: 1000000, maxOutput: 131072 } },
      },
    });
  });

  it("applies per-model contextWindow and maxOutput overrides in both modes", () => {
    const candidates = [
      {
        id: "crow/minimax-m4",
        owned_by: "crow",
        context_length: 200000,
        max_completion_tokens: 131072,
        capabilities: { reasoning: true, contextWindow: 200000, maxOutput: 131072 },
      },
    ];
    const overridden = applyAdvertisedModelOverrides(candidates, {
      mode: "all",
      models: [],
      overrides: { "CROW/MINIMAX-M4": { contextWindow: 1000000, maxOutput: 262144 } },
    });
    expect(overridden[0]).toMatchObject({
      context_length: 1000000,
      max_completion_tokens: 262144,
      capabilities: { reasoning: true, contextWindow: 1000000, maxOutput: 262144 },
    });
  });

  it("filters candidate lists only in allowlist mode (case-insensitive)", () => {
    const candidates = [
      { id: "Main", owned_by: "combo" },
      { id: "cx/gpt-5", owned_by: "cx" },
      { id: "cc/claude-sonnet-4-6", owned_by: "cc" },
    ];

    expect(filterAdvertisedModels(candidates, { mode: "all", models: [] })).toEqual(candidates);
    expect(filterAdvertisedModels(candidates, { mode: "allowlist", models: [] })).toEqual([]);
    expect(
      filterAdvertisedModels(candidates, { mode: "allowlist", models: ["MAIN", "cc/claude-sonnet-4-6"] }),
    ).toEqual([
      { id: "Main", owned_by: "combo" },
      { id: "cc/claude-sonnet-4-6", owned_by: "cc" },
    ]);
  });
});

describe("/v1/models and /api/models/catalog integration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.settings = { advertisedModels: { mode: "all", models: [] } };
    state.connections = [
      {
        id: "conn-1",
        provider: "openai",
        isActive: true,
        providerSpecificData: { enabledModels: ["gpt-4o", "gpt-4.1", "o3-mini"] },
      },
      {
        id: "conn-2",
        provider: "claude",
        isActive: true,
        providerSpecificData: { enabledModels: ["claude-sonnet-4-6", "claude-opus-4-6"] },
      },
    ];
    state.combos = [{ id: "c1", name: "Main", models: ["openai/gpt-4o"] }];
    state.customModels = [];
    state.modelAliases = {};
    state.providerNodes = [];
    state.keys = {
      "sk-restricted": {
        id: "k1",
        name: "restricted",
        isActive: true,
        access: { restricted: true, allow: ["openai/gpt-4o"] },
      },
    };
  });

  it("returns all active models by default (mode: all) when called without an API key", async () => {
    const res = await v1ModelsRoute.GET(new Request("http://localhost:20128/v1/models"));
    expect(res.status).toBe(200);
    const body = await res.json();
    const ids = body.data.map((m) => m.id);
    expect(ids).toContain("Main");
    expect(ids).toContain("openai/gpt-4o");
    expect(ids).toContain("openai/gpt-4.1");
    expect(ids).toContain("openai/o3-mini");
    expect(ids).toContain("cc/claude-sonnet-4-6");
    expect(ids).toContain("cc/claude-opus-4-6");
  });

  it("returns only allowlisted models in allowlist mode when called without an API key", async () => {
    state.settings.advertisedModels = {
      mode: "allowlist",
      models: ["Main", "openai/gpt-4o", "cc/claude-sonnet-4-6"],
    };

    const res = await v1ModelsRoute.GET(new Request("http://localhost:20128/v1/models"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.map((m) => m.id)).toEqual([
      "Main",
      "openai/gpt-4o",
      "cc/claude-sonnet-4-6",
    ]);
  });

  it("returns 404 on single-model lookup for models not advertised in allowlist mode", async () => {
    state.settings.advertisedModels = {
      mode: "allowlist",
      models: ["openai/gpt-4o"],
    };

    const allowedRes = await v1ModelLookupRoute.GET(
      new Request("http://localhost:20128/v1/models/openai/gpt-4o"),
      { params: Promise.resolve({ model: ["openai", "gpt-4o"] }) },
    );
    expect(allowedRes.status).toBe(200);

    const hiddenRes = await v1ModelLookupRoute.GET(
      new Request("http://localhost:20128/v1/models/openai/gpt-4.1"),
      { params: Promise.resolve({ model: ["openai", "gpt-4.1"] }) },
    );
    expect(hiddenRes.status).toBe(404);
  });

  it("still enforces restricted API key allowlists as an intersection", async () => {
    state.settings.advertisedModels = {
      mode: "allowlist",
      models: ["openai/gpt-4o", "cc/claude-sonnet-4-6"],
    };

    const res = await v1ModelsRoute.GET(
      new Request("http://localhost:20128/v1/models", {
        headers: { Authorization: "Bearer sk-restricted" },
      }),
    );
    const body = await res.json();
    expect(body.data.map((m) => m.id)).toEqual(["openai/gpt-4o"]);
  });

  it("GET /api/models/catalog returns the full unfiltered catalog plus staleIds", async () => {
    state.settings.advertisedModels = {
      mode: "allowlist",
      models: ["openai/gpt-4o", "deleted-provider/ghost-model"],
    };

    const res = await catalogRoute.GET(
      new Request("http://localhost:20128/api/models/catalog?skipDynamicFetch=1"),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    const ids = body.models.map((m) => m.id);
    // Full candidate catalog is visible so user can toggle hidden models back on
    expect(ids).toContain("openai/gpt-4o");
    expect(ids).toContain("openai/gpt-4.1");
    expect(ids).toContain("cc/claude-sonnet-4-6");
    expect(body.models.find((m) => m.id === "openai/gpt-4o").advertised).toBe(true);
    expect(body.models.find((m) => m.id === "openai/gpt-4.1").advertised).toBe(false);
    expect(body.staleIds).toEqual(["deleted-provider/ghost-model"]);
    expect(body.summary.llmAdvertised).toBe(1);
    expect(body.summary.llmTotal).toBeGreaterThanOrEqual(6);
  });

  it("PUT /api/models/catalog validates input and persists config", async () => {
    const badRes = await catalogRoute.PUT(
      new Request("http://localhost:20128/api/models/catalog", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "invalid", models: [] }),
      }),
    );
    expect(badRes.status).toBe(400);

    const goodRes = await catalogRoute.PUT(
      new Request("http://localhost:20128/api/models/catalog", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "allowlist",
          models: [" openai/gpt-4o ", "OPENAI/GPT-4O", "cc/claude-sonnet-4-6"],
        }),
      }),
    );
    expect(goodRes.status).toBe(200);
    const body = await goodRes.json();
    expect(body.config).toEqual({
      mode: "allowlist",
      models: ["openai/gpt-4o", "cc/claude-sonnet-4-6"],
      overrides: {},
    });
    expect(state.settings.advertisedModels).toEqual(body.config);
  });

  it("applies custom max context and max output overrides in /v1/models and combos, and preserves them on partial PUT", async () => {
    // Save overrides via PUT /api/models/catalog
    const saveRes = await catalogRoute.PUT(
      new Request("http://localhost:20128/api/models/catalog", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "all",
          models: [],
          overrides: {
            "openai/gpt-4o": { contextWindow: 1000000, maxOutput: 256000 },
          },
        }),
      }),
    );
    expect(saveRes.status).toBe(200);

    // /v1/models reflects override on both model and combo containing it
    const v1Res = await v1ModelsRoute.GET(new Request("http://localhost:20128/v1/models"));
    const v1Body = await v1Res.json();
    const gpt4o = v1Body.data.find((m) => m.id === "openai/gpt-4o");
    const mainCombo = v1Body.data.find((m) => m.id === "Main");
    expect(gpt4o).toMatchObject({
      context_length: 1000000,
      max_completion_tokens: 256000,
      capabilities: { contextWindow: 1000000, maxOutput: 256000 },
    });
    expect(mainCombo).toMatchObject({
      context_length: 1000000,
      max_completion_tokens: 256000,
    });

    // GET /api/models/catalog surfaces both effective limits and detected defaults
    const catRes = await catalogRoute.GET(
      new Request("http://localhost:20128/api/models/catalog?skipDynamicFetch=1"),
    );
    const catBody = await catRes.json();
    const catGpt4o = catBody.models.find((m) => m.id === "openai/gpt-4o");
    expect(catGpt4o.hasOverride).toBe(true);
    expect(catGpt4o.context_length).toBe(1000000);
    expect(catGpt4o.max_completion_tokens).toBe(256000);
    expect(catGpt4o.default_context_length).not.toBe(1000000);

    // Partial PUT without overrides preserves existing overrides
    const partialRes = await catalogRoute.PUT(
      new Request("http://localhost:20128/api/models/catalog", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "allowlist", models: ["openai/gpt-4o"] }),
      }),
    );
    expect(partialRes.status).toBe(200);
    const partialBody = await partialRes.json();
    expect(partialBody.config.overrides).toEqual({
      "openai/gpt-4o": { contextWindow: 1000000, maxOutput: 256000 },
    });
  });
});
