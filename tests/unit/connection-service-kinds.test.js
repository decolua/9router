import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(async () => ({})),
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
  pickProxyPoolId: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (provider) => provider,
}));
vi.mock("@/sse/services/antigravityQuota.js", () => ({
  getAntigravityQuotaCache: () => new Map(),
  getAntigravityModelQuota: () => null,
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const { getProviderCredentials } = await import("../../src/sse/services/auth.js");
const { connectionServesKind, normalizeServiceKinds, servedKindsByProvider, toggleServiceKind } = await import(
  "../../src/lib/connectionServiceKinds.js"
);

const searchOnly = {
  id: "search-key",
  provider: "perplexity-agent",
  isActive: true,
  priority: 1,
  authType: "apikey",
  apiKey: "pplx-search",
  providerSpecificData: { serviceKinds: ["webSearch"] },
};
const unscoped = { ...searchOnly, id: "full-key", priority: 2, apiKey: "pplx-full", providerSpecificData: {} };

describe("per-connection service kinds", () => {
  beforeEach(() => {
    mocks.getProviderConnections.mockReset();
  });

  it("skips a search-only key for chat but uses it for search", async () => {
    mocks.getProviderConnections.mockResolvedValue([searchOnly, unscoped]);

    const chat = await getProviderCredentials("perplexity-agent", null, "perplexity/sonar", { serviceKind: "llm" });
    const search = await getProviderCredentials("perplexity-agent", null, "search", { serviceKind: "webSearch" });

    expect(chat.connectionId ?? chat.id).toBe("full-key");
    expect(search.connectionId ?? search.id).toBe("search-key");
  });

  it("returns no credentials for chat when the only key is search-only", async () => {
    mocks.getProviderConnections.mockResolvedValue([searchOnly]);

    expect(await getProviderCredentials("perplexity-agent", null, "perplexity/sonar", { serviceKind: "llm" })).toBeNull();
  });

  it("treats a missing or empty scope as every kind", () => {
    expect(connectionServesKind(unscoped, "llm")).toBe(true);
    expect(connectionServesKind(searchOnly, "llm")).toBe(false);
    expect(connectionServesKind(searchOnly, "webSearch")).toBe(true);
  });

  it("unions scopes per provider and reports null when any key is unscoped", () => {
    expect(servedKindsByProvider([searchOnly]).get("perplexity-agent")).toEqual(new Set(["webSearch"]));
    expect(servedKindsByProvider([searchOnly, unscoped]).get("perplexity-agent")).toBeNull();
  });

  it("validates and normalizes a requested scope against the provider's kinds", () => {
    const kinds = ["llm", "webSearch"];
    expect(normalizeServiceKinds(["webSearch"], kinds)).toEqual({ kinds: ["webSearch"] });
    expect(normalizeServiceKinds(["webSearch", "llm"], kinds)).toEqual({ kinds: [] });
    expect(normalizeServiceKinds(["tts"], kinds).error).toMatch(/Unknown service kinds/);
    expect(normalizeServiceKinds("llm", kinds).error).toMatch(/must be an array/);
  });

  it("never unticks the last kind and collapses a full selection to unscoped", () => {
    const kinds = ["llm", "webSearch"];
    expect(toggleServiceKind([], "llm", kinds)).toEqual(["webSearch"]);
    expect(toggleServiceKind(["webSearch"], "webSearch", kinds)).toEqual(["webSearch"]);
    expect(toggleServiceKind(["webSearch"], "llm", kinds)).toEqual([]);
  });
});
