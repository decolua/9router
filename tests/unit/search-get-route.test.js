import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  markAccountUnavailable: vi.fn(),
  clearAccountError: vi.fn(),
  extractApiKey: vi.fn(() => null),
  isValidApiKey: vi.fn(),
  getSettings: vi.fn(async () => ({ requireApiKey: false })),
  getCombos: vi.fn(async () => []),
  checkAndRefreshToken: vi.fn(),
}));

vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: mocks.markAccountUnavailable,
  clearAccountError: mocks.clearAccountError,
  extractApiKey: mocks.extractApiKey,
  isValidApiKey: mocks.isValidApiKey,
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
  getCombos: mocks.getCombos,
}));

vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: mocks.checkAndRefreshToken,
  updateProviderCredentials: vi.fn(),
}));

vi.mock("@/sse/utils/logger.js", () => ({
  request: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  maskKey: vi.fn(() => "masked"),
}));

import { handleSearchGet, toSearXNGPayload } from "../../src/sse/handlers/search.js";

const SEARXNG_UPSTREAM = JSON.stringify({
  results: [
    { title: "Article A", url: "https://example.com/a", content: "Full text A", publishedDate: "2026-12-01" },
    { title: "Article B", url: "https://example.com/b", content: "Preview B" },
  ],
});

function searxngFetchMock() {
  return vi.fn(async () =>
    new Response(SEARXNG_UPSTREAM, { headers: { "content-type": "application/json" } })
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  mocks.getSettings.mockImplementation(async () => ({ requireApiKey: false }));
  mocks.getCombos.mockImplementation(async () => []);
  mocks.extractApiKey.mockImplementation(() => null);
});

describe("GET /v1/search (SearXNG-compatible)", () => {
  it("returns SearXNG-shaped JSON for q + format=json", async () => {
    const fetchMock = searxngFetchMock();
    vi.stubGlobal("fetch", fetchMock);

    const request = new Request("http://localhost:20128/v1/search?q=latest+release&format=json");
    const response = await handleSearchGet(request);

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const body = await response.json();
    expect(body.query).toBe("latest release");
    expect(body.number_of_results).toBe(2);
    expect(body.results).toEqual([
      { title: "Article A", url: "https://example.com/a", content: "Full text A", publishedDate: "2026-12-01" },
      { title: "Article B", url: "https://example.com/b", content: "Preview B", publishedDate: undefined },
    ]);
  });

  it("uses the deployment default only when the caller omits a provider", async () => {
    vi.stubEnv("NINEROUTER_SEARCH_GET_PROVIDER", "unknown-configured-provider");
    const fetchMock = searxngFetchMock();
    vi.stubGlobal("fetch", fetchMock);

    const response = await handleSearchGet(new Request("http://localhost:20128/v1/search?q=test"));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("unknown-configured-provider");
    expect(fetchMock).not.toHaveBeenCalled();

    const explicit = await handleSearchGet(new Request("http://localhost:20128/v1/search?q=test&provider=searxng"));
    expect(explicit.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("asks the searxng upstream for JSON", async () => {
    const fetchMock = searxngFetchMock();
    vi.stubGlobal("fetch", fetchMock);

    await handleSearchGet(new Request("http://localhost:20128/v1/search?q=test"));

    const calledUrl = new URL(String(fetchMock.mock.calls[0][0]));
    expect(calledUrl.searchParams.get("format")).toBe("json");
    expect(calledUrl.searchParams.get("q")).toBe("test");
  });

  it("rejects a missing q with 400", async () => {
    const fetchMock = searxngFetchMock();
    vi.stubGlobal("fetch", fetchMock);

    const response = await handleSearchGet(new Request("http://localhost:28128/v1/search?format=json"));

    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("passes provider errors through unchanged", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("connection refused"); }));

    const response = await handleSearchGet(new Request("http://localhost:20128/v1/search?q=test"));

    expect(response.status).toBe(502);
  });

  it("rejects an unknown explicit provider with 400", async () => {
    const fetchMock = searxngFetchMock();
    vi.stubGlobal("fetch", fetchMock);

    const response = await handleSearchGet(
      new Request("http://localhost:20128/v1/search?q=test&provider=no-such-provider")
    );

    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("enforces requireApiKey like POST", async () => {
    mocks.getSettings.mockImplementation(async () => ({ requireApiKey: true }));
    mocks.extractApiKey.mockImplementation(() => null);
    const fetchMock = searxngFetchMock();
    vi.stubGlobal("fetch", fetchMock);

    const response = await handleSearchGet(new Request("http://localhost:20128/v1/search?q=test"));

    expect(response.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("toSearXNGPayload", () => {
  it("prefers full-text content over the snippet", () => {
    const payload = toSearXNGPayload({
      query: "q",
      results: [
        { title: "T", url: "https://x.test", snippet: "snip", content: { text: "full" }, published_at: "2026-01-02" },
        { title: "U", url: "https://y.test", snippet: "snip only" },
      ],
    });

    expect(payload.results[0]).toEqual({
      title: "T",
      url: "https://x.test",
      content: "full",
      publishedDate: "2026-01-02",
    });
    expect(payload.results[1].content).toBe("snip only");
    expect(payload.results[1].publishedDate).toBeUndefined();
  });

  it("tolerates an empty or malformed payload", () => {
    expect(toSearXNGPayload(undefined)).toEqual({ query: "", number_of_results: 0, results: [] });
    expect(toSearXNGPayload({})).toEqual({ query: "", number_of_results: 0, results: [] });
  });
});
