import { describe, expect, it, vi, beforeEach } from "vitest";

const isLocalRequest = vi.fn();
const handleSearch = vi.fn();
vi.mock("@/dashboardGuard.js", () => ({ isLocalRequest }));
vi.mock("@/sse/handlers/search.js", () => ({ handleSearch }));

const { GET } = await import("../../src/app/api/v1/searxng/[combo]/search/route.js");

const call = (query) =>
  GET(new Request(`http://127.0.0.1:20128/api/v1/searxng/research-combo/search?${query}`), {
    params: Promise.resolve({ combo: "research-combo" }),
  });

describe("SearXNG facade", () => {
  beforeEach(() => {
    isLocalRequest.mockReset();
    handleSearch.mockReset();
  });

  it("refuses non-loopback callers without running a search", async () => {
    isLocalRequest.mockReturnValue(false);
    const res = await call("q=test&format=json");
    expect(res.status).toBe(401);
    expect(handleSearch).not.toHaveBeenCalled();
  });

  it("runs the named combo as a trusted local search and returns SearXNG results", async () => {
    isLocalRequest.mockReturnValue(true);
    handleSearch.mockResolvedValue(
      Response.json({
        provider: "serper",
        results: [{ url: "https://a.example", title: "A", snippet: "about a" }],
      }),
    );
    const res = await call("q=hello&format=json");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      query: "hello",
      number_of_results: 1,
      results: [{ url: "https://a.example", title: "A", content: "about a", engine: "serper" }],
    });
    const [req, opts] = handleSearch.mock.calls[0];
    expect(opts).toEqual({ trustedLocal: true });
    expect(await req.json()).toMatchObject({ model: "research-combo", query: "hello" });
  });

  it("rejects an empty query", async () => {
    isLocalRequest.mockReturnValue(true);
    const res = await call("q=%20&format=json");
    expect(res.status).toBe(400);
    expect(handleSearch).not.toHaveBeenCalled();
  });
});
