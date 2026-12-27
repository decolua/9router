/**
 * Search Response Normalizers
 *
 * Each normalizer maps a provider-specific response into the unified SearchResult shape.
 */

/** Build a unified SearchResult object. */
function makeResult(providerId, item, idx, now) {
  const url = item.url || "";
  return {
    title: item.title || "",
    url,
    display_url: url ? url.replace(/^https?:\/\/(www\.)?/, "").split("?")[0] : undefined,
    snippet: item.snippet || "",
    position: idx + 1,
    score: typeof item.score === "number" ? Math.min(1, Math.max(0, item.score)) : null,
    published_at: item.published_at || null,
    favicon_url: item.favicon_url || null,
    content: item.full_text
      ? { format: item.text_format || "text", text: item.full_text, length: item.full_text.length }
      : null,
    metadata: {
      author: item.author || null,
      language: null,
      source_type: item.source_type || null,
      image_url: item.image_url || null,
    },
    citation: { provider: providerId, retrieved_at: now, rank: idx + 1 },
    provider_raw: null,
  };
}

function normalizeSerper(data, _query, searchType) {
  const now = new Date().toISOString();
  const items = searchType === "news" ? data.news : data.organic;
  if (!Array.isArray(items)) return { results: [], totalResults: null };
  const results = items.map((item, idx) =>
    makeResult("serper", { title: item.title, url: item.link, snippet: item.snippet || item.description, published_at: item.date }, idx, now)
  );
  const total = data.searchParameters?.totalResults;
  return { results, totalResults: typeof total === "number" ? total : null };
}

function normalizeBrave(data, _query, searchType) {
  const now = new Date().toISOString();
  const container = searchType === "news" ? data.news || data : data.web;
  const items = container?.results;
  if (!Array.isArray(items)) return { results: [], totalResults: null };
  const results = items.map((item, idx) =>
    makeResult("brave-search", {
      title: item.title,
      url: item.url,
      snippet: item.description,
      published_at: item.page_age || item.age,
      favicon_url: item.meta_url?.favicon || item.favicon,
    }, idx, now)
  );
  return { results, totalResults: container?.totalCount ?? null };
}

function normalizePerplexity(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = data.results;
  if (!Array.isArray(items)) return { results: [], totalResults: null };
  const results = items.map((item, idx) =>
    makeResult("perplexity", { title: item.title, url: item.url, snippet: item.snippet, published_at: item.date || item.last_updated }, idx, now)
  );
  return { results, totalResults: results.length };
}

function normalizeExa(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = data.results;
  if (!Array.isArray(items)) return { results: [], totalResults: null };
  const results = items.map((item, idx) =>
    makeResult("exa", {
      title: item.title,
      url: item.url,
      snippet: item.highlights?.[0] || item.text?.slice(0, 300) || "",
      score: item.score,
      published_at: item.publishedDate,
      favicon_url: item.favicon,
      author: item.author,
      image_url: item.image,
      full_text: item.text,
      text_format: "text",
    }, idx, now)
  );
  return { results, totalResults: results.length };
}

function normalizeTavily(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = data.results;
  if (!Array.isArray(items)) return { results: [], totalResults: null };
  const results = items.map((item, idx) =>
    makeResult("tavily", {
      title: item.title,
      url: item.url,
      snippet: item.content || "",
      score: item.score,
      published_at: item.published_date,
      full_text: item.raw_content,
      text_format: "text",
    }, idx, now)
  );
  return { results, totalResults: results.length };
}

function normalizeDesearch(data) {
  const now = new Date().toISOString();
  const items = Array.isArray(data?.data) ? data.data : [];
  return {
    results: items.map((item, idx) => makeResult("desearch", {
      title: item.title,
      url: item.link,
      snippet: item.snippet,
    }, idx, now)),
    totalResults: null,
  };
}

function normalizeTinyfish(data) {
  const now = new Date().toISOString();
  const items = Array.isArray(data?.results) ? data.results : [];
  return {
    results: items.map((item, idx) => makeResult("tinyfish", {
      title: item.title, url: item.url, snippet: item.snippet,
      published_at: item.date, source_type: item.publisher || null,
      author: Array.isArray(item.authors) ? item.authors.join(", ") : null,
    }, idx, now)),
    totalResults: data?.total_results ?? null,
  };
}

