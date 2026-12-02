import { describe, it, expect, beforeEach, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnectionById: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  getSettings: vi.fn(),
  checkAndRefreshToken: vi.fn(),
  updateProviderCredentials: vi.fn(),
  handleChatCore: vi.fn(),
  testSingleConnection: vi.fn(),
}));

vi.mock("@/models", () => ({ getProviderConnectionById: mocks.getProviderConnectionById }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig }));
vi.mock("@/lib/localDb", () => ({ getSettings: mocks.getSettings }));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: mocks.checkAndRefreshToken,
  updateProviderCredentials: mocks.updateProviderCredentials,
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));
vi.mock("./../../src/app/api/providers/[id]/test/testUtils.js", () => ({ testSingleConnection: mocks.testSingleConnection }));
vi.mock("open-sse/index.js", () => ({}));
vi.mock("open-sse/services/projectId.js", () => ({ getProjectIdForConnection: vi.fn() }));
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

const connections = {
  connA: { id: "connA", provider: "openai", authType: "apikey", apiKey: "secret-A", providerSpecificData: { baseUrl: "https://a.invalid/v1" } },
  connB: { id: "connB", provider: "openai", authType: "apikey", apiKey: "secret-B", providerSpecificData: { baseUrl: "https://b.invalid/v1" } },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getProviderConnectionById.mockImplementation(async (id) => connections[id] || null);
  mocks.resolveConnectionProxyConfig.mockResolvedValue({});
  mocks.getSettings.mockResolvedValue({});
  mocks.checkAndRefreshToken.mockImplementation(async (_provider, credentials) => credentials);
});

async function post(id, body) {
  const { POST } = await import("../../src/app/api/providers/[id]/test/route.js");
  return POST(new Request(`http://localhost/api/providers/${id}/test`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }), { params: Promise.resolve({ id }) });
}

describe("provider connection model test", () => {
  it("tests only selected connection with literal provider/model and scoped credentials", async () => {
    mocks.handleChatCore.mockResolvedValue({ success: true, response: new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] })) });

    const response = await post("connB", { model: "openai/gpt-test" });
    expect(await response.json()).toMatchObject({ valid: true, model: "openai/gpt-test" });
    expect(mocks.getProviderConnectionById).toHaveBeenCalledTimes(1);
    expect(mocks.getProviderConnectionById).toHaveBeenCalledWith("connB");
    expect(mocks.checkAndRefreshToken).toHaveBeenCalledWith("openai", expect.objectContaining({ connectionId: "connB", apiKey: "secret-B" }));
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
    expect(mocks.handleChatCore.mock.calls[0][0]).toMatchObject({
      body: expect.objectContaining({ model: "openai/openai/gpt-test" }),
      modelInfo: { provider: "openai", model: "openai/gpt-test" },
      credentials: expect.objectContaining({ connectionId: "connB", apiKey: "secret-B" }),
    });
  });

  it.each([429, 403])("does not retry or switch connection after upstream %i", async (status) => {
    mocks.handleChatCore.mockResolvedValue({ success: false, status });
    const response = await post("connB", { model: "gpt-test" });
    const body = await response.json();
    expect(body).toMatchObject({ valid: false, status });
    expect(body.error).not.toMatch(/secret-|secret-A|secret-B/);
    expect(mocks.getProviderConnectionById).toHaveBeenCalledTimes(1);
    expect(mocks.getProviderConnectionById).toHaveBeenCalledWith("connB");
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
  });

  it("rejects missing connection and invalid input without upstream calls", async () => {
    const missing = await post("absent", { model: "gpt-test" });
    expect(missing.status).toBe(404);
    const invalid = await post("connB", { model: "bad model" });
    expect(invalid.status).toBe(400);
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });

  it("keeps legacy empty POST and rejects HTTP-200 error payload", async () => {
    mocks.testSingleConnection.mockResolvedValue({ valid: true });
    const { POST } = await import("../../src/app/api/providers/[id]/test/route.js");
    const legacy = await POST(new Request("http://localhost/test", { method: "POST" }), { params: Promise.resolve({ id: "connB" }) });
    expect((await legacy.json()).valid).toBe(true);

    mocks.handleChatCore.mockResolvedValue({ success: true, response: new Response(JSON.stringify({ error: { message: "secret-B" } }), { status: 200 }) });
    const result = await post("connB", { model: "gpt-test" });
    expect((await result.json())).toMatchObject({ valid: false, error: "Upstream returned error payload" });
  });
});
