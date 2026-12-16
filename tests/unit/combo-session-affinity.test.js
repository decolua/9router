import { describe, it, expect, vi, beforeEach } from "vitest";
import { resolveSessionId } from "../../open-sse/utils/sessionManager.js";

const fx = vi.hoisted(() => ({
  combos: [
    { id: "c1", name: "Main", models: ["deepseek/deepseek-chat", "openai/gpt-4o"] },
  ],
  keys: {
    "sk-open": { id: "o", name: "open", isActive: true, access: { restricted: false, allow: [] } },
    "sk-restricted": { id: "r", name: "restricted", isActive: true, access: { restricted: true, allow: ["openai/gpt-4o"] } },
  },
}));

const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  handleChatCore: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({
    requireApiKey: false,
    comboStrategy: "fallback",
    capacityAdapter: {
      vision: { enabled: true, roundRobin: false, models: ["openai/gpt-4o"] },
    },
  }),
  getModelAliases: async () => ({}),
  getComboByName: async (name) => fx.combos.find((c) => c.name === name) || null,
  getProviderNodes: async () => [],
  getCombos: async () => fx.combos,
  getProviderConnections: async () => [],
  getProviderConnectionById: async () => null,
  getCustomModels: async () => [],
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => fx.combos }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async (k) => fx.keys[k] || null }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
  clearAccountError: vi.fn(),
  extractApiKey: (request) => {
    const a = request.headers.get("Authorization");
    return a?.startsWith("Bearer ") ? a.slice(7) : request.headers.get("x-api-key");
  },
  isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_p, c) => c,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));

const { handleChat } = await import("../../src/sse/handlers/chat.js");

function okJsonResponse() {
  return new Response(
    JSON.stringify({ id: "x", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

function postChat(body, apiKey = "sk-open", extraHeaders = {}) {
  return new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

describe("combo session affinity and x-9router-strict-model", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getProviderCredentials.mockResolvedValue({
      connectionId: "conn-1",
      connectionName: "default",
      apiKey: "sk-provider",
    });
    mocks.handleChatCore.mockImplementation(async () => ({
      success: true,
      response: okJsonResponse(),
    }));
  });

  it("ignores x-client-request-id in combo scope while preserving it outside kiro/combo", () => {
    const body = {
      messages: [
        { role: "user", content: "kiểm tra" },
        { role: "assistant", content: "Đang kiểm tra cấu trúc thư mục src/ và các route handlers hiện tại." },
        { role: "user", content: "tiếp tục" },
      ],
    };

    const codexId = resolveSessionId({
      headers: { "x-client-request-id": "req-uuid-1234" },
      body,
      connectionId: "conn1",
      scope: "codex",
    });
    const comboId1 = resolveSessionId({
      headers: { "x-client-request-id": "req-uuid-1234" },
      body,
      connectionId: "conn1",
      scope: "combo",
    });
    const comboId2 = resolveSessionId({
      headers: { "x-client-request-id": "req-uuid-5678" },
      body,
      connectionId: "conn1",
      scope: "combo",
    });

    expect(codexId).toBe("req-uuid-1234");
    expect(comboId1).not.toBe("req-uuid-1234");
    expect(comboId1).toBe(comboId2);
  });

  it("pins direct model and skips capacityAdapter auto-switch when x-9router-strict-model: 1 is set", async () => {
    const imageBody = {
      model: "deepseek/deepseek-chat",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "describe" },
            { type: "image_url", image_url: { url: "https://example.com/a.png" } },
          ],
        },
      ],
    };

    await handleChat(postChat(imageBody, "sk-open"));
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
    expect(mocks.handleChatCore.mock.calls[0][0].modelInfo).toEqual({
      provider: "openai",
      model: "gpt-4o",
    });

    vi.clearAllMocks();
    await handleChat(postChat(imageBody, "sk-open", { "x-9router-strict-model": "1" }));
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
    expect(mocks.handleChatCore.mock.calls[0][0].modelInfo).toEqual({
      provider: "deepseek",
      model: "deepseek-chat",
    });
  });

  it("disables combo autoSwitch when x-9router-strict-model: true is set", async () => {
    const comboImageBody = {
      model: "Main",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "describe" },
            { type: "image_url", image_url: { url: "https://example.com/a.png" } },
          ],
        },
      ],
    };

    await handleChat(postChat(comboImageBody, "sk-open", { "x-9router-strict-model": "true" }));
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
    expect(mocks.handleChatCore.mock.calls[0][0].modelInfo).toEqual({
      provider: "deepseek",
      model: "deepseek-chat",
    });
  });

  it("enforces enforceKeyAccess before x-9router-strict-model on restricted keys", async () => {
    const res = await handleChat(
      postChat(
        { model: "deepseek/deepseek-chat", messages: [{ role: "user", content: "hi" }] },
        "sk-restricted",
        { "x-9router-strict-model": "1" }
      )
    );
    expect(res.status).toBe(403);
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });
});
