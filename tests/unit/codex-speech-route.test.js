import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ credentials: vi.fn(), refresh: vi.fn(), fetch: vi.fn(), access: vi.fn(), core: vi.fn(), proxy: vi.fn() }));
vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({ requireApiKey: false }) }));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/sse/services/auth.js", () => ({ extractApiKey: () => null, isValidApiKey: async () => false, getProviderCredentials: mocks.credentials, markAccountUnavailable: vi.fn() }));
vi.mock("@/sse/services/model.js", () => ({ getComboModels: async () => null, getModelInfo: async (id) => ({ provider: id.startsWith("cx/") || id.startsWith("codex/") ? "codex" : "other", model: id.split("/")[1] }) }));
vi.mock("@/sse/services/keyAccess.js", () => ({ getKeyAccessContext: async () => ({}), enforceKeyAccess: mocks.access }));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: mocks.refresh }));
vi.mock("@/lib/network/connectionProxy.js", () => ({ resolveConnectionProxyConfig: mocks.proxy }));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.fetch }));
vi.mock("open-sse/handlers/ttsCore.js", () => ({ handleTtsCore: mocks.core }));

const { POST } = await import("../../src/app/api/v1/audio/speech/route.js");
const post = (body) => POST(new Request("https://router.example/v1/audio/speech", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

describe("Codex OAuth speech route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.access.mockResolvedValue(null);
    mocks.credentials.mockResolvedValue({ authType: "oauth", accessToken: "old", providerSpecificData: { accountId: "acct" } });
    mocks.refresh.mockImplementation(async (_provider, credentials) => ({ ...credentials, accessToken: "fresh" }));
    mocks.proxy.mockResolvedValue({ connectionProxyEnabled: true, connectionProxyUrl: "http://proxy" });
    mocks.fetch.mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/aac" } }));
  });
  it("sends normalized input through the account proxy without refreshing directly", async () => {
    const response = await post({ model: "cx/speak", input: " hello\n world " });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("audio/aac");
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3]);
    const [url, options, proxy] = mocks.fetch.mock.calls[0];
    expect(url).toBe("https://chatgpt.com/backend-api/read-aloud/synthesize");
    expect(options.headers.Authorization).toBe("Bearer old");
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(options.headers["ChatGPT-Account-Id"]).toBe("acct");
    expect(JSON.parse(options.body)).toEqual({ text: "hello world" });
    expect(proxy.connectionProxyUrl).toBe("http://proxy");
  });
  it("enforces key access before credential selection", async () => {
    mocks.access.mockResolvedValue(new Response(null, { status: 403 }));
    expect((await post({ model: "cx/speak", input: "hello" })).status).toBe(403);
    expect(mocks.credentials).not.toHaveBeenCalled();
  });
  it("rejects non-OAuth and unsupported options without sending upstream", async () => {
    expect((await post({ model: "cx/speak", input: "hello", voice: "alloy" })).status).toBe(400);
    mocks.credentials.mockResolvedValue({ authType: "apikey", apiKey: "key" });
    expect((await post({ model: "codex/speak", input: "hello" })).status).toBe(503);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it("sanitizes upstream failures and rejects non-audio responses", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response("sensitive upstream detail", { status: 429 }));
    const error = await post({ model: "cx/speak", input: "hello" });
    expect(error.status).toBe(429);
    expect(await error.text()).not.toContain("sensitive upstream detail");
    mocks.fetch.mockResolvedValueOnce(new Response("not audio", { headers: { "content-type": "text/html" } }));
    expect((await post({ model: "cx/speak", input: "hello" })).status).toBe(502);
  });
  it("keeps other providers on the original TTS path", async () => {
    mocks.core.mockResolvedValue({ success: true, response: new Response("other") });
    expect(await (await post({ model: "other/voice", input: "hello" })).text()).toBe("other");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
