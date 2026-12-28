import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  getCodexUsage: vi.fn(),
  releaseRateLimitFromUsage: vi.fn(),
}));

vi.mock("@/lib/db/index.js", () => ({ getProviderConnections: mocks.getProviderConnections }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig }));
vi.mock("open-sse/services/usage/codex.js", () => ({ getCodexUsage: mocks.getCodexUsage }));
vi.mock("@/sse/services/auth.js", () => ({ releaseRateLimitFromUsage: mocks.releaseRateLimitFromUsage }));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), warn: vi.fn() }));

import { runCodexQuotaMonitorTick, startCodexQuotaMonitor } from "@/sse/services/codexQuotaMonitor.js";

const managed = {
  id: "managed",
  provider: "codex",
  authType: "oauth",
  isActive: true,
  autoRecoverQuota: true,
  accessToken: "fixture-token",
  errorCode: 429,
  lastError: "[429]: The usage limit has been reached",
  lastErrorAt: "2026-01-01T10:00:00Z",
  providerSpecificData: { chatgptAccountId: "fixture-workspace" },
};
const available = { limitReached: false, quotas: { session: { remaining: 90 }, weekly: { remaining: 20 } } };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getProviderConnections.mockResolvedValue([managed]);
  mocks.resolveConnectionProxyConfig.mockResolvedValue({ connectionProxyEnabled: true, strictProxy: true });
  mocks.getCodexUsage.mockResolvedValue(available);
});

afterEach(() => {
  clearInterval(globalThis.__codexQuotaMonitor.interval);
  globalThis.__codexQuotaMonitor.interval = null;
  vi.useRealTimers();
});

describe("Codex quota monitor", () => {
  it("only probes an opted-in, active Codex OAuth connection with a quota 429", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      managed,
      { ...managed, id: "default", autoRecoverQuota: undefined },
      { ...managed, id: "disabled", isActive: false },
      { ...managed, id: "relay", authType: "apikey" },
      { ...managed, id: "other", provider: "claude" },
      { ...managed, id: "revoked", errorCode: 401 },
      { ...managed, id: "other-429", lastError: "Requests per minute exceeded" },
    ]);
    await runCodexQuotaMonitorTick();
    expect(mocks.getCodexUsage).toHaveBeenCalledExactlyOnceWith(
      "fixture-token",
      { connectionProxyEnabled: true, strictProxy: true },
      { signal: expect.any(AbortSignal) },
    );
    expect(mocks.releaseRateLimitFromUsage).toHaveBeenCalledExactlyOnceWith(
      managed.id, available, expect.any(Number), expect.any(Function),
    );
  });

  it.each([
    { ...available, limitReached: true },
    { ...available, reviewLimitReached: true },
    { ...available, sparkLimitReached: true },
    { ...available, quotas: {} },
    { ...available, quotas: { weekly: { remaining: 0 } } },
    { message: "Usage temporarily unavailable" },
  ])("retains unresolved quota warnings (%j)", async (usage) => {
    mocks.getCodexUsage.mockResolvedValue(usage);
    await runCodexQuotaMonitorTick();
    expect(mocks.releaseRateLimitFromUsage).not.toHaveBeenCalled();
  });

  it("continues after errors and rechecks the connection before clearing its warning", async () => {
    mocks.getProviderConnections.mockResolvedValue([managed, { ...managed, id: "second" }]);
    mocks.getCodexUsage.mockRejectedValueOnce(new Error("network down"));
    await runCodexQuotaMonitorTick();
    const [id, , , guard] = mocks.releaseRateLimitFromUsage.mock.calls[0];
    expect(id).toBe("second");
    expect(guard(managed)).toBe(true);
    expect(guard({ ...managed, autoRecoverQuota: false })).toBe(false);
    expect(guard({ ...managed, lastErrorAt: "2026-01-01T10:05:00Z" })).toBe(false);
    expect(guard({ ...managed, accessToken: "new-token" })).toBe(false);
    expect(guard({ ...managed, providerSpecificData: { chatgptAccountId: "other" } })).toBe(false);
  });

  it("starts a single ten-minute timer and skips overlapping ticks", async () => {
    vi.useFakeTimers();
    let finish;
    mocks.getCodexUsage.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    startCodexQuotaMonitor();
    startCodexQuotaMonitor();
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(mocks.getCodexUsage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(mocks.getCodexUsage).toHaveBeenCalledTimes(1);
    finish(available);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.releaseRateLimitFromUsage).toHaveBeenCalledTimes(1);
  });
});
