import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  proxyAwareFetch: vi.fn(),
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  refreshAndUpdateCredentials: vi.fn(),
  getCodexRateLimitResetCredits: vi.fn(),
  consumeCodexRateLimitResetCredit: vi.fn(),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: mocks.proxyAwareFetch,
}));

vi.mock("open-sse/index.js", () => ({}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: mocks.getProviderConnectionById,
  updateProviderConnection: mocks.updateProviderConnection,
}));

vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
}));

vi.mock("@/app/api/usage/[connectionId]/route.js", () => ({
  refreshAndUpdateCredentials: mocks.refreshAndUpdateCredentials,
}));

vi.mock("open-sse/services/usage.js", () => ({
  getCodexRateLimitResetCredits: mocks.getCodexRateLimitResetCredits,
  consumeCodexRateLimitResetCredit: mocks.consumeCodexRateLimitResetCredit,
}));

describe("Codex reset credits", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    mocks.resolveConnectionProxyConfig.mockResolvedValue({});
  });

  it("returns normalized reset credit expiry details", async () => {
    mocks.proxyAwareFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        available_count: 2,
        credits: [
          {
            id: "credit-1",
            status: "available",
            granted_at: "2026-06-18T00:25:18Z",
            expires_at: "2026-07-18T00:25:18Z",
          },
          {
            status: "redeemed",
            granted_at: "bad-date",
            expires_at: null,
          },
        ],
      }),
    });

    const { getCodexRateLimitResetCredits } = await import("../../open-sse/services/usage/codex.js");
    const result = await getCodexRateLimitResetCredits("token", { strictProxy: false }, { workspaceId: "acct_123" });

    expect(mocks.proxyAwareFetch).toHaveBeenCalledWith(
      expect.stringContaining("/rate-limit-reset-credits"),
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({
          Authorization: "Bearer token",
          "ChatGPT-Account-ID": "acct_123",
        }),
      }),
      { strictProxy: false },
    );
    expect(result).toEqual({
      availableCount: 2,
      credits: [
        {
          id: "credit-1",
          status: "available",
          grantedAt: "2026-06-18T00:25:18.000Z",
          expiresAt: "2026-07-18T00:25:18.000Z",
        },
        {
          id: null,
          status: "redeemed",
          grantedAt: null,
          expiresAt: null,
        },
      ],
    });
  });

  it("surfaces structured upstream errors as readable messages", async () => {
    mocks.proxyAwareFetch.mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ error: { message: "Reset credits are unavailable for this account" } }),
    });

    const { getCodexRateLimitResetCredits } = await import("../../open-sse/services/usage/codex.js");
    await expect(getCodexRateLimitResetCredits("token")).rejects.toThrow("Reset credits are unavailable for this account");
  });

  it("sends the selected credit ID and a separate redemption request ID to its workspace", async () => {
    const proxyOptions = { strictProxy: false };
    mocks.proxyAwareFetch.mockResolvedValue(Response.json({ code: "reset", windows_reset: 1 }));
    const { consumeCodexRateLimitResetCredit } = await import("../../open-sse/services/usage/codex.js");
    await consumeCodexRateLimitResetCredit("token", "redeem-123", proxyOptions, {
      creditId: "credit-1",
      providerSpecificData: { workspaceId: "acct_123" },
    });
    expect(mocks.proxyAwareFetch).toHaveBeenCalledWith(
      expect.stringContaining("/rate-limit-reset-credits/consume"),
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "ChatGPT-Account-ID": "acct_123" }),
        body: JSON.stringify({ redeem_request_id: "redeem-123", credit_id: "credit-1" }),
      }),
      proxyOptions,
    );
  });

  it("GET refreshes OAuth credentials before returning reset credit details", async () => {
    const connection = {
      id: "conn_1",
      provider: "codex",
      authType: "oauth",
      accessToken: "old-token",
      refreshToken: "refresh-token",
      providerSpecificData: { workspaceId: "acct_123" },
    };
    const refreshedConnection = { ...connection, accessToken: "new-token" };
    const resetCredits = {
      availableCount: 1,
      credits: [{ status: "available", grantedAt: "2026-06-18T00:25:18.000Z", expiresAt: "2026-07-18T00:25:18.000Z" }],
    };
    mocks.getProviderConnectionById.mockResolvedValue(connection);
    mocks.resolveConnectionProxyConfig.mockResolvedValue({ connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.local" });
    mocks.refreshAndUpdateCredentials.mockResolvedValue({ connection: refreshedConnection });
    mocks.getCodexRateLimitResetCredits.mockResolvedValue(resetCredits);

    const { GET } = await import("../../src/app/api/usage/[connectionId]/codex-reset-credits/route.js");
    const response = await GET(new Request("http://localhost/api/usage/conn_1/codex-reset-credits"), {
      params: Promise.resolve({ connectionId: "conn_1" }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(resetCredits);
    expect(mocks.refreshAndUpdateCredentials).toHaveBeenCalledWith(
      connection,
      false,
      expect.objectContaining({ connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.local", strictProxy: false }),
    );
    expect(mocks.getCodexRateLimitResetCredits).toHaveBeenCalledWith(
      "new-token",
      expect.objectContaining({ connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.local", strictProxy: false }),
      { workspaceId: "acct_123" },
    );
  });

  it("GET force-refreshes OAuth credentials when reset credit fetch reports expired auth", async () => {
    const connection = {
      id: "conn_1",
      provider: "codex",
      authType: "oauth",
      accessToken: "old-token",
      refreshToken: "refresh-token",
      providerSpecificData: {},
    };
    const refreshedConnection = { ...connection, accessToken: "new-token" };
    const forcedConnection = { ...connection, accessToken: "forced-token" };
    const resetCredits = { availableCount: 0, credits: [] };
    mocks.getProviderConnectionById.mockResolvedValue(connection);
    mocks.refreshAndUpdateCredentials
      .mockResolvedValueOnce({ connection: refreshedConnection })
      .mockResolvedValueOnce({ connection: forcedConnection });
    mocks.getCodexRateLimitResetCredits
      .mockRejectedValueOnce(new Error("Unauthorized 401"))
      .mockResolvedValueOnce(resetCredits);

    const { GET } = await import("../../src/app/api/usage/[connectionId]/codex-reset-credits/route.js");
    const response = await GET(new Request("http://localhost/api/usage/conn_1/codex-reset-credits"), {
      params: Promise.resolve({ connectionId: "conn_1" }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(resetCredits);
    expect(mocks.refreshAndUpdateCredentials).toHaveBeenNthCalledWith(1, connection, false, expect.any(Object));
    expect(mocks.refreshAndUpdateCredentials).toHaveBeenNthCalledWith(2, refreshedConnection, true, expect.any(Object));
    expect(mocks.getCodexRateLimitResetCredits).toHaveBeenNthCalledWith(2, "forced-token", expect.any(Object), {});
  });

  it("POST returns 409 when there are no reset credits to consume", async () => {
    mocks.getProviderConnectionById.mockResolvedValue({
      id: "conn_1",
      provider: "codex",
      authType: "access_token",
      accessToken: "token",
      providerSpecificData: {},
    });
    mocks.getCodexRateLimitResetCredits.mockResolvedValue({ availableCount: 0, credits: [] });

    const { POST } = await import("../../src/app/api/usage/[connectionId]/codex-reset-credits/route.js");
    const response = await POST(new Request("http://localhost/api/usage/conn_1/codex-reset-credits", { method: "POST" }), {
      params: Promise.resolve({ connectionId: "conn_1" }),
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: "no_credit",
      reset: false,
      windows_reset: 0,
      message: "No Codex reset credits available.",
    });
    expect(mocks.consumeCodexRateLimitResetCredit).not.toHaveBeenCalled();
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("POST redeems the earliest-expiring available credit and clears local model locks", async () => {
    mocks.getProviderConnectionById.mockResolvedValue({
      id: "conn_1",
      provider: "codex",
      authType: "access_token",
      accessToken: "token",
      providerSpecificData: {},
      testStatus: "unavailable",
      errorCode: 429,
      modelLock_gpt_6_2_sol: "2026-11-30T15:55:21.000Z",
    });
    mocks.getCodexRateLimitResetCredits.mockResolvedValue({ availableCount: 4, credits: [
      { id: "granted-first", status: "available", grantedAt: "2026-01-01", expiresAt: "2099-04-01" },
      { id: "redeemed", status: "redeemed", expiresAt: "2099-01-01" },
      { id: "expired", status: "available", expiresAt: "2000-01-01" },
      { id: "unknown-expiry", status: "available", expiresAt: null },
      { id: "expires-first", status: "available", grantedAt: "2026-01-02", expiresAt: "2099-02-01" },
    ] });
    mocks.consumeCodexRateLimitResetCredit.mockResolvedValue({
      ok: true,
      status: 200,
      code: "reset",
      windowsReset: 1,
    });

    const { POST } = await import("../../src/app/api/usage/[connectionId]/codex-reset-credits/route.js");
    const response = await POST(new Request("http://localhost/api/usage/conn_1/codex-reset-credits", { method: "POST" }), {
      params: Promise.resolve({ connectionId: "conn_1" }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ code: "reset", reset: true, windows_reset: 1 });
    expect(mocks.consumeCodexRateLimitResetCredit).toHaveBeenCalledExactlyOnceWith(
      "token", expect.any(String), expect.objectContaining({ strictProxy: false }),
      { creditId: "expires-first", providerSpecificData: {} },
    );
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("conn_1", expect.objectContaining({
      testStatus: "active",
      modelLock_gpt_6_2_sol: null,
    }));
  });

  it.each([
    { status: 200, code: "no_credit", noCredit: true, expectedStatus: 409 },
    { status: 409, code: "credit_expired", message: "The selected credit expired", expectedStatus: 409 },
  ])("POST never substitutes another credit after $code", async ({ expectedStatus, ...failure }) => {
    const connection = {
      id: "conn_1", provider: "codex", authType: "oauth", accessToken: "token", refreshToken: "refresh-token",
    };
    mocks.getProviderConnectionById.mockResolvedValue(connection);
    mocks.refreshAndUpdateCredentials.mockResolvedValue({ connection });
    mocks.getCodexRateLimitResetCredits.mockResolvedValue({ availableCount: 2, credits: [
      { id: "expires-first", status: "available", expiresAt: "2099-02-01" },
      { id: "expires-later", status: "available", expiresAt: "2099-04-01" },
    ] });
    mocks.consumeCodexRateLimitResetCredit.mockResolvedValue({ ...failure, ok: false, windowsReset: 0 });

    const { POST } = await import("../../src/app/api/usage/[connectionId]/codex-reset-credits/route.js");
    const response = await POST(new Request("http://localhost/api/usage/conn_1/codex-reset-credits", { method: "POST" }), {
      params: Promise.resolve({ connectionId: "conn_1" }),
    });
    expect(response.status).toBe(expectedStatus);
    expect(mocks.consumeCodexRateLimitResetCredit).toHaveBeenCalledTimes(1);
    expect(mocks.refreshAndUpdateCredentials).toHaveBeenCalledTimes(1);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("POST keeps the credit and request IDs when retrying after authentication expires", async () => {
    const connection = {
      id: "conn_1", provider: "codex", authType: "oauth", accessToken: "token", refreshToken: "refresh-token",
      providerSpecificData: { workspaceId: "acct_123" },
    };
    mocks.getProviderConnectionById.mockResolvedValue(connection);
    mocks.refreshAndUpdateCredentials
      .mockResolvedValueOnce({ connection })
      .mockResolvedValueOnce({ connection: { ...connection, accessToken: "fresh-token" } });
    mocks.getCodexRateLimitResetCredits.mockResolvedValue({ availableCount: 1, credits: [
      { id: "expires-first", status: "available", expiresAt: "2099-02-01" },
    ] });
    mocks.consumeCodexRateLimitResetCredit
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce({ ok: true, status: 200, code: "reset", windowsReset: 1 });

    const { POST } = await import("../../src/app/api/usage/[connectionId]/codex-reset-credits/route.js");
    const response = await POST(new Request("http://localhost/api/usage/conn_1/codex-reset-credits", { method: "POST" }), {
      params: Promise.resolve({ connectionId: "conn_1" }),
    });
    expect(response.status).toBe(200);
    const { redeemRequestId } = await response.json();
    const target = { creditId: "expires-first", providerSpecificData: { workspaceId: "acct_123" } };
    expect(mocks.consumeCodexRateLimitResetCredit).toHaveBeenNthCalledWith(1, "token", redeemRequestId, expect.any(Object), target);
    expect(mocks.consumeCodexRateLimitResetCredit).toHaveBeenNthCalledWith(2, "fresh-token", redeemRequestId, expect.any(Object), target);
    expect(mocks.getCodexRateLimitResetCredits).toHaveBeenCalledTimes(1);
  });
});
