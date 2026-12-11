import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  refreshAndUpdateCredentials: vi.fn(),
  getClaudeUsage: vi.fn(),
  consumeClaudeResetGrant: vi.fn(),
}));

vi.mock("open-sse/index.js", () => ({}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getProviderConnectionById: mocks.getProviderConnectionById,
  updateProviderConnection: mocks.updateProviderConnection,
  getSettings: mocks.getSettings,
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
  pickProxyPoolId: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (provider) => (provider === "cc" ? "claude" : provider),
}));
vi.mock("@/sse/services/antigravityQuota.js", () => ({
  getAntigravityQuotaCache: () => new Map(),
  getAntigravityModelQuota: () => null,
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));
vi.mock("@/app/api/usage/[connectionId]/route.js", () => ({
  refreshAndUpdateCredentials: mocks.refreshAndUpdateCredentials,
}));
vi.mock("open-sse/services/usage/claude.js", () => ({
  getClaudeUsage: mocks.getClaudeUsage,
}));
vi.mock("open-sse/services/usage.js", () => ({
  getCodexUsage: vi.fn(),
  getCodexRateLimitResetCredits: vi.fn(),
  consumeCodexRateLimitResetCredit: vi.fn(),
  consumeClaudeResetGrant: mocks.consumeClaudeResetGrant,
  getUsageForProvider: vi.fn(),
}));

const MODEL = "claude-opus-5-5";
const LOCK_UNTIL = "2099-01-01T00:00:00.000Z";

function lockedConnection(overrides = {}) {
  return {
    id: "claude-1",
    provider: "claude",
    authType: "oauth",
    accessToken: "token",
    isActive: true,
    testStatus: "unavailable",
    errorCode: 429,
    lastError: "[429]: This request would exceed your account's rate limit.",
    lastErrorAt: "2026-12-06T23:00:00.000Z",
    providerSpecificData: {},
    [`modelLock_${MODEL}`]: LOCK_UNTIL,
    ...overrides,
  };
}

function clearedConnection(connection) {
  return {
    ...connection,
    testStatus: "active",
    errorCode: null,
    lastError: null,
    [`modelLock_${MODEL}`]: null,
  };
}

function healthyUsage(overrides = {}) {
  return {
    plan: "Claude Code",
    quotas: {
      "session (5h)": { used: 10, total: 100, remaining: 90, remainingPercentage: 90 },
      "weekly (7d)": { used: 15, total: 100, remaining: 85, remainingPercentage: 85 },
      ...overrides,
    },
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.resolveConnectionProxyConfig.mockResolvedValue({});
  mocks.getSettings.mockResolvedValue({ providerStrategies: {} });
  mocks.refreshAndUpdateCredentials.mockImplementation(async (connection) => ({ connection, refreshed: false }));
});

describe("isClaudeUsageAvailable", () => {
  it("returns true when all applicable windows are below 100%", async () => {
    const { isClaudeUsageAvailable } = await import("@/sse/services/claudeQuotaRecovery.js");
    expect(isClaudeUsageAvailable(healthyUsage(), MODEL)).toBe(true);
  });

  it("returns false when session or weekly window is exhausted", async () => {
    const { isClaudeUsageAvailable } = await import("@/sse/services/claudeQuotaRecovery.js");
    expect(isClaudeUsageAvailable(healthyUsage({ "session (5h)": { used: 100, remainingPercentage: 0 } }), MODEL)).toBe(false);
    expect(isClaudeUsageAvailable(healthyUsage({ "weekly (7d)": { used: 100, remainingPercentage: 0 } }), MODEL)).toBe(false);
  });

  it("respects model-scoped weekly windows", async () => {
    const { isClaudeUsageAvailable } = await import("@/sse/services/claudeQuotaRecovery.js");
    const opusExhausted = healthyUsage({ "weekly opus (7d)": { used: 100, remainingPercentage: 0 } });
    expect(isClaudeUsageAvailable(opusExhausted, "claude-opus-5-5")).toBe(false);
    expect(isClaudeUsageAvailable(opusExhausted, "claude-sonnet-5-5")).toBe(true);
    expect(isClaudeUsageAvailable(opusExhausted, null)).toBe(false);
  });

  it("returns false for soft-failure or non-OAuth payloads", async () => {
    const { isClaudeUsageAvailable } = await import("@/sse/services/claudeQuotaRecovery.js");
    expect(isClaudeUsageAvailable({ message: "Claude connected. Unable to fetch usage" }, MODEL)).toBe(false);
    expect(isClaudeUsageAvailable({ plan: "Unknown", quotas: {} }, MODEL)).toBe(false);
  });
});

describe("Claude usage lock recovery", () => {
  it("clears a stale lock when live OAuth usage reports capacity available", async () => {
    const locked = lockedConnection();
    mocks.getProviderConnections.mockResolvedValue([locked]);
    mocks.getClaudeUsage.mockResolvedValue(healthyUsage());

    const { recoverClaudeRateLimitLocks } = await import("@/sse/services/claudeQuotaRecovery.js");

    await expect(recoverClaudeRateLimitLocks("claude", MODEL)).resolves.toBe(true);
    expect(mocks.getClaudeUsage).toHaveBeenCalledWith(
      "token",
      expect.objectContaining({ strictProxy: false }),
      { force: true }
    );
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("claude-1", expect.objectContaining({
      testStatus: "active",
      [`modelLock_${MODEL}`]: null,
    }));
  });

  it("keeps the lock while upstream still reports 100% utilization", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getClaudeUsage.mockResolvedValue(healthyUsage({ "session (5h)": { used: 100, remainingPercentage: 0 } }));

    const { recoverClaudeRateLimitLocks } = await import("@/sse/services/claudeQuotaRecovery.js");

    await expect(recoverClaudeRateLimitLocks("claude", MODEL)).resolves.toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("does not probe the same connection more than once per probe interval", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getClaudeUsage.mockResolvedValue(healthyUsage({ "session (5h)": { used: 100, remainingPercentage: 0 } }));

    const { recoverClaudeRateLimitLocks } = await import("@/sse/services/claudeQuotaRecovery.js");

    await recoverClaudeRateLimitLocks("claude", MODEL);
    await recoverClaudeRateLimitLocks("claude", MODEL);

    expect(mocks.getClaudeUsage).toHaveBeenCalledTimes(1);
  });

  it("skips non-OAuth Claude connections", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection({ authType: "apikey", accessToken: null, apiKey: "sk-ant" })]);

    const { recoverClaudeRateLimitLocks } = await import("@/sse/services/claudeQuotaRecovery.js");

    await expect(recoverClaudeRateLimitLocks("claude", MODEL)).resolves.toBe(false);
    expect(mocks.getClaudeUsage).not.toHaveBeenCalled();
  });

  it("fails open when the probe throws", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getClaudeUsage.mockRejectedValue(new Error("network down"));

    const { recoverClaudeRateLimitLocks } = await import("@/sse/services/claudeQuotaRecovery.js");

    await expect(recoverClaudeRateLimitLocks("claude", MODEL)).resolves.toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("retries account selection after clearing the stale lock", async () => {
    const locked = lockedConnection();
    mocks.getProviderConnections
      .mockResolvedValueOnce([locked])
      .mockResolvedValueOnce([locked])
      .mockResolvedValue([clearedConnection(locked)]);
    mocks.getClaudeUsage.mockResolvedValue(healthyUsage());

    const { getProviderCredentials } = await import("@/sse/services/auth.js");
    const credentials = await getProviderCredentials("cc", null, MODEL);

    expect(credentials).toMatchObject({ connectionId: "claude-1", availableAccountCount: 1 });
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("claude-1", expect.objectContaining({
      testStatus: "active",
    }));
  });
});