function normalizeGooglePse(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = Array.isArray(data.items) ? data.items : [];
  const results = items.map((item, idx) =>
    makeResult("google-pse", {
      title: item.title,
      url: item.link,
      snippet: item.snippet,
      image_url: item.pagemap?.cse_image?.[0]?.src || item.pagemap?.cse_thumbnail?.[0]?.src || item.pagemap?.metatags?.[0]?.["og:image"],
    }, idx, now)
  );
  const raw = data.searchInformation?.totalResults ?? data.queries?.request?.[0]?.totalResults ?? null;
  const total = typeof raw === "string" ? Number(raw) : raw;
  return { results, totalResults: Number.isFinite(total) ? total : null };
}

function normalizeLinkup(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = Array.isArray(data.results) ? data.results : [];
  const results = items.map((item, idx) =>
    makeResult("linkup", {
      title: item.name || item.title,
      url: item.url,
      snippet: item.content || item.snippet || "",
      source_type: item.type || "web",
      image_url: item.image_url || item.imageUrl || null,
      full_text: item.content,
      text_format: "text",
    }, idx, now)
  );
  return { results, totalResults: results.length };
}

function normalizeSearchApi(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = Array.isArray(data.organic_results) ? data.organic_results : Array.isArray(data.top_stories) ? data.top_stories : [];
  const results = items.map((item, idx) =>
    makeResult("searchapi", {
      title: item.title,
      url: item.link,
      snippet: item.snippet || item.description || "",
      published_at: item.date || item.published_at,
      favicon_url: item.favicon,
      author: item.source || null,
      image_url: item.thumbnail || null,
    }, idx, now)
  );
  const raw = data.search_information?.total_results;
  const total = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : null;
  return { results, totalResults: Number.isFinite(total) ? total : results.length };
}

function normalizeYouCom(data, _query, searchType) {
  const now = new Date().toISOString();
  const container = data?.results && typeof data.results === "object" ? data.results : undefined;
  const section = searchType === "news" ? container?.news || [] : container?.web || [];
  const items = Array.isArray(section) ? section : [];
  const results = items.map((item, idx) => {
    const firstSnippet = Array.isArray(item.snippets) ? item.snippets.find((v) => typeof v === "string") : null;
    const livecrawlText = typeof item.markdown === "string" ? item.markdown : typeof item.html === "string" ? item.html : undefined;
    const livecrawlFormat = typeof item.markdown === "string" ? "markdown" : "html";
    return makeResult("youcom", {
      title: item.title,
      url: item.url,
      snippet: typeof firstSnippet === "string" ? firstSnippet : typeof item.description === "string" ? item.description : "",
      published_at: item.page_age,
      favicon_url: item.favicon_url,
      image_url: item.thumbnail_url,
      source_type: searchType,
      full_text: livecrawlText,
      text_format: livecrawlText ? livecrawlFormat : undefined,
    }, idx, now);
  });
  return { results, totalResults: results.length };
}

function normalizeSearxng(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = Array.isArray(data.results) ? data.results : [];
  const results = items.map((item, idx) =>
    makeResult("searxng", {
      title: item.title,
      url: item.url,
      snippet: item.content || item.snippet || "",
      published_at: item.publishedDate || item.published_date || null,
      source_type: Array.isArray(item.engines) ? item.engines.join(", ") : item.engine || item.category || null,
      image_url: item.thumbnail || item.img_src || null,
    }, idx, now)
  );
  return { results, totalResults: results.length };
}

function normalizeXquik(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = Array.isArray(data.tweets) ? data.tweets : [];
  const results = items.map((item, idx) => {
    const username = typeof item?.author?.username === "string" ? item.author.username : "";
    const authorName = typeof item?.author?.name === "string" ? item.author.name : "";
    const tweetId = typeof item?.id === "string" ? item.id : String(item?.id || "");
    const url = username && tweetId
      ? `https://x.com/${encodeURIComponent(username)}/status/${encodeURIComponent(tweetId)}`
      : tweetId
        ? `https://x.com/i/web/status/${encodeURIComponent(tweetId)}`
        : "";
    const author = username ? `@${username}` : authorName || null;
    const title = author ? `${author} on X` : "X post";
    const imageUrl = Array.isArray(item?.media)
      ? item.media.find((media) => typeof media?.mediaUrl === "string")?.mediaUrl
      : null;

    return makeResult("xquik", {
      title,
      url,
      snippet: typeof item?.text === "string" ? item.text : "",
      published_at: typeof item?.createdAt === "string" ? item.createdAt : null,
      author,
      image_url: imageUrl || null,
      source_type: "x_post",
      full_text: typeof item?.text === "string" ? item.text : undefined,
      text_format: "text",
    }, idx, now);
  });
  const nextCursor = typeof data.next_cursor === "string" && data.next_cursor ? data.next_cursor : null;
  return {
    results,
    totalResults: null,
    pagination: {
      has_more: data.has_next_page === true,
      next_cursor: nextCursor,
    },
  };
}

