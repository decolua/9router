import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleSearchCore } from "../../open-sse/handlers/search/index.js";
import tavily from "../../open-sse/providers/registry/tavily.js";

const { proxyFetch } = vi.hoisted(() => ({ proxyFetch: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: proxyFetch }));

const connection = {
  apiKey: "test-search-key",
  providerSpecificData: {
    connectionProxyEnabled: true,
    connectionProxyPoolId: "search-pool",
    connectionProxyUrl: "http://proxy.example.test:8080",
    connectionNoProxy: "localhost",
    strictProxy: true,
  },
};

function search(credentials = connection) {
  return handleSearchCore({
    body: { query: "software release notes" },
    provider: tavily,
    providerConfig: tavily.searchConfig,
    credentials,
  });
}

const result = () => Response.json({ results: [] });

beforeEach(() => proxyFetch.mockReset());
afterEach(() => vi.unstubAllGlobals());

describe("dedicated search proxy routing", () => {
  it("uses the resolved connection pool and validates each redirect", async () => {
    const directFetch = vi.fn(async () => result());
    vi.stubGlobal("fetch", directFetch);
    proxyFetch.mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: "/search-next" } }));
    proxyFetch.mockImplementation(async () => result());

    expect((await search()).success).toBe(true);
    expect(directFetch).not.toHaveBeenCalled();
    expect(proxyFetch.mock.calls.map(([url]) => url)).toEqual([
      "https://api.tavily.com/search", "https://api.tavily.com/search-next",
    ]);
    for (const [, init, options] of proxyFetch.mock.calls) {
      expect(init).toMatchObject({ redirect: "manual", method: "POST" });
      expect(options).toMatchObject({
        connectionProxyEnabled: true,
        connectionProxyUrl: connection.providerSpecificData.connectionProxyUrl,
        connectionNoProxy: "localhost",
        proxyPoolId: "search-pool",
        strictProxy: true,
      });
    }
  });

  it("blocks a redirect to a private host before the next transport call", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => result()));
    proxyFetch.mockResolvedValue(new Response(null, { status: 302, headers: { location: "http://localhost/internal" } }));

    expect(await search()).toMatchObject({ success: false, status: 502, error: expect.stringContaining("Blocked URL") });
    expect(proxyFetch).toHaveBeenCalledOnce();
  });

  it("keeps the default fetch path when there is no connection proxy", async () => {
    const directFetch = vi.fn(async () => result());
    vi.stubGlobal("fetch", directFetch);

    expect((await search({ apiKey: "test-search-key" })).success).toBe(true);
    expect(directFetch).toHaveBeenCalledOnce();
    expect(proxyFetch).not.toHaveBeenCalled();
  });

  it("passes an unresolved strict pool to the proxy transport without retrying directly", async () => {
    const directFetch = vi.fn(async () => result());
    vi.stubGlobal("fetch", directFetch);
    proxyFetch.mockResolvedValue(Response.json({ error: "Proxy unavailable" }, { status: 502 }));

    expect(await search({
      apiKey: connection.apiKey,
      providerSpecificData: { connectionProxyPoolId: "search-pool", strictProxy: true },
    })).toMatchObject({ success: false, status: 502 });
    expect(proxyFetch).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.any(Object),
      expect.objectContaining({ proxyPoolId: "search-pool", strictProxy: true }));
    expect(directFetch).not.toHaveBeenCalled();
  });
});
