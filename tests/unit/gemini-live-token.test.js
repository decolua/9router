import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { byId, byKey, getAccess, checkModel, getConnection, getSettings, resolveProxy } = vi.hoisted(() => ({
  byId: vi.fn(), byKey: vi.fn(), getAccess: vi.fn(), checkModel: vi.fn(),
  getConnection: vi.fn(), getSettings: vi.fn(), resolveProxy: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getApiKeyById: byId, getApiKeyByKey: byKey, getProviderConnectionById: getConnection, getSettings,
}));
vi.mock("@/lib/network/connectionProxy.js", () => ({ resolveConnectionProxyConfig: resolveProxy }));
vi.mock("@/sse/services/realtimeAccess.js", async (original) => ({
  ...await original(), getRealtimeProviderAccess: getAccess,
}));
vi.mock("@/sse/services/keyAccess.js", async (original) => ({
  ...await original(), enforceKeyAccessResolved: checkModel,
}));

import { POST } from "@/app/api/v1beta/auth_tokens/route.js";
import { getGeminiLiveToken, registerGeminiLiveToken } from "@/sse/services/geminiLiveTokens.js";

const now = Date.parse("2026-12-08T12:00:00Z");
const model = "gemini-4-live";
const config = { bidiGenerateContentSetup: { model: `models/${model}` } };
const gatewayKey = { id: "gateway-key-id", isActive: true, name: "Fixture" };
const fetchUpstream = vi.fn();

function tokenRequest(value = config) {
  return new Request("http://localhost/v1beta/auth_tokens", {
    method: "POST",
    headers: { authorization: "Bearer gateway-key", "content-type": "application/json" },
    body: JSON.stringify(value),
  });
}

function liveRequest(token, headers) {
  const url = new URL("http://localhost/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained");
  if (token) url.searchParams.set("access_token", token);
  return new Request(url, { headers });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  vi.stubGlobal("fetch", fetchUpstream);
  for (const variable of ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) vi.stubEnv(variable, undefined);
  byKey.mockResolvedValue(gatewayKey);
  byId.mockResolvedValue(gatewayKey);
  getAccess.mockResolvedValue({ apiKey: "provider-key", connectionId: "gemini-test" });
  getConnection.mockResolvedValue({ provider: "gemini", isActive: true, apiKey: "provider-key" });
  getSettings.mockResolvedValue({});
  resolveProxy.mockResolvedValue({});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  globalThis[Symbol.for("9router.geminiLiveTokens")]?.clear();
});

