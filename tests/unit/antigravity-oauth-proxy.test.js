import { describe, it, expect, vi, beforeEach } from "vitest";

const proxyAwareFetch = vi.fn();
const resolveOAuthProxyOptions = vi.fn();

vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch }));
vi.mock("@/lib/network/oauthProxy.js", () => ({ resolveOAuthProxyOptions }));

const antigravity = (await import("../../src/lib/oauth/providers/antigravity.js")).default;

const PROXY = {
  connectionProxyEnabled: true,
  connectionProxyUrl: "http://10.0.128.91:8891",
  connectionNoProxy: "localhost",
  strictProxy: true,
  proxyPoolId: "pool-secondary",
};

function jsonResponse(body, ok = true) {
  return {
    ok,
    status: ok ? 200 : 400,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

describe("antigravity OAuth exchange proxy", () => {
  beforeEach(() => {
    proxyAwareFetch.mockReset();
    resolveOAuthProxyOptions.mockReset();
    resolveOAuthProxyOptions.mockResolvedValue(PROXY);
  });

  it("posts the authorization code through the resolved proxy", async () => {
    proxyAwareFetch.mockResolvedValue(jsonResponse({
      access_token: "access",
      refresh_token: "refresh",
      expires_in: 3600,
    }));

    const tokens = await antigravity.exchangeToken(
      { tokenUrl: "https://oauth2.googleapis.com/token", clientId: "cid", clientSecret: "sec" },
      "auth-code",
      "https://9router.ai.taline.dev/callback",
      null,
      null,
      { oauthProxy: PROXY }
    );

    expect(tokens.access_token).toBe("access");
    expect(resolveOAuthProxyOptions).not.toHaveBeenCalled();
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
    const [url, options, proxy] = proxyAwareFetch.mock.calls[0];
    expect(url).toBe("https://oauth2.googleapis.com/token");
    expect(options.method).toBe("POST");
    expect(String(options.body)).toContain("grant_type=authorization_code");
    expect(String(options.body)).toContain("code=auth-code");
    expect(proxy).toBe(PROXY);
  });

  it("sends the follow-up Google calls through the same proxy", async () => {
    proxyAwareFetch
      .mockResolvedValueOnce(jsonResponse({ access_token: "access", refresh_token: "refresh" }))
      .mockResolvedValueOnce(jsonResponse({ email: "user@example.com" }))
      .mockResolvedValueOnce(jsonResponse({ cloudaicompanionProject: "project-1", allowedTiers: [] }));

    const tokens = await antigravity.exchangeToken(
      { tokenUrl: "https://oauth2.googleapis.com/token", clientId: "cid", clientSecret: "sec" },
      "auth-code",
      "https://9router.example/callback"
    );
    const extra = await antigravity.postExchange(tokens);

    expect(extra.projectId).toBe("project-1");
    expect(resolveOAuthProxyOptions).toHaveBeenCalledTimes(1);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(3);
    for (const call of proxyAwareFetch.mock.calls) {
      expect(call[2]).toBe(PROXY);
    }
    expect(proxyAwareFetch.mock.calls[1][0]).toContain("userinfo");
    expect(proxyAwareFetch.mock.calls[2][0]).toContain("loadCodeAssist");
  });
});
