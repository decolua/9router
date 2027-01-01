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

import { OPTIONS, POST } from "@/app/api/v1/ocr/route.js";

const url = "http://localhost/v1/ocr";
const defaultModel = "mistral-ocr-latest";
const snapshot = "mistral-ocr-4-1";
const document = { document_url: "https://example.com/report.pdf?signature=unchanged", document_name: "report.pdf" };
const result = {
  model: snapshot,
  pages: [{ index: 0, markdown: "# Page 1", images: [], blocks: [{ type: "title" }] }],
  document_annotation: '{"title":"Page 1"}', usage_info: { pages_processed: 1 },
};

function send(value, headers = { authorization: "Bearer gateway-key" }) {
  return POST(new Request(url, { method: "POST", headers, body: JSON.stringify(value) }));
}

beforeEach(() => {
  vi.resetAllMocks();
  settings.mockResolvedValue({ requireApiKey: false });
  credentials.mockResolvedValue({ apiKey: "provider-secret", providerSpecificData: {} });
  validate.mockResolvedValue(true);
  fetchUpstream.mockImplementation(async () => Response.json(result, { headers: { "x-request-id": "fixture-id" } }));
});

describe("POST /v1/ocr", () => {
  it("preserves native extraction options and response while supplying the default model", async () => {
    const input = { model: null, document, pages: "0,2-4", include_blocks: true, include_image_base64: true,
      document_annotation_format: { type: "json_schema", json_schema: { name: "invoice", schema_definition: { type: "object" } } } };
    const response = await send(input, { authorization: "Bearer gateway-key", cookie: "secret=client" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(result);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-request-id")).toBe("fixture-id");
    expect(credentials).toHaveBeenCalledWith("mistral", null, defaultModel);
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
    const [target, init] = fetchUpstream.mock.calls[0];
    expect(target).toBe("https://api.mistral.ai/v1/ocr");
    expect(init).toMatchObject({ method: "POST", redirect: "error", headers: {
      Authorization: "Bearer provider-secret", "Content-Type": "application/json",
    } });
    expect(Object.keys(init.headers)).toHaveLength(2);
    expect(JSON.parse(init.body)).toEqual({ ...input, model: defaultModel });
  });

  it.each([
    { type: "document_url", document_url: "data:application/pdf;base64,AAAA" },
    { type: "image_url", image_url: "data:image/png;base64,AAAA" },
    { type: "image_url", image_url: { url: "https://example.com/image.jpg", detail: "high" } },
  ])("forwards supported native document input (%j)", async (input) => {
    expect((await send({ model: `mistral/${snapshot}`, document: input })).status).toBe(200);
    expect(JSON.parse(fetchUpstream.mock.calls[0][1].body)).toEqual({ model: snapshot, document: input });
  });

  it.each([
    null, {}, { document: [] }, { document: { type: "file", file_id: "provider-shared-id" } },
    { document: { ...document, file_id: "ambiguous" } },
    { document: { ...document, image_url: "https://example.com/image.jpg" } },
    { document: { type: "image_url", image_url: "file:///private.png" } },
    { document: { type: "document_url", image_url: "https://example.com/image.jpg" } },
    { document, model: "mistral/mistral-large-latest" },
  ])("rejects unsafe or invalid requests (%j) before credential lookup", async (value) => {
    expect((await send(value)).status).toBe(400);
    expect(credentials).not.toHaveBeenCalled();
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("requires a gateway key when configured and applies the per-model allow list", async () => {
    settings.mockResolvedValue({ requireApiKey: true });
    validate.mockResolvedValueOnce(false);
    expect((await send({ document }, {})).status).toBe(401);
    lookup.mockResolvedValue({ id: "fixture", access: { restricted: true, allow: [`mistral/${snapshot}`] } });
    expect((await send({ document })).status).toBe(403);
    expect(credentials).not.toHaveBeenCalled();
    expect(fetchUpstream).not.toHaveBeenCalled();
    expect((await send({ model: `mistral/${snapshot}`, document })).status).toBe(200);
  });

  it.each([
    [{ expiresAt: "2000-01-01T00:00:00.000Z" }, 401, "key_expired"],
    [{ limit: { type: "tokens", value: 10, reset: "never" } }, 429, "quota_exceeded"],
  ])("denies expired or exhausted unrestricted keys before credential lookup", async (limits, status, code) => {
    lookup.mockResolvedValue({ id: "fixture", key: "gateway-key", isActive: true, ...limits });
    const response = await send({ document });
    expect(response.status).toBe(status);
    expect((await response.json()).error.code).toBe(code);
    expect(credentials).not.toHaveBeenCalled();
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("uses configured proxy routing and exposes only safe upstream error data", async () => {
    credentials.mockResolvedValue({ apiKey: "provider-secret", providerSpecificData: { connectionProxyPoolId: "pool-1", strictProxy: true } });
    fetchUpstream.mockResolvedValueOnce(new Response("sensitive diagnostics", { status: 429, headers: { "retry-after": "15" } }));
    const response = await send({ document });
    expect(fetchUpstream.mock.calls[0][2]).toMatchObject({ strictProxy: true, proxyPoolId: "pool-1" });
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("15");
    expect(await response.text()).not.toContain("sensitive diagnostics");
    fetchUpstream.mockResolvedValueOnce(new Response("upstream proxy page", { headers: { "content-type": "text/html" } }));
    expect((await send({ document })).status).toBe(502);
  });

  it("serves a POST preflight", () => {
    expect(OPTIONS().headers.get("access-control-allow-methods")).toBe("POST, OPTIONS");
  });
});
