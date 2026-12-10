// An account left "unavailable" by a 429 whose quota has since reset must self-heal
// from the soonest-reset usage refresh, without waiting for a request to land on it.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  getUsageForProvider: vi.fn(),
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
vi.mock("open-sse/services/usage.js", () => ({ getUsageForProvider: mocks.getUsageForProvider }));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const { clearRecoveredAccount, getProviderCredentials } = await import("@/sse/services/auth.js");

const MIN = 60_000;
const at = (ms) => new Date(Date.now() + ms).toISOString();
const quotas = (free) => ({ "weekly (7d)": { remainingPercentage: free, resetAt: at(5 * 24 * 60 * MIN), unlimited: false } });
const stuck = (extra = {}) => ({
  id: "ter23",
  testStatus: "unavailable",
  errorCode: 429,
  lastError: "rate_limit_error",
  lastErrorAt: at(-2 * 24 * 60 * MIN),
  backoffLevel: 9,
  "modelLock_claude-opus-5": at(-60 * MIN),
  "modelLock_claude-sonnet-5-5": null,
  ...extra,
});

beforeEach(() => vi.clearAllMocks());

describe("clearRecoveredAccount", () => {
  it("clears a stale 429 once locks expired and usage shows quota left", async () => {
    mocks.getProviderConnectionById.mockResolvedValue(stuck());
    await clearRecoveredAccount(stuck(), quotas(100));
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("ter23", {
      "modelLock_claude-opus-5": null,
      testStatus: "active",
      lastError: null,
      errorCode: null,
      lastErrorAt: null,
      backoffLevel: 0,
    });
  });

  it.each([
    ["a model lock is still active", stuck({ "modelLock_claude-opus-5": at(2 * MIN) }), quotas(100)],
    ["usage shows an exhausted window", stuck(), quotas(0)],
    ["the error is a 401 (login)", stuck({ errorCode: 401 }), quotas(100)],
    ["the error is a 403 (login)", stuck({ errorCode: 403 }), quotas(100)],
  ])("does not clear when %s", async (_, conn, q) => {
    mocks.getProviderConnectionById.mockResolvedValue(conn);
    await clearRecoveredAccount(conn, q);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("does not clear when a new 429 landed while usage was in flight", async () => {
    mocks.getProviderConnectionById.mockResolvedValue(stuck({ "modelLock_claude-opus-5": at(5 * MIN) }));
    await clearRecoveredAccount(stuck(), quotas(100));
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });
});

describe("soonest-reset refresh heals a recovered account", () => {
  it("clears it from the background usage read, with no request routed to it", async () => {
    const healthy = { id: "soon", priority: 1, isActive: true };
    const ter23 = { ...stuck(), priority: 2, isActive: true };
    mocks.getProviderConnections.mockResolvedValue([healthy, ter23]);
    mocks.getProviderConnectionById.mockResolvedValue(ter23);
    mocks.getSettings.mockResolvedValue({ providerStrategies: { claude: { fallbackStrategy: "soonest-reset" } } });
    mocks.getUsageForProvider.mockResolvedValue({ quotas: quotas(100) });

    expect((await getProviderCredentials("claude")).connectionId).toBe("soon");
    await vi.waitFor(() =>
      expect(mocks.updateProviderConnection).toHaveBeenCalledWith("ter23", expect.objectContaining({ testStatus: "active", errorCode: null })),
    );
    expect(mocks.updateProviderConnection).not.toHaveBeenCalledWith("soon", expect.anything());
  });
});
