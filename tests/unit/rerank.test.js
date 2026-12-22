import { beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
  connections: [],
  settings: {},
  keys: {},
  getProviderCredentials: vi.fn(),
  proxyAwareFetch: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => fixtures.settings,
  getModelAliases: async () => ({ relevance: "cohere/rerank-v5.0-fast" }),
  getComboByName: async () => null,
  getProviderNodes: async () => [],
  getProviderConnections: async () => fixtures.connections,
  getCombos: async () => [],
  getCustomModels: async () => [],
}));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({
  getApiKeyByKey: async (key) => fixtures.keys[key] ?? null,
  getApiKeyPeriodUsage: async () => ({ tokens: 10 }),
}));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [] }));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/sse/services/tokenRefresh", () => ({ updateProviderCredentials: vi.fn() }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: fixtures.getProviderCredentials,
  isValidApiKey: async (key) => fixtures.keys[key]?.isActive === true,
}));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: fixtures.proxyAwareFetch }));

const { OPTIONS, POST } = await import("../../src/app/api/v1/rerank/route.js");
const { GET: getModelsByKind } = await import("../../src/app/api/v1/models/[...model]/route.js");
const { GET: getChatModels } = await import("../../src/app/api/v1/models/route.js");

const cohereModel = "cohere/rerank-v5.0-fast";
const voyageModel = "voyage-ai/rerank-2.5-lite";
const query = "Capital of France?";
const documents = ["Oslo is the capital of Norway.", "Paris is the capital of France."];
const connection = { apiKey: "provider-key", providerSpecificData: { connectionProxyPoolId: "pool-1", strictProxy: true } };

const cohereResponse = {
  id: "rerank-id",
  results: [{ index: 1, relevance_score: 0.9, relevant_spans: [{ start: 0, end: 5, score: 0.81 }] }],
  meta: { billed_units: { input_tokens: 18 } },
};
const voyageResponse = {
  object: "list",
  data: [{ index: 1, relevance_score: 0.9, document: documents[1] }],
  model: "rerank-2.5-lite",
  usage: { total_tokens: 18 },
};

function rerankRequest(body, headers = { Authorization: "Bearer router-key" }) {
  return new Request("http://localhost/v1/rerank", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  fixtures.connections = [];
  fixtures.settings = { requireApiKey: true };
  fixtures.keys = {
    "router-key": { id: "open", isActive: true, access: { restricted: false, allow: [] } },
    "cohere-only": { id: "restricted", isActive: true, access: { restricted: true, allow: [cohereModel] } },
    "revoked-key": { id: "revoked", isActive: false },
  };
  fixtures.getProviderCredentials.mockResolvedValue(connection);
  fixtures.proxyAwareFetch.mockResolvedValue(Response.json(cohereResponse));
});

