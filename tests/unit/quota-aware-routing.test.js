import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getProviderConnectionById: mocks.getProviderConnectionById,
  getSettings: mocks.getSettings,
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
  updateProviderConnection: mocks.updateProviderConnection,
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
  pickProxyPoolId: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (provider) => provider,
}));
vi.mock("open-sse/services/usage/google.js", () => ({
  getAntigravityUsage: vi.fn(),
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const quotaGate = await import("../../open-sse/services/quotaGate.js");
const { getProviderCredentials, releaseRateLimitFromUsage } = await import("@/sse/services/auth.js");

const NOW = new Date("2026-08-26T00:00:00.000Z");
const FUTURE_RESET = "2026-09-01T00:00:00.000Z";
const LATER_RESET = "2026-09-02T00:00:00.000Z";

const conn = (id, extra = {}) => ({
  id,
  provider: "glm",
  name: id,
  email: `${id}@example.com`,
  isActive: true,
  authType: "apikey",
  ...extra,
});

const exhaustedReset = (resetAt = FUTURE_RESET) => ({
  quotas: { "Session (5h)": { used: 100, total: 100, remaining: 0, remainingPercentage: 0, resetAt } },
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  quotaGate.resetQuotaSnapshots();
  mocks.resolveConnectionProxyConfig.mockResolvedValue({});
  mocks.getSettings.mockResolvedValue({});
});

describe("quota-aware connection gating", () => {
  it("skips a connection whose measured quota window is exhausted", async () => {
    mocks.getProviderConnections.mockResolvedValue([conn("glm-a"), conn("glm-b")]);
    quotaGate.recordUsageSnapshot("glm-a", exhaustedReset());

    await expect(getProviderCredentials("glm", null, "glm-5.2")).resolves.toMatchObject({
      connectionId: "glm-b",
      connectionName: "glm-b",
    });
  });

  it("reports the earliest reset time when every connection is quota-exhausted", async () => {
    mocks.getProviderConnections.mockResolvedValue([conn("glm-a"), conn("glm-b")]);
    quotaGate.recordUsageSnapshot("glm-a", exhaustedReset(FUTURE_RESET));
    quotaGate.recordUsageSnapshot("glm-b", exhaustedReset(LATER_RESET));

    await expect(getProviderCredentials("glm", null, "glm-5.2")).resolves.toMatchObject({
      allRateLimited: true,
      retryAfter: FUTURE_RESET,
    });
  });

  it("lets the connection back into rotation once resetAt has passed", async () => {
    mocks.getProviderConnections.mockResolvedValue([conn("glm-a"), conn("glm-b")]);
    quotaGate.recordUsageSnapshot("glm-a", exhaustedReset(FUTURE_RESET));

    vi.setSystemTime(new Date("2026-09-01T00:00:01.000Z"));

    await expect(getProviderCredentials("glm", null, "glm-5.2")).resolves.toMatchObject({
      connectionId: "glm-a",
    });
  });

  it("ignores stale snapshots past the TTL", async () => {
    mocks.getProviderConnections.mockResolvedValue([conn("glm-a")]);
    quotaGate.recordUsageSnapshot("glm-a", exhaustedReset(LATER_RESET));

    vi.setSystemTime(new Date(NOW.getTime() + quotaGate.QUOTA_SNAPSHOT_TTL_MS + 1));

    await expect(getProviderCredentials("glm", null, "glm-5.2")).resolves.toMatchObject({
      connectionId: "glm-a",
    });
  });

  it("never gates on message-only, unlimited, or non-numeric measurements", async () => {
    mocks.getProviderConnections.mockResolvedValue([conn("glm-a")]);

    expect(quotaGate.recordUsageSnapshot("glm-a", { message: "GLM quota API error", quotas: exhaustedReset().quotas })).toBe(false);
    expect(quotaGate.getUsageSnapshot("glm-a")).toBeNull();

    quotaGate.recordUsageSnapshot("glm-a", {
      quotas: {
        "Session (5h)": { remainingPercentage: null, resetAt: FUTURE_RESET },
        "Weekly (7d)": { remainingPercentage: 0, unlimited: true, resetAt: FUTURE_RESET },
      },
    });

    await expect(getProviderCredentials("glm", null, "glm-5.2")).resolves.toMatchObject({
      connectionId: "glm-a",
    });
  });

  it("only blocks the matching model for a model-scoped window", async () => {
    mocks.getProviderConnections.mockResolvedValue([conn("glm-a"), conn("glm-b")]);
    quotaGate.recordUsageSnapshot("glm-a", {
      quotas: { "weekly sonnet (7d)": { remainingPercentage: 0, resetAt: FUTURE_RESET } },
    });

    await expect(getProviderCredentials("glm", null, "sonnet-5")).resolves.toMatchObject({
      connectionId: "glm-b",
    });
    await expect(getProviderCredentials("glm", null, "opus-5")).resolves.toMatchObject({
      connectionId: "glm-a",
    });
  });

  it("clears the snapshot when releaseRateLimitFromUsage proves capacity again", async () => {
    const readStartedAt = NOW.getTime();
    mocks.getProviderConnectionById.mockResolvedValue(conn("glm-a", {
      errorCode: 429,
      lastErrorAt: new Date(NOW.getTime() - 1000).toISOString(),
      modelLock___all: FUTURE_RESET,
    }));
    mocks.updateProviderConnection.mockResolvedValue(true);
    quotaGate.recordUsageSnapshot("glm-a", exhaustedReset());

    const released = await releaseRateLimitFromUsage("glm-a", {
      quotas: { "Session (5h)": { remainingPercentage: 100, resetAt: null } },
    }, readStartedAt);

    expect(released).toBe(true);
    expect(mocks.updateProviderConnection).toHaveBeenCalledTimes(1);
    expect(quotaGate.getUsageSnapshot("glm-a")).toBeNull();
  });
});
