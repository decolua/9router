import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleSearchCore } from "../../open-sse/handlers/search/index.js";
import { getProvidersByKind } from "@/shared/constants/providers.js";

const mocks = vi.hoisted(() => ({
  getConnection: vi.fn(),
  updateConnection: vi.fn(),
}));

vi.mock("@/models", () => ({ getProviderNodeById: vi.fn() }));
vi.mock("next/server", () => ({ NextResponse: { json: Response.json } }));
vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: mocks.getConnection,
  updateProviderConnection: mocks.updateConnection,
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
}));

const { POST: validate } = await import("../../src/app/api/providers/validate/route.js");
const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/testUtils.js");
const provider = getProvidersByKind("webSearch").find(({ id }) => id === "desearch");
const apiKey = crypto.randomUUID();

function search(body, log) {
  return handleSearchCore({
    body: { query: "routing & search", ...body },
    provider,
    providerConfig: provider.searchConfig,
    credentials: { apiKey },
    log,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn());
});
afterEach(() => vi.unstubAllGlobals());

describe("Desearch web search provider", () => {
  it("registers as an API-key web search provider", () => {
    expect(provider).toMatchObject({
      id: "desearch",
      authType: "apikey",
      serviceKinds: ["webSearch"],
      searchConfig: { authHeader: "authorization" },
    });
  });

  it("sends a GET with the query and offset, normalizes results, and applies the result limit", async () => {
    fetch.mockResolvedValueOnce(Response.json({ data: [
      { title: "Article", link: "https://example.com/article", snippet: "Preview" },
      { title: "Another article", link: "https://example.com/other", snippet: "" },
    ] }));
    const outcome = await search({ offset: 100, max_results: 1 });
    expect(outcome.response.status).toBe(200);
    const [url, init] = fetch.mock.calls[0];
    const requestUrl = new URL(url);
    expect(requestUrl.origin + requestUrl.pathname).toBe("https://api.desearch.ai/web");
    expect(Object.fromEntries(requestUrl.searchParams)).toEqual({ query: "routing & search", start: "100" });
    expect(init.method).toBe("GET");
    expect(init.headers.Authorization).toBe(apiKey);
    expect(init.body).toBeUndefined();
    expect(outcome.data.results).toHaveLength(1);
    expect(outcome.data.results[0]).toMatchObject({
      title: "Article",
      url: "https://example.com/article",
      snippet: "Preview",
      position: 1,
      citation: { provider: "desearch", rank: 1 },
    });
    expect(outcome.data.metrics.total_results_available).toBeNull();
  });

  it("uses the default offset and returns an empty result set", async () => {
    fetch.mockResolvedValueOnce(Response.json({ data: [] }));
    expect((await search()).data.results).toEqual([]);
    expect(new URL(fetch.mock.calls[0][0]).searchParams.has("start")).toBe(false);
  });

  it.each([-1, 1.5, 101])("rejects an invalid offset of %s before calling upstream", async (offset) => {
    expect((await search({ offset })).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("redacts a key echoed in an upstream error from the response and log", async () => {
    const log = { error: vi.fn() };
    fetch.mockResolvedValueOnce(new Response(`Rejected ${apiKey}`, { status: 401 }));
    const outcome = await search({}, log);
    expect(outcome.response.status).toBe(401);
    const responseBody = await outcome.response.text();
    const logOutput = JSON.stringify(log.error.mock.calls);
    expect(responseBody).toContain("Rejected [redacted]");
    expect(logOutput).toContain("Rejected [redacted]");
    expect(responseBody).not.toContain(apiKey);
    expect(logOutput).not.toContain(apiKey);
  });

  it("does not follow redirects when searching with a key", async () => {
    fetch.mockResolvedValueOnce(Response.redirect("https://api.desearch.ai/web/", 301));
    expect((await search()).status).toBe(502);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([200, 403, 503])("uses the balance endpoint to validate a new key (HTTP %s)", async (status) => {
    fetch.mockResolvedValueOnce(new Response(null, { status }));
    const response = await validate(new Request("http://localhost/api/providers/validate", {
      method: "POST",
      body: JSON.stringify({ provider: "desearch", apiKey }),
    }));
    expect((await response.json()).valid).toBe(status === 200);
    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://api.desearch.ai/desearch/balance", expect.objectContaining({
      method: "GET",
      headers: { Authorization: apiKey },
      redirect: "error",
    }));
  });

  it("tests a saved connection through the same balance endpoint", async () => {
    mocks.getConnection.mockResolvedValue({ provider: "desearch", authType: "apikey", apiKey });
    fetch.mockResolvedValueOnce(Response.json({}));
    expect((await testSingleConnection("connection-id")).valid).toBe(true);
    expect(fetch.mock.calls[0][0]).toBe("https://api.desearch.ai/desearch/balance");
    expect(mocks.updateConnection).toHaveBeenCalledWith("connection-id", expect.objectContaining({ testStatus: "active" }));
  });
});
