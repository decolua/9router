import { afterEach, describe, expect, it, vi } from "vitest";

import { handleSearchCore } from "../../open-sse/handlers/search/index.js";
import { AI_PROVIDERS, getProvidersByKind } from "@/shared/constants/providers.js";

const provider = AI_PROVIDERS.deepseek;
const page = { title: "Poster", url: "https://example.com/poster", snippet: "A poster", rerank_score: 2.4 };
const search = (body, credentials = { apiKey: "test-key" }) => handleSearchCore({
  body: { query: "blue poster", ...body },
  provider,
  providerConfig: provider.searchConfig,
  credentials,
});

afterEach(() => vi.unstubAllGlobals());

describe("DeepSeek Search", () => {
  it("keeps chat available alongside dedicated search", () => {
    for (const kind of ["llm", "webSearch"]) {
      expect(getProvidersByKind(kind).map(p => p.id)).toContain("deepseek");
    }
    expect(provider.searchConfig.searchTypes).toEqual(["web", "text_to_image", "image_to_image"]);
  });

  it("pins the endpoint, caps results and maps text content and scores", async () => {
    const fetch = vi.fn(async () => Response.json({ type: "text", results: [{ ...page, content: "Details" }] }));
    vi.stubGlobal("fetch", fetch);
    const result = await search({
      max_results: 60, content_options: { full_page: true },
      provider_options: { baseUrl: "https://untrusted.example", token: "ignored" },
    });
    expect(result.success).toBe(true);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://api.deepseek.com/v1/tools/search");
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer test-key");
    expect(JSON.parse(init.body)).toEqual({ type: "text", query: "blue poster", count: 50, need_content: true });
    expect(result.data.results[0]).toMatchObject({
      url: page.url, snippet: page.snippet, content: { format: "text", text: "Details" },
      citation: { provider: "deepseek", rank: 1 },
    });
    expect(result.data.results[0].score).toBeCloseTo(0.8);
  });

  it.each(["text_to_image", "image_to_image"])("maps %s without fetching images locally", async (type) => {
    const image = type === "image_to_image" ? { url: "https://example.com/query.jpg", region: { x_min: 0.1 } } : undefined;
    const imageUrl = "https://example.com/image?temporary=1";
    const fetch = vi.fn(async () => Response.json({ type, results: [{
      ...page, image: { url: imageUrl, thumbnail_url: "https://example.com/thumb" },
      content: [{ type: "text", text: "A" }, { type: "image", img_url: imageUrl }, { type: "text", text: "B" }],
    }] }));
    vi.stubGlobal("fetch", fetch);
    const result = await search({ search_type: type, provider_options: { image }, content_options: { full_page: true } });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      type, query: "blue poster", count: 5, need_content: true, ...(image && { image }),
    });
    expect(result.data.results[0]).toMatchObject({
      url: page.url, metadata: { image_url: imageUrl }, content: { text: "A\nB" },
    });
  });

  it.each([
    { search_type: "news" },
    { search_type: "image_to_image" },
    { search_type: "image_to_image", provider_options: { image: { url: "http://127.0.0.1/x" } } },
    { search_type: "image_to_image", provider_options: { image: { url: "https://user@example.com/x" } } },
    { search_type: "image_to_image", provider_options: { image: { url: "file:///test" } } },
    { search_type: "image_to_image", provider_options: { image: { url: "https://example.com/a", region: { x_min: 1 } } } },
    { search_type: "image_to_image", provider_options: { image: { url: "https://example.com/a", base64: "a" } } },
    { search_type: "text_to_image", provider_options: { image: { url: "https://example.com/a" } } },
    { max_results: -1 },
  ])("rejects invalid input without contacting DeepSeek", async (body) => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(await search(body)).toMatchObject({ success: false, status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("requires credentials and accepts empty result sets", async () => {
    const fetch = vi.fn(async () => Response.json({ type: "text", results: [] }));
    vi.stubGlobal("fetch", fetch);
    expect(await search({}, null)).toMatchObject({ success: false, status: 401 });
    expect(fetch).not.toHaveBeenCalled();
    expect(await search({})).toMatchObject({ success: true, data: { results: [] } });
  });

  it("preserves rate limits and redacts the key from upstream errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("Try later test-key", { status: 429 })));
    const result = await search({});
    expect(result).toMatchObject({ success: false, status: 429 });
    expect(result.error).not.toContain("test-key");
  });
});
