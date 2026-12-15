import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  markAccountUnavailable: vi.fn(),
  clearAccountError: vi.fn(),
  extractApiKey: vi.fn(() => null),
  checkApiKeyQuota: vi.fn(),
  getSettings: vi.fn(),
  getModelInfo: vi.fn(),
  getComboModels: vi.fn(),
  getKeyAccessContext: vi.fn(),
  enforceKeyAccess: vi.fn(),
  handleTtsCore: vi.fn(),
  handleComboChat: vi.fn(),
}));

vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: mocks.markAccountUnavailable,
  clearAccountError: mocks.clearAccountError,
  extractApiKey: mocks.extractApiKey,
  checkApiKeyQuota: mocks.checkApiKeyQuota,
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
}));

vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: mocks.getModelInfo,
  getComboModels: mocks.getComboModels,
}));

vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: mocks.getKeyAccessContext,
  enforceKeyAccess: mocks.enforceKeyAccess,
}));

vi.mock("open-sse/handlers/ttsCore.js", () => ({
  handleTtsCore: mocks.handleTtsCore,
}));

vi.mock("open-sse/services/combo.js", () => ({
  handleComboChat: mocks.handleComboChat,
}));

vi.mock("@/sse/utils/logger.js", () => ({
  request: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

import { handleTts } from "@/sse/handlers/tts.js";

const speechRequest = () => new Request("http://localhost/v1/audio/speech", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model: "fish-audio/s2.1-pro-free", input: "hi" }),
});

describe("TTS account state", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSettings.mockResolvedValue({ requireApiKey: false });
    mocks.getModelInfo.mockResolvedValue({ provider: "fish-audio", model: "s2.1-pro-free" });
    mocks.getComboModels.mockResolvedValue(null);
    mocks.getKeyAccessContext.mockResolvedValue({});
    mocks.enforceKeyAccess.mockResolvedValue(null);
    mocks.getProviderCredentials.mockResolvedValue({
      apiKey: "fish-test-key",
      connectionId: "fish-connection",
      connectionName: "Fish Test",
      _connection: {
        testStatus: "unavailable",
        lastError: "reference_id must be 1..=128 chars",
        "modelLock_s2.1-pro-free": "2026-01-01T00:00:00.000Z",
      },
    });
  });

  it("clears a stale unavailable state after a successful speech request", async () => {
    mocks.handleTtsCore.mockResolvedValue({
      success: true,
      response: new Response(new Uint8Array([1, 2, 3]), {
        headers: { "Content-Type": "audio/mp3" },
      }),
    });

    const response = await handleTts(speechRequest());

    expect(response.status).toBe(200);
    expect(mocks.clearAccountError).toHaveBeenCalledWith(
      "fish-connection",
      expect.objectContaining({ connectionName: "Fish Test" }),
      "s2.1-pro-free",
    );
    expect(mocks.markAccountUnavailable).not.toHaveBeenCalled();
  });

  it("still marks the account unavailable on failure", async () => {
    mocks.handleTtsCore.mockResolvedValue({
      success: false,
      status: 502,
      error: "reference_id must be 1..=128 chars",
    });
    mocks.markAccountUnavailable.mockResolvedValue({ shouldFallback: false });

    const response = await handleTts(speechRequest());

    expect(response.status).toBe(502);
    expect(mocks.markAccountUnavailable).toHaveBeenCalledWith(
      "fish-connection",
      502,
      "reference_id must be 1..=128 chars",
      "fish-audio",
      "s2.1-pro-free",
    );
    expect(mocks.clearAccountError).not.toHaveBeenCalled();
  });
});