describe("POST /v1beta/auth_tokens", () => {
  it("creates a model-locked token with the Gemini connection and exposes only its name", async () => {
    fetchUpstream.mockResolvedValueOnce(Response.json({ name: "auth_tokens/fixture1", source: "provider-only" }));
    const request = tokenRequest({
      bidi_generate_content_setup: { model, generationConfig: { responseModalities: ["AUDIO"] } },
      field_mask: "generationConfig.responseModalities", uses: 2,
    });
    const response = await POST(request);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ name: "auth_tokens/fixture1" });
    expect(getAccess).toHaveBeenCalledWith(request, "gemini", model);
    const [url, options] = fetchUpstream.mock.calls[0];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/auth_tokens");
    expect(options).toMatchObject({ method: "POST", redirect: "error", headers: { "x-goog-api-key": "provider-key" } });
    expect(options.headers.authorization).toBeUndefined();
    expect(JSON.parse(options.body)).toEqual({
      bidiGenerateContentSetup: { model: `models/${model}`, generationConfig: { responseModalities: ["AUDIO"] } },
      fieldMask: "model,generationConfig.responseModalities", uses: 2,
      expireTime: "2026-12-08T12:30:00.000Z", newSessionExpireTime: "2026-12-08T12:01:00.000Z",
    });
    await expect(getGeminiLiveToken(liveRequest("auth_tokens/fixture1"))).resolves.toEqual({ token: "auth_tokens/fixture1", model });
  });

  it("keeps full setup locking through an empty mask", async () => {
    fetchUpstream.mockResolvedValueOnce(Response.json({ name: "authTokens/fixture2" }));
    const response = await POST(tokenRequest({ ...config, fieldMask: "", expireTime: "2026-12-08T12:00:30.000Z" }));
    expect(response.status).toBe(200);
    const [, options] = fetchUpstream.mock.calls[0];
    expect(JSON.parse(options.body)).toMatchObject({ fieldMask: "", newSessionExpireTime: "2026-12-08T12:00:30.000Z" });
    await expect(getGeminiLiveToken(liveRequest(null, { authorization: "Token authTokens/fixture2" })))
      .resolves.toEqual({ token: "authTokens/fixture2", model });
  });

  it("rejects unauthenticated, disabled, or disallowed requests before contacting Gemini", async () => {
    byKey.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...gatewayKey, isActive: false });
    expect((await POST(tokenRequest())).status).toBe(401);
    expect((await POST(tokenRequest())).status).toBe(401);
    expect(getAccess).not.toHaveBeenCalled();
    getAccess.mockResolvedValueOnce({ status: 403 }).mockResolvedValueOnce({ status: 503 });
    expect((await POST(tokenRequest())).status).toBe(403);
    expect((await POST(tokenRequest())).status).toBe(503);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it.each([
    null, {}, { bidiGenerateContentSetup: { model: "models/gemini/gemini-4-live" } },
    { ...config, bidi_generate_content_setup: { model: "gemini-3.8-live" } },
    { ...config, fieldMask: ["model"] }, { ...config, fieldMask: "*" },
    { ...config, expireTime: "2026-12-08T11:59:59Z" }, { ...config, uses: -1 },
    { ...config, newSessionExpireTime: "2026-12-08T13:00:00Z" },
  ])("rejects an invalid or ambiguous token request (%j)", async (value) => {
    expect((await POST(tokenRequest(value))).status).toBe(400);
    expect(getAccess).not.toHaveBeenCalled();
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("does not return upstream diagnostics or malformed tokens", async () => {
    fetchUpstream.mockResolvedValueOnce(new Response("sensitive upstream message with provider-key", { status: 403 }));
    fetchUpstream.mockResolvedValueOnce(Response.json({ name: "malformed token" }));
    const rejected = await POST(tokenRequest());
    expect(rejected.status).toBe(403);
    expect(await rejected.text()).not.toContain("provider-key");
    expect((await POST(tokenRequest())).status).toBe(502);
  });
});

describe("constrained Gemini Live upgrades", () => {
  it("accepts only locally minted, unexpired tokens with an active allowed gateway key", async () => {
    const token = "auth_tokens/fixture3";
    const request = liveRequest(token);
    expect(registerGeminiLiveToken(token, { keyId: gatewayKey.id, connectionId: "gemini-test", model, expiresAt: now + 60_000 })).toBe(true);
    await expect(getGeminiLiveToken(request)).resolves.toEqual({ token, model });
    await expect(getGeminiLiveToken(liveRequest("auth_tokens/unknown"))).resolves.toBeNull();
    await expect(getGeminiLiveToken(liveRequest(token, { authorization: `Token ${token}` }))).resolves.toBeNull();
    expect(byId).toHaveBeenLastCalledWith(gatewayKey.id);

    byId.mockResolvedValueOnce({ ...gatewayKey, isActive: false });
    await expect(getGeminiLiveToken(request)).resolves.toBeNull();
    const restricted = { ...gatewayKey, access: { restricted: true, allow: [] } };
    byId.mockResolvedValueOnce(restricted);
    checkModel.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(getGeminiLiveToken(request)).resolves.toBeNull();
    expect(checkModel).toHaveBeenLastCalledWith({ keyName: gatewayKey.name, restricted: true, allow: [] }, model, "gemini", model);

    vi.setSystemTime(now + 60_000);
    await expect(getGeminiLiveToken(request)).resolves.toBeNull();
  });

  it("revalidates the original Gemini connection and egress policy before a local upgrade", async () => {
    const token = "auth_tokens/fixture4";
    expect(registerGeminiLiveToken(token, { keyId: gatewayKey.id, connectionId: "gemini-original", model, expiresAt: now + 60_000 })).toBe(true);
    const request = liveRequest(token);
    getSettings.mockResolvedValueOnce({ outboundProxyEnabled: true });
    await expect(getGeminiLiveToken(request)).resolves.toBeNull();
    expect(getConnection).not.toHaveBeenCalled();

    getConnection.mockResolvedValueOnce({ provider: "gemini", isActive: false, apiKey: "provider-key" });
    await expect(getGeminiLiveToken(request)).resolves.toBeNull();
    expect(getConnection).toHaveBeenLastCalledWith("gemini-original");
    resolveProxy.mockResolvedValueOnce({ proxyPoolId: "new-proxy-pool" });
    await expect(getGeminiLiveToken(request)).resolves.toBeNull();
  });
});
