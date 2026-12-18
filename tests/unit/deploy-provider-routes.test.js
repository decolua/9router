import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { APIKEY_PROVIDERS } from "../../src/shared/constants/providers.js";
import { parseModel } from "../../open-sse/services/model.js";

const mocks = vi.hoisted(() => ({
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  testProxyUrl: vi.fn(),
  proxyAwareFetch: vi.fn(),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json(body, init = {}) {
      return new Response(JSON.stringify(body), {
        status: init.status || 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  },
}));

vi.mock("@/models", () => ({
  getProviderNodeById: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: mocks.getProviderConnectionById,
  updateProviderConnection: mocks.updateProviderConnection,
}));

vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
}));

vi.mock("@/lib/network/proxyTest", () => ({
  testProxyUrl: mocks.testProxyUrl,
}));

vi.mock("open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: mocks.proxyAwareFetch,
}));

const originalFetch = global.fetch;
const { POST: validateProvider } = await import("../../src/app/api/providers/validate/route.js");
const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/testUtils.js");
const { GET: listSuggestedModels } = await import("../../src/app/api/providers/suggested-models/route.js");

const SECRET_KEY = "deploy-secret-key-do-not-expose";
const CONNECTION_ID = "deploy-connection";
const CHAT_URL = "https://api.deploy.com/api/v1/chat/completions";
const MODELS_URL = "https://api.deploy.com/api/v1/models";
const VALIDATION_MODEL = "deepseek-ai/deepseek-v4.1-flash-1214";

const makeResponse = (status) => new Response(
  status === 204 ? null : JSON.stringify({ error: { message: `Upstream echoed ${SECRET_KEY}` } }),
  { status, headers: { "Content-Type": "application/json" } },
);

const makeValidationRequest = () => new Request("http://localhost/api/providers/validate", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ provider: "deploy", apiKey: SECRET_KEY }),
});

function expectChatProbe(fetchMock) {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, options] = fetchMock.mock.calls[0];
  expect(url).toBe(CHAT_URL);
  expect(url).not.toContain(SECRET_KEY);
  expect(options).toMatchObject({
    method: "POST",
    headers: {
      Authorization: `Bearer ${SECRET_KEY}`,
      "Content-Type": "application/json",
    },
    signal: expect.any(AbortSignal),
  });
  const body = JSON.parse(options.body);
  expect(body).toMatchObject({
    model: VALIDATION_MODEL,
    messages: [{ role: "user", content: expect.any(String) }],
    max_completion_tokens: 1,
    reasoning_effort: "none",
    stream: false,
  });
  expect(body).not.toHaveProperty("max_tokens");
  expect(options.body).not.toContain(SECRET_KEY);
}

const failureCases = [
  [300, "Unable to verify API key (Deploy returned 300)"],
  [400, "Unable to verify API key (Deploy returned 400)"],
  [401, "Invalid or inactive Deploy Secret Key"],
  [402, "Unable to verify API key (Deploy returned 402)"],
  [403, "Invalid or inactive Deploy Secret Key"],
  [404, "Unable to verify API key (Deploy returned 404)"],
  [405, "Deploy organization is paused; check your account balance or contact Deploy support"],
  [429, "Unable to verify API key (Deploy returned 429)"],
  [500, "Unable to verify API key (Deploy returned 500)"],
  [503, "Unable to verify API key (Deploy returned 503)"],
];

