// Regression for #6085: daily-quota 429s locked only 300s (backoff ceiling)
// instead of until next 00:00 UTC, locked combo members slept 2000ms, and
// noauth connections never persisted a cooldown.
import { describe, expect, it, vi, beforeEach } from "vitest";

import { checkFallbackError } from "../../open-sse/services/accountFallback.js";
import { unavailableResponse } from "../../open-sse/utils/error.js";
import { handleComboChat } from "../../open-sse/services/combo.js";

const DAILY = "Daily per-user fair-use limit reached. Resets at 00:00 UTC.";
const silentLog = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

// Deadline = next 00:00 UTC, tolerant of the instant the test runs.
function expectUntilMidnightPlus60(cooldownMs, before) {
  const reset = new Date(before);
  reset.setUTCHours(24, 0, 0, 0);
  const expected = reset.getTime() - before + 60000;
  // Allow the few ms elapsed between test-start capture and assertion.
  expect(cooldownMs).toBeGreaterThan(expected - 2000);
  expect(cooldownMs).toBeLessThanOrEqual(expected);
  expect(cooldownMs).toBeGreaterThan(60000);
}

describe("#6085 daily-quota classification", () => {
  it.each([
    ["fair-use daily cap", DAILY],
    ["free usage limit", "Free usage limit reached"],
    ["FreeUsageLimitError", "FreeUsageLimitError: daily limit exceeded"],
    ["case-insensitive daily", "DAILY LIMIT REACHED, retry tomorrow"],
  ])("locks until next 00:00 UTC + 60s: %s", (_label, msg) => {
    const before = Date.now();
    const r = checkFallbackError(429, msg, 0);
    expect(r.shouldFallback).toBe(true);
    expectUntilMidnightPlus60(r.cooldownMs, before);
  });

  it("daily text overrides backoff escalations (never the 300s ceiling)", () => {
    const r = checkFallbackError(429, DAILY, 15);
    expect(r.cooldownMs).toBeGreaterThan(300000);
  });

  it("leaves non-daily rate limits on exponential backoff", () => {
    expect(checkFallbackError(429, "Rate limit exceeded, slow down", 0).cooldownMs).toBe(2000);
  });

  it("leaves request-scoped 4xx alone (no daily wording)", () => {
    expect(checkFallbackError(400, "Request validation failed")).toEqual({
      shouldFallback: false, cooldownMs: 0, requestScoped: true,
    });
  });
});

describe("#6085 combo skips the transient sleep for known-locked members", () => {
  it("does not sleep 2000ms when the 503 carries a Retry-After header", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    try {
      const locked503 = unavailableResponse(503, "all 1 accounts locked", new Date(Date.now() + 4 * 60000).toISOString(), "reset after 4m");
      const handleSingleModel = vi.fn(async (_b, m) => (
        m === "provider-a/model-a"
          ? locked503
          : new Response(JSON.stringify({ choices: [{ message: { content: "served by b" } }] }), {
              status: 200, headers: { "content-type": "application/json" },
            })
      ));
      const promise = handleComboChat({
        body: { messages: [{ role: "user", content: "hi" }] },
        models: ["provider-a/model-a", "provider-b/model-b"],
        handleSingleModel, log: silentLog, comboStrategy: "fallback",
      });
      // With fake timers the 2000ms sleep would never fire without advancing;
      // a header-aware skip resolves on microtasks alone.
      await vi.runAllTimersAsync();
      const result = await promise;
      expect(result.status).toBe(200);
      expect(handleSingleModel).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces earliest Retry-After when every member is locked (no body field)", async () => {
    const locked = (hrs) => unavailableResponse(503, "locked", new Date(Date.now() + hrs * 3600000).toISOString(), "reset after Xh");
    const handleSingleModel = vi.fn(async () => locked(5));
    const result = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }] },
      models: ["provider-a/model-a", "provider-b/model-b"],
      handleSingleModel, log: silentLog, comboStrategy: "fallback",
    });
    expect(result.status).toBe(503);
    expect(result.headers.get("retry-after")).toBeTruthy();
    expect(Number(result.headers.get("retry-after"))).toBeLessThanOrEqual(5 * 3600);
  });
});

// --- Lock writer + picker (auth.js) -------------------------------------
const dbMocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
}));