function normalizeOllamaSearch(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = Array.isArray(data?.results) ? data.results : (Array.isArray(data) ? data : []);
  const results = items.map((item, idx) =>
    makeResult("ollama-search", {
      title: item.title,
      url: item.url,
      snippet: item.content || item.snippet || "",
      full_text: item.content,
      text_format: "text",
      published_at: item.published_at || null,
      source_type: item.source || null,
    }, idx, now)
  );
  return { results, totalResults: results.length };
}

function normalizeMinimaxSearch(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = Array.isArray(data?.organic) ? data.organic : [];
  const results = items.map((item, idx) =>
    makeResult("minimax", {
      title: item.title,
      url: item.link || item.url,
      snippet: item.snippet || "",
      published_at: item.date || null,
    }, idx, now)
  );
  return { results, totalResults: results.length };
}

function normalizeGlmSearch(data, _query, _searchType) {
  const now = new Date().toISOString();
  // MCP envelope: { result: { content: [{ type: "text", text: "<json>" }] } }
  let payload = data;
  const textContent = data?.result?.content?.[0]?.text;
  if (typeof textContent === "string") {
    try { payload = JSON.parse(textContent); } catch { payload = {}; }
  }
  const items = Array.isArray(payload?.results) ? payload.results
    : Array.isArray(payload?.news) ? payload.news
    : Array.isArray(payload) ? payload
    : [];
  const results = items.map((item, idx) =>
    makeResult("glm", {
      title: item.title,
      url: item.link || item.url,
      snippet: item.content || "",
      published_at: item.publish_date || item.published_at || null,
      favicon_url: item.icon || null,
      source_type: item.media || null,
    }, idx, now)
  );
  return { results, totalResults: results.length };
}

function normalizeJina(data) {
  const now = new Date().toISOString();
  const items = data?.data;
  if (!Array.isArray(items)) return { results: [], totalResults: null };
  const results = items.map((item, idx) =>
    makeResult("jina-reader", { title: item.title, url: item.url, snippet: item.description, published_at: item.date }, idx, now)
  );
  return { results, totalResults: results.length };
}

const NORMALIZERS = {
  "serper": normalizeSerper,
  "brave-search": normalizeBrave,
  "jina-reader": normalizeJina,
  "desearch": normalizeDesearch,
  "perplexity": normalizePerplexity,
  "exa": normalizeExa,
  "tavily": normalizeTavily,
  "google-pse": normalizeGooglePse,
  "linkup": normalizeLinkup,
  "searchapi": normalizeSearchApi,
  "youcom": normalizeYouCom,
  "searxng": normalizeSearxng,
  "xquik": normalizeXquik,
  "tinyfish": normalizeTinyfish,
  "ollama-search": normalizeOllamaSearch,
  "minimax": normalizeMinimaxSearch,
  "glm": normalizeGlmSearch,
};

// MiniMax answers HTTP 200 and reports failures in base_resp; without this a
// rejected key or an exhausted plan looks like an empty successful search.
const MINIMAX_BODY_ERROR_STATUS = { 2049: 401, 2067: 429 };
const BODY_ERROR_FALLBACK_STATUS = 502;

/**
 * Failure that a provider reports inside an HTTP 200 body, or null.
 * @returns {{status:number, message:string}|null}
 */
export function extractSearchBodyError(providerId, data) {
  if (providerId !== "minimax") return null;
  const code = data?.base_resp?.status_code;
  if (Number.isInteger(code) && code !== 0) {
    return {
      status: MINIMAX_BODY_ERROR_STATUS[code] || BODY_ERROR_FALLBACK_STATUS,
      message: `${data.base_resp.status_msg || "error"} (code ${code})`,
    };
  }
  // A 200 body without an organic array is not a search result: fail so the
  // combo falls back instead of returning an empty success. An empty array is a
  // genuine empty result.
  if (!Array.isArray(data?.organic)) {
    return { status: BODY_ERROR_FALLBACK_STATUS, message: "malformed response (no organic results array)" };
  }
  return null;
}

/**
 * Dispatch to the appropriate normalizer based on providerId.
 * @returns {{results: Array, totalResults: number|null, pagination?: object}}
 */
export function normalizeSearchResponse(providerId, data, query, searchType) {
  const fn = NORMALIZERS[providerId];
  return fn ? fn(data, query, searchType) : { results: [], totalResults: null };
}
