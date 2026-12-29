import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-perf-6201-"));
process.env.DATA_DIR = dataDir;
const catalogFile = path.join(dataDir, "model-catalog.json");
fs.writeFileSync(
  catalogFile,
  JSON.stringify({
    v: 3,
    models: { "glm:glm-4.6v": { vision: true } },
    providers: { glm: { "glm-4.6v": { contextWindow: 200000, maxOutput: 65536 } } },
    prices: { "glm:glm-4.6v": { input: 1, output: 2 } },
  }),
);

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getCombos: vi.fn(async () => []),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
  getSettings: vi.fn(async () => ({ disabledProviders: [] })),
}));

const disabledDb = vi.hoisted(() => ({
  getDisabledModels: vi.fn(async () => ({})),
}));

vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => disabledDb);

const {
  getCatalogModalities,
  getCatalogLimits,
  getCatalogPricing,
  invalidateCatalog,
} = await import("../../open-sse/providers/catalogOverride.js");
const { matchPattern } = await import("../../open-sse/providers/pricing.js");
const { getCapabilitiesForModel } = await import("../../open-sse/providers/capabilities.js");
const { getThinkingLevels } = await import("../../open-sse/providers/thinkingLevels.js");
const { buildModelsList, resetOpencodeModelsCache } = await import(
  "../../src/app/api/v1/models/route.js"
);
const { buildModelGroups } = await import("../../src/shared/utils/selectableModels.js");

afterAll(() => {
  try {
    global._dbAdapter?.instance?.close?.();
  } catch {}
  delete global._dbAdapter;
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {}
});

describe("issue #6201: /v1/models hot-path and opencode caching", () => {
  beforeEach(() => {
    invalidateCatalog();
    resetOpencodeModelsCache();
    db.getProviderConnections.mockResolvedValue([
      {
        id: 1,
        provider: "claude",
        isActive: true,
        providerSpecificData: { enabledModels: ["claude-haiku-5-5"] },
      },
    ]);
    disabledDb.getDisabledModels.mockResolvedValue({});
    db.getSettings.mockResolvedValue({ disabledProviders: [] });
  });

  it("throttles fs.statSync in catalogOverride within the TTL window and re-stats after invalidateCatalog", () => {
    const statSpy = vi.spyOn(fs, "statSync");
    try {
      expect(getCatalogModalities("glm", "glm-4.6v")).toEqual({ vision: true });
      expect(getCatalogLimits("glm", "glm-4.6v")).toEqual({ contextWindow: 200000, maxOutput: 65536 });
      expect(getCatalogPricing("glm", "glm-4.6v")).toEqual({ input: 1, output: 2 });
      for (let i = 0; i < 20; i++) {
        getCatalogModalities("glm", "glm-4.6v");
        getCatalogLimits("glm", "glm-4.6v");
      }
      expect(statSpy).toHaveBeenCalledTimes(1);

      invalidateCatalog();
      expect(getCatalogModalities("glm", "glm-4.6v")).toEqual({ vision: true });
      expect(statSpy).toHaveBeenCalledTimes(2);
    } finally {
      statSpy.mockRestore();
    }
  });

  it("memoizes compiled regexes in matchPattern while preserving matching semantics", () => {
    expect(matchPattern("MiniMax-*", "minimax-m2.5")).toBe(true);
    expect(matchPattern("MiniMax-*", "MiniMax-M3.1-pro")).toBe(true);
    expect(matchPattern("gpt-4.1*", "gpt-4x1")).toBe(false);
    expect(matchPattern("gpt-4.1*", "gpt-4.1-mini")).toBe(true);
    expect(matchPattern("claude-*-5-5", "CLAUDE-HAIKU-5-5")).toBe(true);
  });

  it("reuses precomputed capabilities in getThinkingLevels without changing results", () => {
    const caps = getCapabilitiesForModel("claude", "claude-haiku-5-5");
    expect(getThinkingLevels("claude", "claude-haiku-5-5", caps)).toEqual(
      getThinkingLevels("claude", "claude-haiku-5-5"),
    );
  });

  it("caches opencode live models across requests and passes an abort timeout", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        models: [
          { id: "big-pickle", name: "Big Pickle", limit: { context: 128000, output: 8192 } },
          { id: "test-model-free", name: "Test Free" },
        ],
      }),
    }));
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    try {
      const first = await buildModelsList(["llm"]);
      const second = await buildModelsList(["llm"]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
      expect(first.some((m) => m.id.endsWith("/big-pickle"))).toBe(true);
      expect(second.some((m) => m.id.endsWith("/big-pickle"))).toBe(true);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it("skips opencode live fetch and models when disabled with wildcard '*'", async () => {
    disabledDb.getDisabledModels.mockResolvedValue({ opencode: ["*"] });
    const fetchMock = vi.fn(async () => {
      throw new Error("should not fetch disabled opencode provider");
    });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    try {
      const models = await buildModelsList(["llm"]);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(models.some((m) => m.owned_by === "opencode" || m.owned_by === "oc")).toBe(false);
      expect(models.some((m) => m.id.endsWith("/claude-haiku-5-5"))).toBe(true);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it("skips opencode live fetch, /v1/models entries, and selectableModels groups when settings.disabledProviders includes 'opencode'", async () => {
    db.getSettings.mockResolvedValue({ disabledProviders: ["opencode"] });
    const fetchMock = vi.fn(async () => {
      throw new Error("should not fetch disabled opencode provider");
    });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    try {
      const models = await buildModelsList(["llm"]);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(models.some((m) => m.owned_by === "opencode" || m.owned_by === "oc")).toBe(false);
      expect(models.some((m) => m.id.endsWith("/claude-haiku-5-5"))).toBe(true);

      const groups = buildModelGroups({
        connections: [{ id: 1, provider: "claude", isActive: true }],
        disabledProviders: ["opencode"],
      });
      expect(groups.opencode).toBeUndefined();
      expect(groups.claude).toBeDefined();
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it("applies failure backoff when opencode live fetch fails so subsequent calls do not hang", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("network timeout");
    });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    try {
      await buildModelsList(["llm"]);
      await buildModelsList(["llm"]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
