import { beforeEach, describe, expect, it, vi } from "vitest";

const { settings, lookup, credentials, validate, fetchUpstream } = vi.hoisted(() => ({
  settings: vi.fn(), lookup: vi.fn(), credentials: vi.fn(), validate: vi.fn(), fetchUpstream: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({ getSettings: settings }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({
  getApiKeyByKey: lookup,
  getApiKeyPeriodUsage: async () => ({ tokens: 10 }),
}));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [] }));
vi.mock("@/sse/services/model.js", () => ({
  async getModelInfo(id) {
    const [provider, model] = id.split("/");
    return { provider, model };
  },
}));
vi.mock("@/sse/services/auth.js", () => ({ getProviderCredentials: credentials, isValidApiKey: validate }));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: fetchUpstream }));

import { POST, OPTIONS } from "@/app/api/v1/moderations/route.js";

const url = "http://localhost/v1/moderations";
const defaultModel = "omni-moderation-latest";
const snapshot = "omni-moderation-2024-09-26";
const upstreamResult = {
  id: "modr-fixture",
  model: defaultModel,
  results: [{ flagged: false, categories: { violence: false }, category_scores: { violence: 0.02 },
    category_applied_input_types: { violence: ["text", "image"] } }],
};

function send(value, headers = { authorization: "Bearer gateway-key" }) {
  return POST(new Request(url, { method: "POST", headers, body: JSON.stringify(value) }));
}

beforeEach(() => {
  vi.resetAllMocks();
  settings.mockResolvedValue({ requireApiKey: false });
  credentials.mockResolvedValue({ apiKey: "provider-secret", providerSpecificData: {} });
  validate.mockResolvedValue(true);
  fetchUpstream.mockImplementation(async () => Response.json(upstreamResult, { headers: { "x-request-id": "fixture-id" } }));
});

describe("POST /v1/moderations", () => {
  it("uses the default model, forwards only provider auth, and preserves the response shape", async () => {
    const response = await send({ input: "A sample" }, {
      authorization: "Bearer gateway-key", cookie: "secret=client", "x-custom": "not-forwarded",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(upstreamResult);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-request-id")).toBe("fixture-id");
    expect(credentials).toHaveBeenCalledWith("openai", null, defaultModel);
    const [target, init] = fetchUpstream.mock.calls[0];
    expect(target).toBe("https://api.openai.com/v1/moderations");
    expect(init).toMatchObject({ method: "POST", redirect: "error", headers: {
      Authorization: "Bearer provider-secret", "Content-Type": "application/json",
    } });
    expect(Object.keys(init.headers)).toHaveLength(2);
    expect(JSON.parse(init.body)).toEqual({ model: defaultModel, input: "A sample" });
  });

  it.each([
    [["first", "second"]],
    [[{ type: "text", text: "caption" }, { type: "image_url", image_url: { url: "https://example.com/image.jpg" } }]],
    [[{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }]],
  ])("forwards supported input (%j) with the prefix removed from the model", async (input) => {
    expect((await send({ model: `openai/${snapshot}`, input })).status).toBe(200);
    expect(JSON.parse(fetchUpstream.mock.calls[0][1].body)).toEqual({ model: snapshot, input });
  });

  it.each([
    null, {}, { input: [] }, { input: ["text", { type: "text", text: "mixed" }] },
    { input: [{ type: "image_url", image_url: { url: "file:///secret" } }] },
    { input: "text", model: [] }, { input: "text", model: "openai/gpt-4.1" },
    { input: "text", model: "another-provider/omni-moderation-latest" },
  ])("rejects invalid input or model (%j) before credential lookup", async (value) => {
    expect((await send(value)).status).toBe(400);
    expect(credentials).not.toHaveBeenCalled();
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("honors the gateway authentication setting and accepts alternate key headers", async () => {
    settings.mockResolvedValue({ requireApiKey: true });
    validate.mockResolvedValueOnce(false);
    expect((await send({ input: "text" }, {})).status).toBe(401);
    expect(credentials).not.toHaveBeenCalled();
    expect((await send({ input: "text" }, { "x-api-key": "fixture" })).status).toBe(200);
    expect(validate).toHaveBeenLastCalledWith("fixture");
  });

  it("enforces the real model allow list before credential lookup", async () => {
    lookup.mockResolvedValue({ id: "fixture", access: { restricted: true, allow: [`openai/${snapshot}`] } });
    expect((await send({ input: "text" })).status).toBe(403);
    expect(credentials).not.toHaveBeenCalled();
    expect(fetchUpstream).not.toHaveBeenCalled();
    expect((await send({ model: `openai/${snapshot}`, input: "text" })).status).toBe(200);
  });

  it.each([
    [{ expiresAt: "2000-01-01T00:00:00.000Z" }, 401, "key_expired"],
    [{ limit: { type: "tokens", value: 10, reset: "never" } }, 429, "quota_exceeded"],
  ])("denies expired or exhausted unrestricted keys before credential lookup", async (limits, status, code) => {
    lookup.mockResolvedValue({ id: "fixture", key: "gateway-key", isActive: true, ...limits });
    const response = await send({ input: "text" });
    expect(response.status).toBe(status);
    expect((await response.json()).error.code).toBe(code);
    expect(credentials).not.toHaveBeenCalled();
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("reports missing credentials or a rate-limited pool", async () => {
    credentials.mockResolvedValueOnce(null).mockResolvedValueOnce({ allRateLimited: true,
      retryAfter: new Date(Date.now() + 60_000).toISOString(), retryAfterHuman: "retry in a minute" });
    expect((await send({ input: "text" })).status).toBe(503);
    const response = await send({ input: "text" });
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("uses the configured proxy policy and returns a sanitized upstream error", async () => {
    credentials.mockResolvedValue({ apiKey: "provider-secret", providerSpecificData: { connectionProxyPoolId: "pool-1", strictProxy: true } });
    fetchUpstream.mockResolvedValue(new Response("sensitive diagnostics", { status: 429, headers: { "retry-after": "15" } }));
    const response = await send({ input: "text" });
    expect(fetchUpstream.mock.calls[0][2]).toMatchObject({ strictProxy: true, proxyPoolId: "pool-1" });
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("15");
    expect(await response.text()).not.toContain("sensitive diagnostics");
    fetchUpstream.mockRejectedValue(new Error("secret proxy failure"));
    const fault = await send({ input: "text" });
    expect(fault.status).toBe(502);
    expect(await fault.text()).not.toContain("secret proxy failure");
  });

  it("rejects malformed JSON and does not expose a successful non-JSON upstream response", async () => {
    const invalid = await POST(new Request(url, { method: "POST", body: "{" }));
    expect(invalid.status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();
    fetchUpstream.mockResolvedValue(new Response("upstream proxy page", { headers: { "content-type": "text/html" } }));
    const response = await send({ input: "text" });
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("upstream proxy page");
  });

  it("serves a POST preflight", () => {
    expect(OPTIONS().headers.get("access-control-allow-methods")).toBe("POST, OPTIONS");
  });
});
