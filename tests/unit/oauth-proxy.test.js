import { describe, it, expect, vi, beforeEach } from "vitest";

const getSettings = vi.fn();
const getProxyPools = vi.fn();

vi.mock("@/lib/localDb", () => ({
  getSettings,
  getProxyPools,
}));

const { resolveOAuthProxyOptions } = await import("../../src/lib/network/oauthProxy.js");

const POOL = {
  id: "pool-secondary",
  type: "http",
  proxyUrl: "http://user:secret@10.0.128.91:8891",
  noProxy: "localhost",
  strictProxy: true,
  isActive: true,
};

describe("resolveOAuthProxyOptions", () => {
  beforeEach(() => {
    getSettings.mockReset();
    getProxyPools.mockReset();
  });

  it("uses the enabled global outbound proxy and binds a matching pool", async () => {
    getSettings.mockResolvedValue({
      outboundProxyEnabled: true,
      outboundProxyUrl: "http://10.0.128.91:8891",
      outboundNoProxy: "localhost,127.0.0.1",
    });
    getProxyPools.mockResolvedValue([POOL]);

    const proxy = await resolveOAuthProxyOptions();

    expect(proxy).toEqual({
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://10.0.128.91:8891",
      connectionNoProxy: "localhost,127.0.0.1",
      strictProxy: true,
      proxyPoolId: "pool-secondary",
    });
    expect(JSON.stringify(proxy)).not.toContain("secret");
  });

  it("uses the active HTTP pool that matches the saved URL when the global proxy is off", async () => {
    getSettings.mockResolvedValue({
      outboundProxyEnabled: false,
      outboundProxyUrl: "http://10.0.128.91:8891",
      outboundNoProxy: "",
    });
    getProxyPools.mockResolvedValue([
      { id: "other", type: "http", proxyUrl: "http://10.0.128.91:8888", strictProxy: true },
      POOL,
    ]);

    const proxy = await resolveOAuthProxyOptions();

    expect(proxy.connectionProxyUrl).toBe(POOL.proxyUrl);
    expect(proxy.proxyPoolId).toBe("pool-secondary");
    expect(proxy.strictProxy).toBe(true);
    expect(proxy.connectionNoProxy).toBe("localhost");
  });

  it("uses the newest active HTTP pool when nothing else is configured", async () => {
    getSettings.mockResolvedValue({ outboundProxyEnabled: false, outboundProxyUrl: "" });
    getProxyPools.mockResolvedValue([
      { id: "newest", type: "http", proxyUrl: "http://10.0.0.8:8888", strictProxy: false, noProxy: "" },
    ]);

    const proxy = await resolveOAuthProxyOptions();

    expect(proxy.proxyPoolId).toBe("newest");
    expect(proxy.strictProxy).toBe(false);
  });

  it("returns null when no proxy is configured", async () => {
    getSettings.mockResolvedValue({ outboundProxyEnabled: false, outboundProxyUrl: "" });
    getProxyPools.mockResolvedValue([
      { id: "relay", type: "cloudflare", proxyUrl: "https://relay.example", strictProxy: true },
    ]);

    expect(await resolveOAuthProxyOptions()).toBeNull();
  });
});