describe("Deploy route wiring (Secret Key)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = vi.fn();
    mocks.resolveConnectionProxyConfig.mockResolvedValue({});
    mocks.testProxyUrl.mockResolvedValue({ ok: true });
    mocks.updateProviderConnection.mockResolvedValue(undefined);
    mocks.getProviderConnectionById.mockResolvedValue({
      id: CONNECTION_ID,
      provider: "deploy",
      authType: "apikey",
      apiKey: SECRET_KEY,
      providerSpecificData: {},
    });
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it.each([200, 201, 204, 299])("validates a new key through chat on HTTP %s, not the public catalog", async (status) => {
    global.fetch.mockResolvedValue(makeResponse(status));

    const response = await validateProvider(makeValidationRequest());

    expect(await response.json()).toEqual({ valid: true, error: null });
    expectChatProbe(global.fetch);
  });

  it.each(failureCases)("rejects a new key on HTTP %s without exposing upstream text or the Secret Key", async (status, error) => {
    global.fetch.mockResolvedValue(makeResponse(status));

    const response = await validateProvider(makeValidationRequest());
    const payload = await response.json();

    expect(payload).toEqual({ valid: false, error });
    expect(JSON.stringify(payload)).not.toContain(SECRET_KEY);
    expect(JSON.stringify(payload)).not.toContain("Upstream echoed");
    expectChatProbe(global.fetch);
  });

  it.each([200, 201, 204, 299])("uses the same authenticated probe for saved keys on HTTP %s", async (status) => {
    global.fetch.mockResolvedValue(makeResponse(status));

    const result = await testSingleConnection(CONNECTION_ID);

    expect(result).toMatchObject({ valid: true, error: null });
    expectChatProbe(global.fetch);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith(
      CONNECTION_ID,
      expect.objectContaining({ testStatus: "active", lastError: null, lastErrorAt: null }),
    );
  });

  it.each(failureCases)("marks saved keys errored on HTTP %s without persisting upstream secrets", async (status, error) => {
    global.fetch.mockResolvedValue(makeResponse(status));

    const result = await testSingleConnection(CONNECTION_ID);

    expect(result).toMatchObject({ valid: false, error });
    expectChatProbe(global.fetch);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith(
      CONNECTION_ID,
      expect.objectContaining({ testStatus: "error", lastError: error, lastErrorAt: expect.any(String) }),
    );
    expect(JSON.stringify(result)).not.toContain(SECRET_KEY);
    expect(JSON.stringify(mocks.updateProviderConnection.mock.calls)).not.toContain(SECRET_KEY);
    expect(JSON.stringify(mocks.updateProviderConnection.mock.calls)).not.toContain("Upstream echoed");
  });

  it("honors the configured connection proxy for saved-key probes", async () => {
    const proxyConfig = {
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:8080",
      connectionNoProxy: "localhost",
    };
    mocks.resolveConnectionProxyConfig.mockResolvedValue(proxyConfig);
    mocks.proxyAwareFetch.mockResolvedValue(makeResponse(200));

    const result = await testSingleConnection(CONNECTION_ID);

    expect(result).toMatchObject({ valid: true, error: null });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mocks.testProxyUrl).toHaveBeenCalledWith({ proxyUrl: proxyConfig.connectionProxyUrl });
    expectChatProbe(mocks.proxyAwareFetch);
    expect(mocks.proxyAwareFetch.mock.calls[0][2]).toEqual(proxyConfig);
  });

  it.each(["http://127.0.0.1/private", "https://untrusted.invalid/models", `${MODELS_URL}?target=private`])("rejects unregistered public catalogue URL %s", async (url) => {
    const params = new URLSearchParams({ url, type: "openai" });
    const response = await listSuggestedModels(new Request(`http://localhost/api/providers/suggested-models?${params}`));
    expect(response.status).toBe(400);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("discovers models from the public catalog without sending the Secret Key", async () => {
    const fetcher = APIKEY_PROVIDERS.deploy.modelsFetcher;
    expect(fetcher).toEqual({ url: MODELS_URL, type: "openai" });
    global.fetch.mockResolvedValue(new Response(JSON.stringify({
      data: [
        { id: VALIDATION_MODEL, name: "DeepSeek V4.1 Flash 1214" },
        { id: "zai-org/glm-5.3-flash", name: "GLM 5.3 Flash" },
      ],
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    const params = new URLSearchParams(fetcher);

    const response = await listSuggestedModels(
      new Request(`http://localhost/api/providers/suggested-models?${params}`),
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.data).toEqual([
      expect.objectContaining({ id: VALIDATION_MODEL, name: "DeepSeek V4.1 Flash 1214" }),
      expect.objectContaining({ id: "zai-org/glm-5.3-flash", name: "GLM 5.3 Flash" }),
    ]);
    expect(global.fetch).toHaveBeenCalledExactlyOnceWith(MODELS_URL, expect.objectContaining({ redirect: "error", signal: expect.any(AbortSignal) }));
    expect(JSON.stringify(global.fetch.mock.calls)).not.toContain(SECRET_KEY);
    expect(parseModel(`deploy/${payload.data[0].id}`)).toMatchObject({
      provider: "deploy",
      model: VALIDATION_MODEL,
    });
  });
});