vi.mock("@/lib/localDb", () => dbMocks);
vi.mock("@/lib/network/connectionProxy", () => ({
  pickProxyPoolId: vi.fn(() => null),
  resolveConnectionProxyConfig: vi.fn(async () => ({
    connectionProxyEnabled: false, connectionProxyUrl: "", connectionNoProxy: "",
    proxyPoolId: null, vercelRelayUrl: "", strictProxy: false,
  })),
}));
// Alias-aware resolver mock: "oc" -> "opencode" (canonicalization trap in issue).
const providersMock = vi.hoisted(() => {
  const resolveProviderId = (p) => (p === "oc" ? "opencode" : p);
  return {
    resolveProviderId,
    FREE_PROVIDERS: { opencode: { noAuth: true, id: "opencode" } },
  };
});
vi.mock("@/shared/constants/providers.js", () => providersMock);
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));
vi.mock("@/sse/services/antigravityQuota.js", () => ({
  getAntigravityQuotaCache: vi.fn(() => null),
  getAntigravityModelQuota: vi.fn(() => null),
}));
vi.mock("@/sse/services/codexQuotaRecovery.js", () => ({ recoverCodexRateLimitLocks: vi.fn(async () => false) }));
vi.mock("@/sse/services/claudeQuotaRecovery.js", () => ({
  recoverClaudeRateLimitLocks: vi.fn(async () => false),
  isClaudeUsageAvailable: vi.fn(() => false),
}));

const { markAccountUnavailable, getProviderCredentials } = await import("../../src/sse/services/auth.js");

describe("#6085 lock writer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbMocks.getProviderConnections.mockResolvedValue([{ id: "conn-a", provider: "prov-x", backoffLevel: 15 }]);
    dbMocks.getSettings.mockResolvedValue({ providerStrategies: {}, fallbackStrategy: "fill-first" });
    dbMocks.getProxyPools.mockResolvedValue([]);
  });

  it("daily-quota 429 locks until 00:00 UTC + 60s, not the 300s ceiling", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T10:00:00.000Z"));
    try {
      const r = await markAccountUnavailable("conn-a", 429, DAILY, "prov-x", "model-a");
      expect(r.shouldFallback).toBe(true);
      expect(r.cooldownMs).toBeGreaterThan(300000);
      expect(dbMocks.updateProviderConnection).toHaveBeenCalledWith("conn-a", expect.objectContaining({
        "modelLock_model-a": "2026-12-16T00:01:00.000Z",
      }));
    } finally { vi.useRealTimers(); }
  });

  it("daily text wins over a capped provider reset (resetsAtMs 30-min cap)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T10:00:00.000Z"));
    try {
      const r = await markAccountUnavailable("conn-a", 429, DAILY, "prov-x", "model-a", Date.now() + 30 * 60000);
      expect(r.cooldownMs).toBe(new Date("2026-12-16T00:01:00.000Z").getTime() - Date.now());
    } finally { vi.useRealTimers(); }
  });

  it("honours a parsed Retry-After (resetsAtMs) beyond the 30-min cap for non-special providers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T10:00:00.000Z"));
    try {
      const reset = Date.now() + 2 * 3600000;
      const r = await markAccountUnavailable("conn-a", 429, "Rate limit exceeded", "prov-x", "model-a", reset);
      expect(r.cooldownMs).toBe(2 * 3600000);
    } finally { vi.useRealTimers(); }
  });

  it("noauth daily-quota error records an in-memory cooldown the picker honours", async () => {
    const r = await markAccountUnavailable("noauth", 429, DAILY, "opencode", "model-a");
    expect(r.shouldFallback).toBe(true);
    expect(r.cooldownMs).toBeGreaterThan(300000);
    expect(dbMocks.updateProviderConnection).not.toHaveBeenCalled();

    const picked = await getProviderCredentials("opencode", null, "model-a");
    expect(picked.allRateLimited).toBe(true);
    expect(new Date(picked.retryAfter).getTime()).toBeGreaterThan(Date.now());

    const otherModel = await getProviderCredentials("opencode", null, "model-b");
    expect(otherModel.id).toBe("noauth");
  });

  it("noauth cooldown matches across provider aliases (oc <-> opencode)", async () => {
    await markAccountUnavailable("noauth", 429, DAILY, "oc", "model-z");
    const picked = await getProviderCredentials("opencode", null, "model-z");
    expect(picked.allRateLimited).toBe(true);
  });

  it("noauth non-daily lockable error still records a cooldown", async () => {
    const r = await markAccountUnavailable("noauth", 429, "Rate limit exceeded", "opencode", "model-r");
    expect(r.shouldFallback).toBe(true);
    expect(r.cooldownMs).toBeGreaterThan(0);
    const picked = await getProviderCredentials("opencode", null, "model-r");
    expect(picked.allRateLimited).toBe(true);
  });
});
