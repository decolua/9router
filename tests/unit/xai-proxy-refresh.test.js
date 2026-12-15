/**
 * Regression test for #2737: XaiService token refresh / endpoint discovery
 * used raw global fetch(), bypassing proxyAwareFetch — refresh failed
 * silently in proxy-only egress (Node fetch ignores HTTPS_PROXY).
 *
 * xaiFetch() must route through proxyAwareFetch when open-sse is importable
 * and fall back to global fetch only when it is not.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { proxyAwareFetchMock } = vi.hoisted(() => ({
  proxyAwareFetchMock: vi.fn(),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: proxyAwareFetchMock,
}));

const originalFetch = global.fetch;

function tokenResponse() {
  return new Response(JSON.stringify({ access_token: "at-1", expires_in: 21600 }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("XaiService proxy-aware fetch (#2737)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    global.fetch = originalFetch;
    proxyAwareFetchMock.mockImplementation(async () => tokenResponse());
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("refreshAccessToken goes through proxyAwareFetch, not global fetch", async () => {
    global.fetch = vi.fn(() => { throw new Error("global fetch must not be used"); });
    const { XaiService } = await import("../../src/lib/oauth/services/xai.js");

    const tokens = await new XaiService().refreshAccessToken("rt-1");

    expect(tokens.access_token).toBe("at-1");
    // Call 1 = endpoint discovery (inside refreshAccessToken), call 2 = token POST.
    expect(proxyAwareFetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = proxyAwareFetchMock.mock.calls[1];
    expect(String(url)).toContain("auth.x.ai");
    expect(init.method).toBe("POST");
    expect(init.body).toBeInstanceOf(URLSearchParams);
    expect(init.body.get("grant_type")).toBe("refresh_token");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("discoverEndpoints goes through proxyAwareFetch", async () => {
    proxyAwareFetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      authorization_endpoint: "https://auth.x.ai/oauth2/authorize",
      token_endpoint: "https://auth.x.ai/oauth2/token",
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    const { discoverEndpoints } = await import("../../src/lib/oauth/services/xai.js");

    const endpoints = await discoverEndpoints();

    expect(endpoints.tokenUrl).toBe("https://auth.x.ai/oauth2/token");
    expect(proxyAwareFetchMock).toHaveBeenCalledTimes(1);
  });
});
