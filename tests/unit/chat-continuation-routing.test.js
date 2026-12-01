import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  markAccountUnavailable: vi.fn(),
  handleChatCore: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("open-sse/index.js", () => ({}));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: mocks.markAccountUnavailable,
  clearAccountError: vi.fn(),
  beginAccountMutationAttempt: vi.fn(() => ({})),
  endAccountMutationAttempt: vi.fn(),
  recordAccountMutationSuccess: vi.fn(),
  extractApiKey: vi.fn(() => "client-key"),
  isValidApiKey: vi.fn(async () => true),
}));
vi.mock("@/sse/services/antigravityQuota.js", () => ({
  handleAntigravityQuotaError: vi.fn(), clearAntigravityStrikes: vi.fn(),
}));
vi.mock("@/lib/localDb", () => ({ getSettings: vi.fn(async () => ({ requireApiKey: false })) }));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: vi.fn(async () => ({ provider: "codex", model: "gpt-5.5" })),
  getComboModels: vi.fn(async () => null),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));
vi.mock("@/lib/headroom/detect", () => ({ DEFAULT_HEADROOM_URL: "" }));
vi.mock("@/lib/pxpipe/loader.js", () => ({ getTransform: vi.fn() }));
vi.mock("@/lib/pxpipe/events.js", () => ({ appendPxpipeEvent: vi.fn() }));
vi.mock("open-sse/services/combo.js", () => ({
  handleComboChat: vi.fn(), handleFusionChat: vi.fn(), detectRequiredCapabilities: vi.fn(() => new Set()),
}));
vi.mock("open-sse/services/capacityAdapter.js", () => ({
  augmentModelsWithCapacityAdapter: vi.fn((models) => models),
  withCapacityAdapterStripping: (fn) => fn,
  getActiveAdapterStrategy: vi.fn(),
}));
vi.mock("open-sse/utils/bypassHandler.js", () => ({ handleBypassRequest: vi.fn(() => null) }));
vi.mock("open-sse/translator/formats.js", async (importOriginal) => ({
  ...(await importOriginal()), detectFormatByEndpoint: vi.fn(() => null),
}));
vi.mock("@/sse/utils/logger.js", () => ({
  debug: vi.fn(), info: vi.fn(), warn: mocks.warn, error: vi.fn(), maskKey: vi.fn(() => "***"),
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  updateProviderCredentials: vi.fn(),
  checkAndRefreshToken: vi.fn(async (_p, c) => c),
}));
vi.mock("open-sse/services/projectId.js", () => ({ getProjectIdForConnection: vi.fn() }));
vi.mock("@/sse/utils/gatewayMonitoring.js", () => ({
  buildGatewayAttemptLog: vi.fn(), emitGatewayAttempt: vi.fn(),
  createGatewayMonitoringContext: vi.fn(() => ({ correlationId: "corr-1" })),
}));
const { handleChat } = await import("@/sse/handlers/chat.js");
const { getComboModels } = await import("@/sse/services/model.js");
const { handleComboChat } = await import("open-sse/services/combo.js");

const ENCRYPTED_BODY = {
  model: "cx/gpt-5.5",
  input: [{ type: "reasoning", encrypted_content: "enc-blob" }, { role: "user", content: "next" }],
};

function chatRequest(body, headers = { "x-session-id": "sess-1" }) {
  return new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-request-id": "req-1", ...headers },
    body: JSON.stringify(body),
  });
}

describe("chat handler continuation routing", () => {
  it.each([{}, { "x-session-id": "sess-1" }])("routes encrypted reasoning into the combo with headers %j", async (headers) => {
    getComboModels.mockResolvedValueOnce(["cx/gpt-5.5", "other/model-b"]);
    handleComboChat.mockResolvedValueOnce(new Response("{}", { status: 200 }));
    const body = { ...ENCRYPTED_BODY, model: "combo-model" };

    const response = await handleChat(chatRequest(body, headers));

    expect(response.status).toBe(200);
    expect(handleComboChat).toHaveBeenLastCalledWith(expect.objectContaining({ body }));
    expect(handleComboChat.mock.lastCall[0]).not.toHaveProperty("allowFallback");
  });
});
