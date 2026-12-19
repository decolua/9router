import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import REGISTRY from "../../open-sse/providers/registry/index.js";
import nodehelix from "../../open-sse/providers/registry/nodehelix.js";
import { PROVIDERS, PROVIDER_MODELS } from "../../open-sse/providers/index.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getDefaultModel, getModelSupportedFormats } from "../../open-sse/config/providerModels.js";
import { resolveTransport } from "../../open-sse/services/provider.js";
import { parseModel, resolveProviderAlias } from "../../open-sse/services/model.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const mocks = vi.hoisted(() => ({
  getProviderConnectionById: vi.fn(),
  getProviderConnectionByIdFromModels: vi.fn(),
  updateProviderConnection: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  testProxyUrl: vi.fn(),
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
  getProviderConnectionById: mocks.getProviderConnectionByIdFromModels,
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

const originalFetch = global.fetch;
const { POST: validateProvider } = await import("../../src/app/api/providers/validate/route.js");
const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/testUtils.js");
const { GET: listProviderModels } = await import("../../src/app/api/providers/[id]/models/route.js");

const makeJsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json" },
});

describe("NodeHelix provider", () => {
  const entry = REGISTRY.find((e) => e.id === "nodehelix");

  it("is registered as an apikey provider with nh alias and display metadata", () => {
    expect(entry).toBeDefined();
    expect(entry.category).toBe("apikey");
    expect(entry.authType).toBe("apikey");
    expect(entry.authModes).toEqual(["apikey"]);
    expect(entry.alias).toBe("nodehelix");
    expect(entry.aliases).toContain("nh");
    expect(entry.uiAlias).toBe("nh");
    expect(entry.display).toMatchObject({
      name: "NodeHelix",
      color: "#0D9488",
      textIcon: "NH",
      website: "https://nodehelix.io",
      notice: {
        apiKeyUrl: "https://nodehelix.io/dashboard/ai",
      },
    });
    expect(existsSync(join(REPO_ROOT, "public", "providers", "nodehelix.png"))).toBe(true);
  });

  it("targets nodehelix.io on OpenAI Chat Completions and Anthropic Messages lanes", () => {
    expect(PROVIDERS.nodehelix.format).toBe("openai");
    expect(PROVIDERS.nodehelix.baseUrl).toBe("https://nodehelix.io/api/v1/chat/completions");
    expect(PROVIDERS.nodehelix.transports.map((t) => t.format)).toEqual(["openai", "claude"]);

    const openaiTransport = resolveTransport("nodehelix", "openai");
    expect(openaiTransport.baseUrl).toBe("https://nodehelix.io/api/v1/chat/completions");
    expect(openaiTransport.auth).toMatchObject({
      combined: true,
      header: "Authorization",
      scheme: "bearer",
    });

    const claudeTransport = resolveTransport("nodehelix", "claude");
    expect(claudeTransport.baseUrl).toBe("https://nodehelix.io/api/v1/messages");
    expect(claudeTransport.auth).toMatchObject({
      combined: true,
      header: "Authorization",
      scheme: "bearer",
      anthropicVersion: true,
    });
  });

  it("builds URLs and headers via DefaultExecutor for both lanes", () => {
    const executor = getExecutor("nodehelix");
    expect(executor).toBeInstanceOf(DefaultExecutor);

    const openaiCreds = { apiKey: "nh_sk_test", runtimeTransport: resolveTransport("nodehelix", "openai") };
    expect(executor.buildUrl("deepseek-v4.1-flash", true, 0, openaiCreds))
      .toBe("https://nodehelix.io/api/v1/chat/completions");
    expect(executor.buildHeaders(openaiCreds, true)).toMatchObject({
      Authorization: "Bearer nh_sk_test",
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    });

    const claudeCreds = { apiKey: "nh_sk_test", runtimeTransport: resolveTransport("nodehelix", "claude") };
    expect(executor.buildUrl("deepseek-v4-pro", true, 0, claudeCreds))
      .toBe("https://nodehelix.io/api/v1/messages");
    expect(executor.buildHeaders(claudeCreds, true)).toMatchObject({
      Authorization: "Bearer nh_sk_test",
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    });
  });

  it("seeds the 12 active chat LLM models without duplicates or media models", () => {
    const ids = nodehelix.models.map((m) => m.id);
    expect(ids).toHaveLength(12);
    expect(new Set(ids).size).toBe(ids.length);
    expect(PROVIDER_MODELS.nodehelix.length).toBe(ids.length);
    expect(getDefaultModel("nodehelix")).toBe("deepseek-v4.1-flash");
    expect(ids).toEqual([
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-economy",
      "deepseek-v4-pro",
      "deepseek-v4-flash",
      "glm-5.4",
      "glm-5.3-flash",
      "glm-5.2",
      "seed-2.1-turbo",
      "seed-2.0-pro",
      "seed-2.0-lite",
      "seed-2.0-mini",
      "seed-2.0-code",
    ]);
    for (const id of ids) {
      expect(id).not.toMatch(/^(seedance|seedream)-/i);
    }
    expect(nodehelix.passthroughModels).toBe(true);
  });

  it("leaves lane selection open and resolves thinkingFormat per model family", () => {
    expect(getModelSupportedFormats("nodehelix", "deepseek-v4.1-flash")).toBeFalsy();
    expect(PROVIDERS.nodehelix.thinkingFormat).toBeUndefined();
    expect(nodehelix.transports.every((t) => t.thinkingFormat === undefined)).toBe(true);
    expect(getCapabilitiesForModel("nodehelix", "deepseek-v4.1-flash").thinkingFormat).toBe("deepseek");
    expect(getCapabilitiesForModel("nodehelix", "glm-5.4").thinkingFormat).toBe("zai");
  });

  it("routes nodehelix and nh aliases cleanly", () => {
    expect(resolveProviderAlias("nodehelix")).toBe("nodehelix");
    expect(resolveProviderAlias("nh")).toBe("nodehelix");
    expect(parseModel("nh/deepseek-v4.1-flash")).toEqual({
      provider: "nodehelix",
      model: "deepseek-v4.1-flash",
      isAlias: false,
      providerAlias: "nh",
    });
    expect(parseModel("nodehelix/glm-5.4")).toEqual({
      provider: "nodehelix",
      model: "glm-5.4",
      isAlias: false,
      providerAlias: "nodehelix",
    });
  });

  it("keeps every registry id unique", () => {
    const ids = REGISTRY.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("NodeHelix route wiring (/validate, /test, /models)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = vi.fn();
    mocks.resolveConnectionProxyConfig.mockResolvedValue({});
    mocks.testProxyUrl.mockResolvedValue({ ok: true });
    mocks.updateProviderConnection.mockResolvedValue(undefined);
    const conn = {
      id: "nodehelix-conn",
      provider: "nodehelix",
      authType: "apikey",
      apiKey: "nh_sk_test",
      providerSpecificData: {},
    };
    mocks.getProviderConnectionById.mockResolvedValue(conn);
    mocks.getProviderConnectionByIdFromModels.mockResolvedValue(conn);
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it("validates API keys via authenticated POST /chat/completions instead of public /models", async () => {
    global.fetch.mockResolvedValueOnce(makeJsonResponse({ id: "chatcmpl-1" }, 200));

    const req = new Request("http://localhost/api/providers/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "nodehelix", apiKey: "nh_sk_test" }),
    });
    const res = await validateProvider(req);
    expect(await res.json()).toEqual({ valid: true, error: null });

    const [url, options] = global.fetch.mock.calls[0];
    expect(url).toBe("https://nodehelix.io/api/v1/chat/completions");
    expect(options.method).toBe("POST");
    expect(options.headers).toMatchObject({
      Authorization: "Bearer nh_sk_test",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(options.body)).toMatchObject({
      model: "deepseek-v4.1-flash",
      max_tokens: 1,
      stream: false,
    });

    global.fetch.mockResolvedValueOnce(makeJsonResponse({ detail: "Invalid credentials" }, 401));
    const badRes = await validateProvider(new Request("http://localhost/api/providers/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "nodehelix", apiKey: "nh_sk_invalid" }),
    }));
    expect(await badRes.json()).toEqual({ valid: false, error: "Invalid API key" });
  });

  it("tests saved connections via authenticated POST /chat/completions", async () => {
    global.fetch.mockResolvedValueOnce(makeJsonResponse({ id: "chatcmpl-1" }, 200));
    const okResult = await testSingleConnection("nodehelix-conn");
    expect(okResult.valid).toBe(true);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith(
      "nodehelix-conn",
      expect.objectContaining({ testStatus: "active", lastError: null }),
    );

    global.fetch.mockResolvedValueOnce(makeJsonResponse({ detail: "Invalid credentials" }, 401));
    const failResult = await testSingleConnection("nodehelix-conn");
    expect(failResult.valid).toBe(false);
    expect(failResult.error).toBe("Invalid API key");
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith(
      "nodehelix-conn",
      expect.objectContaining({ testStatus: "error", lastError: "Invalid API key" }),
    );
  });

  it("lists chat models from /api/v1/models while filtering out image and video models", async () => {
    global.fetch.mockResolvedValueOnce(makeJsonResponse({
      object: "list",
      data: [
        { id: "deepseek-v4.1-flash", object: "model" },
        { id: "glm-5.4", object: "model" },
        { id: "seed-2.0-code", object: "model" },
        { id: "seedream-5.5", object: "model" },
        { id: "seedance-2.5", object: "model" },
      ],
    }));

    const res = await listProviderModels(
      new Request("http://localhost/api/providers/nodehelix-conn/models"),
      { params: Promise.resolve({ id: "nodehelix-conn" }) },
    );
    const payload = await res.json();

    expect(global.fetch).toHaveBeenCalledWith(
      "https://nodehelix.io/api/v1/models",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({ Authorization: "Bearer nh_sk_test" }),
      }),
    );
    expect(payload.provider).toBe("nodehelix");
    expect(payload.models.map((m) => m.id)).toEqual([
      "deepseek-v4.1-flash",
      "glm-5.4",
      "seed-2.0-code",
    ]);
  });
});
