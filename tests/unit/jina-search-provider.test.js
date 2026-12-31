import { afterEach, describe, expect, it, vi } from "vitest";

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { buildSearchRequest } from "../../open-sse/handlers/search/callers.js";
import { handleSearchCore } from "../../open-sse/handlers/search/index.js";
import { normalizeSearchResponse } from "../../open-sse/handlers/search/normalizers.js";
import { getProvidersByKind } from "@/shared/constants/providers.js";

const CONFIG = { id: "jina-reader", baseUrl: "https://s.jina.ai", method: "GET", authType: "apikey" };

const PARAMS = {
  query: "open source licensing",
  searchType: "web",
  maxResults: 10,
  token: "jina_test_key",
  country: "ID",
  language: "id",
  domainFilter: ["example.com", "example.org", "-spam.example"],
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Jina search provider", () => {
  it("registers webSearch next to webFetch without a cost claim", () => {
    const entry = REGISTRY.find((candidate) => candidate.id === "jina-reader");
    expect(entry.serviceKinds).toEqual(["webFetch", "webSearch"]);
    expect(entry.searchConfig).toMatchObject({ baseUrl: "https://s.jina.ai", searchTypes: ["web", "news"], maxMaxResults: 20 });
    expect(entry.searchConfig.costPerQuery).toBeUndefined();
    expect(getProvidersByKind("webSearch").map((p) => p.id)).toContain("jina-reader");
  });

  it("puts the query in the path and repeats site for each included domain", () => {
    const { url, init } = buildSearchRequest(CONFIG, PARAMS);
    const u = new URL(url);

    expect(u.origin + u.pathname).toBe("https://s.jina.ai/open%20source%20licensing");
    expect(u.searchParams.get("num")).toBe("10");
    expect(u.searchParams.getAll("site")).toEqual(["example.com", "example.org"]);
    expect(u.searchParams.get("gl")).toBe("id");
    expect(u.searchParams.get("hl")).toBe("id");
    expect(u.search).not.toContain("jina_test_key");
    expect(init.headers).toEqual({
      Accept: "application/json",
      "X-Respond-With": "no-content",
      Authorization: "Bearer jina_test_key",
    });
  });

  it("sends type=news for news searches", () => {
    const { url } = buildSearchRequest(CONFIG, { ...PARAMS, searchType: "news", domainFilter: undefined });
    expect(new URL(url).searchParams.get("type")).toBe("news");
  });

  it("normalizes results and tolerates a missing data array", () => {
    const data = { data: [{ title: "T", url: "https://example.com/a", description: "D", date: "2026-01-02" }] };
    const normalized = normalizeSearchResponse("jina-reader", data, PARAMS.query, "web");

    expect(normalized.results[0]).toMatchObject({
      title: "T",
      url: "https://example.com/a",
      snippet: "D",
      published_at: "2026-01-02",
      citation: { provider: "jina-reader", rank: 1 },
    });
    expect(normalizeSearchResponse("jina-reader", {}, PARAMS.query, "web").results).toEqual([]);
  });

  it("runs end to end and reports no USD cost", async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ data: [{ title: "T", url: "https://example.com/a", description: "D" }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ));
    vi.stubGlobal("fetch", fetchMock);

    const result = await handleSearchCore({
      body: { query: PARAMS.query, max_results: 3 },
      provider: { id: "jina-reader" },
      providerConfig: CONFIG,
      credentials: { apiKey: "jina_test_key" },
    });
    const payload = await result.response.json();

    expect(result.success).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toContain("https://s.jina.ai/open%20source%20licensing");
    expect(payload.results).toHaveLength(1);
    expect(payload.usage.search_cost_usd).toBeNull();
  });

  it("returns the upstream status and error body", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ detail: "Payment required" }),
      { status: 402, headers: { "Content-Type": "application/json" } },
    )));

    const result = await handleSearchCore({
      body: { query: PARAMS.query },
      provider: { id: "jina-reader" },
      providerConfig: CONFIG,
      credentials: { apiKey: "jina_test_key" },
    });

    expect(result).toMatchObject({ success: false, status: 402 });
    expect(result.error).toContain("Payment required");
  });
});
