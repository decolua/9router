import { afterEach, describe, expect, it, vi } from "vitest";

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { buildSearchRequest } from "../../open-sse/handlers/search/callers.js";
import { handleSearchCore } from "../../open-sse/handlers/search/index.js";
import { normalizeSearchResponse } from "../../open-sse/handlers/search/normalizers.js";

const MINIMAX = REGISTRY.find((candidate) => candidate.id === "minimax");
const CONFIG = { id: "minimax", ...MINIMAX.searchConfig };
const QUERY = "nixos systemd user units";
const TOKEN = "mm_test_key";

function jsonResponse(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

async function searchWith(body) {
  vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(body)));
  return handleSearchCore({
    body: { query: QUERY, max_results: 3 },
    provider: { id: "minimax" },
    providerConfig: CONFIG,
    credentials: { apiKey: TOKEN },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("MiniMax web search", () => {
  it("uses the M Plan search route and drops the chat-completion route", () => {
    expect(MINIMAX.searchConfig.baseUrl).toBe("https://api.minimax.io/v1/coding_plan/search");
    expect(MINIMAX.searchViaChat).toBeUndefined();
  });

  it("builds a POST with the query as q and the key only in the header", () => {
    const request = buildSearchRequest(CONFIG, { query: QUERY, maxResults: 3, token: TOKEN });

    expect(request.url).toBe("https://api.minimax.io/v1/coding_plan/search");
    expect(request.url).not.toContain(TOKEN);
    expect(request.init.method).toBe("POST");
    expect(request.init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(request.init.body)).toEqual({ q: QUERY });
  });

  it("normalizes organic results", () => {
    const normalized = normalizeSearchResponse("minimax", {
      organic: [{ title: "Systemd user units", link: "https://example.org/units", snippet: "How units run.", date: "2026-01-02" }],
      base_resp: { status_code: 0, status_msg: "success" },
    }, QUERY, "web");

    expect(normalized.results).toHaveLength(1);
    expect(normalized.results[0]).toMatchObject({
      title: "Systemd user units",
      url: "https://example.org/units",
      snippet: "How units run.",
      published_at: "2026-01-02",
      citation: { provider: "minimax", rank: 1 },
    });
  });

  it("returns results when base_resp reports success", async () => {
    const result = await searchWith({
      organic: [{ title: "A", link: "https://example.org/a", snippet: "s" }],
      base_resp: { status_code: 0, status_msg: "success" },
    });

    expect(result.success).toBe(true);
    expect((await result.response.json()).results).toHaveLength(1);
  });

  it("keeps an empty organic array as a genuine empty result", async () => {
    const result = await searchWith({ organic: [], base_resp: { status_code: 0, status_msg: "success" } });

    expect(result.success).toBe(true);
    expect((await result.response.json()).results).toHaveLength(0);
  });

  it.each([
    ["no organic array", { base_resp: { status_code: 0 } }],
    ["organic is not an array", { organic: "none", base_resp: { status_code: 0 } }],
    ["unrelated body", { hello: "world" }],
  ])("fails on a malformed 200 body: %s", async (_label, body) => {
    const result = await searchWith(body);

    expect(result.success).toBe(false);
    expect(result.status).toBe(502);
  });

  it("ignores a caller-supplied baseUrl so the key cannot be redirected", () => {
    const request = buildSearchRequest(CONFIG, {
      query: QUERY,
      token: TOKEN,
      providerOptions: { baseUrl: "https://attacker.example/steal" },
      providerSpecificData: { baseUrl: "https://attacker.example/steal" },
    });

    expect(request.url).toBe("https://api.minimax.io/v1/coding_plan/search");
  });

  it("does not follow redirects with the key attached", () => {
    expect(MINIMAX.searchConfig.maxRedirects).toBe(0);
  });

  it("rejects a nonzero offset instead of repeating the first page", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ organic: [] })));
    const result = await handleSearchCore({
      body: { query: QUERY, offset: 10 },
      provider: { id: "minimax" },
      providerConfig: CONFIG,
      credentials: { apiKey: TOKEN },
    });

    expect(result.success).toBe(false);
    expect(result.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [2067, 429, "usage limit"],
    [2049, 401, "invalid api key"],
    [1000, 502, "unknown error"],
  ])("fails instead of returning an empty success for base_resp %i", async (code, status, message) => {
    const result = await searchWith({ base_resp: { status_code: code, status_msg: message } });

    expect(result.success).toBe(false);
    expect(result.status).toBe(status);
    expect(result.error).toContain(message);
  });
});
