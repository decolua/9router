// A usage read that shows quota available again must unlock a 429-limited account,
// and Claude/Codex locks are probed in the background while another account serves.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  recoverClaudeRateLimitLocks: vi.fn(),
  recoverCodexRateLimitLocks: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getProviderConnectionById: mocks.getProviderConnectionById,
  updateProviderConnection: mocks.updateProviderConnection,
  getSettings: mocks.getSettings,
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: async () => ({}),
  pickProxyPoolId: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({ FREE_PROVIDERS: {}, resolveProviderId: (p) => p }));
vi.mock("@/sse/services/antigravityQuota.js", () => ({
  getAntigravityQuotaCache: () => new Map(),
  getAntigravityModelQuota: () => null,
}));
vi.mock("@/sse/services/codexQuotaRecovery.js", () => ({
  recoverCodexRateLimitLocks: mocks.recoverCodexRateLimitLocks,
}));
vi.mock("@/sse/services/claudeQuotaRecovery.js", async (importOriginal) => ({
  ...(await importOriginal()),
  recoverClaudeRateLimitLocks: mocks.recoverClaudeRateLimitLocks,
}));
vi.mock("@/app/api/usage/[connectionId]/route.js", () => ({ refreshAndUpdateCredentials: vi.fn() }));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const { releaseRateLimitFromUsage, getProviderCredentials } = await import("@/sse/services/auth.js");

const MIN = 60_000;
const at = (ms) => new Date(Date.now() + ms).toISOString();
const READ_STARTED = Date.now();
const CLEARED_STATUS = { testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null, backoffLevel: 0 };

const limited = (extra = {}) => ({
  id: "acc-1",
  provider: "glm",
  testStatus: "unavailable",
  errorCode: 429,
  lastError: "rate limited",
  lastErrorAt: at(-10 * MIN),
  backoffLevel: 3,
  "modelLock_glm-5": at(2 * 24 * 60 * MIN),
  ...extra,
});
const percentQuota = (remainingPercentage) => ({ quotas: { weekly: { remainingPercentage, resetAt: at(MIN), unlimited: false } } });
const claudeUsage = (fable) => ({
  plan: "Claude Code",
  quotas: {
    "session (5h)": { used: 10, remainingPercentage: 90 },
    "weekly (7d)": { used: 20, remainingPercentage: 80 },
    "weekly fable (7d)": { used: fable, remainingPercentage: 100 - fable },
  },
});

beforeEach(() => vi.clearAllMocks());

describe("releaseRateLimitFromUsage", () => {
  it("unlocks a 429 account when usage shows quota left", async () => {
    mocks.getProviderConnectionById.mockResolvedValue(limited());
    expect(await releaseRateLimitFromUsage("acc-1", percentQuota(40), READ_STARTED)).toBe(true);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("acc-1", { "modelLock_glm-5": null, ...CLEARED_STATUS });
  });

  it("reads used/total windows too", async () => {
    mocks.getProviderConnectionById.mockResolvedValue(limited());
    const usage = { quotas: { monthly: { used: 50, total: 100 }, extra: { used: 0, total: 0, unlimited: true } } };
    expect(await releaseRateLimitFromUsage("acc-1", usage, READ_STARTED)).toBe(true);
  });

  it.each([
    ["a window is exhausted", limited(), percentQuota(0)],
    ["usage is a soft failure", limited(), { message: "Usage API unavailable" }],
    ["usage has no measured window", limited(), { quotas: { x: { unlimited: true } } }],
    ["the error is not a 429", limited({ errorCode: 401 }), percentQuota(40)],
    ["a new 429 landed during the read", limited({ lastErrorAt: at(MIN) }), percentQuota(40)],
  ])("keeps the lock when %s", async (_, conn, usage) => {
    mocks.getProviderConnectionById.mockResolvedValue(conn);
    expect(await releaseRateLimitFromUsage("acc-1", usage, READ_STARTED)).toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("clears a stale 429 status whose lock already expired", async () => {
    mocks.getProviderConnectionById.mockResolvedValue(limited({ "modelLock_glm-5": at(-MIN) }));
    expect(await releaseRateLimitFromUsage("acc-1", percentQuota(40), READ_STARTED)).toBe(true);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("acc-1", { "modelLock_glm-5": null, ...CLEARED_STATUS });
  });

  it("keeps the warning if the connection changes before the guarded write", async () => {
    const codex = limited({ provider: "codex", autoRecoverQuota: true });
    const usage = { limitReached: false, quotas: { session: { remaining: 90 } } };
    mocks.getProviderConnectionById.mockResolvedValue(codex);
    mocks.updateProviderConnection.mockImplementationOnce(async (_id, _patch, guard) => {
      expect(guard({ ...codex, autoRecoverQuota: false })).toBe(false);
      expect(guard({ ...codex, lastErrorAt: at(MIN) })).toBe(false);
      return null;
    });
    expect(await releaseRateLimitFromUsage("acc-1", usage, READ_STARTED, (current) =>
      current.autoRecoverQuota === true
    )).toBe(false);
  });

  it("uses limitReached for Codex", async () => {
    const codex = limited({ provider: "codex", "modelLock_gpt-5.5": at(MIN), "modelLock_glm-5": undefined });
    mocks.getProviderConnectionById.mockResolvedValue(codex);
    // review window exhausted, normal limit free
    const usage = { limitReached: false, quotas: { review_weekly: { used: 100, total: 100 } } };
    expect(await releaseRateLimitFromUsage("acc-1", usage, READ_STARTED)).toBe(true);
    mocks.updateProviderConnection.mockClear();
    expect(await releaseRateLimitFromUsage("acc-1", { ...usage, limitReached: true }, READ_STARTED)).toBe(false);
  });

  it("releases only the Claude model locks whose windows have capacity", async () => {
    const claude = limited({
      provider: "claude",
      "modelLock_glm-5": undefined,
      "modelLock_claude-sonnet-5-5": at(MIN),
      "modelLock_claude-fable-5-2": at(MIN),
    });
    mocks.getProviderConnectionById.mockResolvedValue(claude);
    expect(await releaseRateLimitFromUsage("acc-1", claudeUsage(100), READ_STARTED)).toBe(true);
    // Fable weekly still exhausted: its lock and the error status stay
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("acc-1", { "modelLock_claude-sonnet-5-5": null });
  });
});

describe("background Claude/Codex lock probe", () => {
  it("probes locked accounts while another account serves the request", async () => {
    mocks.getProviderConnections.mockResolvedValue([{ id: "ok", priority: 1, isActive: true }]);
    mocks.getSettings.mockResolvedValue({});
    mocks.recoverClaudeRateLimitLocks.mockResolvedValue(false);
    expect((await getProviderCredentials("claude", null, "claude-sonnet-5-5")).connectionId).toBe("ok");
    expect(mocks.recoverClaudeRateLimitLocks).toHaveBeenCalledWith("claude", "claude-sonnet-5-5");
  });

  it("does not probe providers without a recovery hook", async () => {
    mocks.getProviderConnections.mockResolvedValue([{ id: "ok", priority: 1, isActive: true }]);
    mocks.getSettings.mockResolvedValue({});
    await getProviderCredentials("glm");
    expect(mocks.recoverClaudeRateLimitLocks).not.toHaveBeenCalled();
    expect(mocks.recoverCodexRateLimitLocks).not.toHaveBeenCalled();
  });
});
