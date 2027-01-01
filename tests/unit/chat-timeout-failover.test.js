import { describe, it, expect, vi, beforeEach } from "vitest";
import { errorResponse } from "open-sse/utils/error.js";

const fx = vi.hoisted(() => ({
  combos: [
    {
      id: "c1",
      name: "awesome-reasoning",
      models: ["nvidia/z-ai/glm-5.3-flash", "nvidia/thinkingmachines/inkling-2-small"],
    },
  ],
}));

const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  markAccountUnavailable: vi.fn(),
  clearAccountError: vi.fn(),
  handleChatCore: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false, comboStrategy: "fallback" }),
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
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async () => null }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: mocks.markAccountUnavailable,
  clearAccountError: mocks.clearAccountError,
  extractApiKey: () => null,
  isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_p, c) => c,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));

const { handleChat } = await import("../../src/sse/handlers/chat.js");

function makeRequest(model) {
  return new Request("http://localhost:20128/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: "hello" }],
      stream: false,
    }),
  });
}

function makeOkResponse(text = "hi") {
  return new Response(
    JSON.stringify({
      id: "ok",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("chat.js — early-break combo failover on consecutive upstream timeouts", () => {
  it("breaks out of account rotation after 2 consecutive header timeouts and fails over to model #2 in combo", async () => {
    const keys = ["key-1", "key-2", "key-3", "key-4", "key-5"];
    const triedByModel = [];

    mocks.getProviderCredentials.mockImplementation(async (_provider, excludeIds, model) => {
      if (model === "thinkingmachines/inkling-2-small") {
        return { connectionId: "key-1", connectionName: "Key 1", apiKey: "nvapi-1" };
      }
      const next = keys.find((k) => !excludeIds.has(k));
      return next ? { connectionId: next, connectionName: next, apiKey: `nvapi-${next}` } : null;
    });

    mocks.markAccountUnavailable.mockResolvedValue({ shouldFallback: true, cooldownMs: 180000 });

    mocks.handleChatCore.mockImplementation(async ({ modelInfo, connectionId }) => {
      triedByModel.push(`${modelInfo.model}:${connectionId}`);
      if (modelInfo.model === "z-ai/glm-5.3-flash") {
        const msg = "[502]: Upstream did not send response headers within 90000 ms";
        return { success: false, status: 502, error: msg, response: errorResponse(502, msg) };
      }
      return { success: true, response: makeOkResponse("from-model-2") };
    });

    const res = await handleChat(makeRequest("awesome-reasoning"));
    expect(res.status).toBe(200);
    expect(triedByModel).toEqual([
      "z-ai/glm-5.3-flash:key-1",
      "z-ai/glm-5.3-flash:key-2",
      "thinkingmachines/inkling-2-small:key-1",
    ]);
  });

  it("resets consecutive timeout counter on non-timeout errors so a later key can succeed", async () => {
    const keys = ["key-1", "key-2", "key-3", "key-4"];
    const tried = [];

    mocks.getProviderCredentials.mockImplementation(async (_provider, excludeIds) => {
      const next = keys.find((k) => !excludeIds.has(k));
      return next ? { connectionId: next, connectionName: next, apiKey: `nvapi-${next}` } : null;
    });

    mocks.markAccountUnavailable.mockResolvedValue({ shouldFallback: true, cooldownMs: 180000 });

    mocks.handleChatCore.mockImplementation(async ({ connectionId, onRequestSuccess }) => {
      tried.push(connectionId);
      if (connectionId === "key-1") {
        const msg = "[502]: Upstream did not send response headers within 90000 ms";
        return { success: false, status: 502, error: msg, response: errorResponse(502, msg) };
      }
      if (connectionId === "key-2") {
        const msg = "[429]: Too Many Requests";
        return { success: false, status: 429, error: msg, response: errorResponse(429, msg) };
      }
      if (connectionId === "key-3") {
        const msg = "[504]: Gateway Timeout";
        return { success: false, status: 504, error: msg, response: errorResponse(504, msg) };
      }
      await onRequestSuccess?.();
      return { success: true, response: makeOkResponse("from-key-4") };
    });

    const res = await handleChat(makeRequest("nvidia/z-ai/glm-5.3-flash"));
    expect(res.status).toBe(200);
    expect(tried).toEqual(["key-1", "key-2", "key-3", "key-4"]);
    expect(mocks.clearAccountError).toHaveBeenCalledTimes(1);
  });

  it("exits cleanly without infinite loop when all accounts are locked/excluded after 1st timeout", async () => {
    let model1Calls = 0;

    mocks.getProviderCredentials.mockImplementation(async (_provider, _excludeIds, model) => {
      if (model === "thinkingmachines/inkling-2-small") {
        return { connectionId: "key-1", connectionName: "Key 1", apiKey: "nvapi-1" };
      }
      model1Calls += 1;
      if (model1Calls === 1) {
        return { connectionId: "key-1", connectionName: "Key 1", apiKey: "nvapi-1" };
      }
      return {
        allRateLimited: true,
        lastError: "timeout",
        retryAfter: "2026-12-28T19:03:00.000Z",
        retryAfterHuman: "reset after 3m",
      };
    });

    mocks.markAccountUnavailable.mockResolvedValue({ shouldFallback: true, cooldownMs: 180000 });

    mocks.handleChatCore.mockImplementation(async ({ modelInfo }) => {
      if (modelInfo.model === "z-ai/glm-5.3-flash") {
        const msg = "[502]: Upstream did not send response headers within 90000 ms";
        return { success: false, status: 502, error: msg, response: errorResponse(502, msg) };
      }
      return { success: true, response: makeOkResponse("from-model-2") };
    });

    const res = await handleChat(makeRequest("awesome-reasoning"));
    expect(res.status).toBe(200);
    expect(model1Calls).toBe(2);
  });
});