describe("POST /v1/rerank", () => {
  it.each([
    [{ expiresAt: "2000-01-01T00:00:00.000Z" }, 401, "key_expired"],
    [{ limit: { type: "tokens", value: 10, reset: "never" } }, 429, "quota_exceeded"],
  ])("denies expired or exhausted unrestricted keys before credential lookup", async (limits, status, code) => {
    Object.assign(fixtures.keys["router-key"], { key: "router-key", ...limits });
    const response = await POST(rerankRequest({ model: cohereModel, query, documents }));
    expect(response.status).toBe(status);
    expect((await response.json()).error.code).toBe(code);
    expect(fixtures.getProviderCredentials).not.toHaveBeenCalled();
    expect(fixtures.proxyAwareFetch).not.toHaveBeenCalled();
  });

  it("routes to Cohere v2 using only the connection key and preserves results and span offsets", async () => {
    const options = { top_n: 1, max_tokens_per_doc: 128, relevant_spans: { mode: "enabled" }, priority: 2 };
    const response = await POST(rerankRequest({ model: cohereModel, query, documents, ...options }, {
      Authorization: "Bearer router-key", "X-Client-Name": "test-app", Cookie: "router-session=private",
    }));

    expect(fixtures.getProviderCredentials).toHaveBeenCalledWith("cohere", null, "rerank-v5.0-fast");
    const [url, request, proxy] = fixtures.proxyAwareFetch.mock.calls[0];
    expect(url).toBe("https://api.cohere.com/v2/rerank");
    expect(request).toMatchObject({ method: "POST", redirect: "error", signal: expect.any(AbortSignal) });
    expect(request.headers.get("Authorization")).toBe("Bearer provider-key");
    expect(request.headers.get("X-Client-Name")).toBe("test-app");
    expect(request.headers.has("Cookie")).toBe(false);
    expect(proxy).toMatchObject({ proxyPoolId: "pool-1", strictProxy: true });
    expect(JSON.parse(request.body)).toEqual({ model: "rerank-v5.0-fast", query, documents, ...options });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual(cohereResponse);
  });

  it("routes to Voyage v1 and preserves nullable options, returned documents and usage", async () => {
    fixtures.proxyAwareFetch.mockResolvedValue(Response.json(voyageResponse));
    const options = { top_k: null, return_documents: true, truncation: false };
    const response = await POST(rerankRequest({ model: voyageModel, query, documents, ...options }));

    expect(fixtures.getProviderCredentials).toHaveBeenCalledWith("voyage-ai", null, "rerank-2.5-lite");
    const [url, request] = fixtures.proxyAwareFetch.mock.calls[0];
    expect(url).toBe("https://api.voyageai.com/v1/rerank");
    expect(request.headers.get("Authorization")).toBe("Bearer provider-key");
    expect(JSON.parse(request.body)).toEqual({ model: "rerank-2.5-lite", query, documents, ...options });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(voyageResponse);
  });

  it.each([undefined, "unknown-key", "revoked-key"])("requires an active key when authentication is enforced (%s)", async (key) => {
    const response = await POST(rerankRequest({ model: cohereModel, query, documents }, key ? { "x-api-key": key } : {}));
    expect(response.status).toBe(401);
    expect(fixtures.getProviderCredentials).not.toHaveBeenCalled();
    expect(fixtures.proxyAwareFetch).not.toHaveBeenCalled();
  });

  it("checks the resolved model allowlist before credential lookup even in optional-auth mode", async () => {
    fixtures.settings.requireApiKey = false;
    const response = await POST(rerankRequest({ model: voyageModel, query, documents }, { "x-api-key": "cohere-only" }));
    expect(response.status).toBe(403);
    expect(fixtures.getProviderCredentials).not.toHaveBeenCalled();
    expect(fixtures.proxyAwareFetch).not.toHaveBeenCalled();

    const alias = await POST(rerankRequest({ model: "relevance", query, documents }, { "x-api-key": "cohere-only" }));
    expect(alias.status).toBe(200);
    expect(fixtures.getProviderCredentials).toHaveBeenCalledWith("cohere", null, "rerank-v5.0-fast");
  });

  it.each([
    "{invalid JSON",
    null,
    { model: cohereModel, query, documents: [] },
    { model: cohereModel, query, documents: [{ title: "Paris" }] },
    { model: cohereModel, query: " ", documents },
    { model: "openai/rerank-v5.0-fast", query, documents },
    { model: "voyage-ai/voyage-3-large", query, documents },
    { model: cohereModel, query, documents, top_k: 1 },
  ])("rejects malformed or unsupported requests without searching for credentials (%j)", async (body) => {
    const response = await POST(rerankRequest(body));
    expect(response.status).toBe(400);
    expect(fixtures.getProviderCredentials).not.toHaveBeenCalled();
    expect(fixtures.proxyAwareFetch).not.toHaveBeenCalled();
  });

  it("returns 503 when no provider key is configured", async () => {
    fixtures.getProviderCredentials.mockResolvedValue(null);
    const response = await POST(rerankRequest({ model: cohereModel, query, documents }));
    expect(response.status).toBe(503);
    expect(fixtures.proxyAwareFetch).not.toHaveBeenCalled();
  });

  it("preserves upstream status and Retry-After while keeping upstream error text private", async () => {
    fixtures.proxyAwareFetch.mockResolvedValue(new Response("private upstream diagnostics", {
      status: 429, headers: { "Retry-After": "12" },
    }));
    const response = await POST(rerankRequest({ model: cohereModel, query, documents }));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("12");
    expect(await response.text()).not.toContain("private upstream diagnostics");
  });

  it("returns 502 for an unexpected provider response", async () => {
    fixtures.proxyAwareFetch.mockResolvedValue(Response.json({ unexpected: true }));
    const response = await POST(rerankRequest({ model: cohereModel, query, documents }));
    expect(response.status).toBe(502);
  });

  it("responds to browser preflight for POST", () => {
    const response = OPTIONS();
    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Methods")).toContain("POST");
  });
});

describe("GET /v1/models/rerank", () => {
  beforeEach(() => {
    fixtures.connections = [
      { provider: "cohere", isActive: true },
      { provider: "voyage-ai", isActive: true },
    ];
  });

  function getRerankModels(key) {
    const request = new Request("http://localhost/v1/models/rerank", { headers: { Authorization: `Bearer ${key}` } });
    return getModelsByKind(request, { params: Promise.resolve({ model: ["rerank"] }) });
  }

  it("lists models from both providers with callable IDs and keeps rerank models out of the chat catalog", async () => {
    const listed = await getRerankModels("router-key");
    expect(listed.status).toBe(200);
    const { data } = await listed.json();
    expect(data.map(({ id }) => id).sort()).toEqual([
      "cohere/rerank-v5.0-fast", "cohere/rerank-v5.0-pro", "voyage/rerank-2.5", "voyage/rerank-2.5-lite",
    ]);
    fixtures.proxyAwareFetch.mockResolvedValue(Response.json(voyageResponse));
    const inference = await POST(rerankRequest({ model: "voyage/rerank-2.5-lite", query, documents }));
    expect(inference.status).toBe(200);
    expect(fixtures.getProviderCredentials).toHaveBeenCalledWith("voyage-ai", null, "rerank-2.5-lite");

    const chat = await getChatModels(new Request("http://localhost/v1/models"));
    expect(chat.status).toBe(200);
    const { data: chatData } = await chat.json();
    const chatIds = chatData.map(({ id }) => id);
    expect(chatIds).toContain("cohere/command-a-03-2025");
    expect(chatIds.some((id) => id.includes("/rerank-"))).toBe(false);
  });

  it("uses the same model allowlist for discovery", async () => {
    const response = await getRerankModels("cohere-only");
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data.map(({ id }) => id)).toEqual([cohereModel]);
  });
});