describe("Claude reset grant route", () => {
  it("clears local model locks after a successful reset grant consume", async () => {
    const locked = lockedConnection();
    mocks.getProviderConnectionById.mockResolvedValue(locked);
    mocks.consumeClaudeResetGrant.mockResolvedValue({ ok: true, status: 200, result: "reset", resetsLeft: 0 });

    const { POST } = await import("@/app/api/usage/[connectionId]/claude-reset/route.js");
    const req = new Request("http://localhost/api/usage/claude-1/claude-reset", {
      method: "POST",
      body: JSON.stringify({ grantId: "g1" }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await POST(req, { params: Promise.resolve({ connectionId: "claude-1" }) });
    expect(res.status).toBe(200);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("claude-1", expect.objectContaining({
      testStatus: "active",
      [`modelLock_${MODEL}`]: null,
    }));
  });

  it("does not clear locks when reset grant consume fails", async () => {
    mocks.getProviderConnectionById.mockResolvedValue(lockedConnection());
    mocks.consumeClaudeResetGrant.mockResolvedValue({ ok: false, status: 409, result: "denied", reason: "not_eligible" });

    const { POST } = await import("@/app/api/usage/[connectionId]/claude-reset/route.js");
    const req = new Request("http://localhost/api/usage/claude-1/claude-reset", {
      method: "POST",
      body: JSON.stringify({ grantId: "g1" }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await POST(req, { params: Promise.resolve({ connectionId: "claude-1" }) });
    expect(res.status).toBe(409);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });
});
