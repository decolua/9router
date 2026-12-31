import { afterEach, expect, it, vi } from "vitest";
import { liveTokens, recordLiveUsage } from "@/sse/services/liveUsage.js";
import { handleStt } from "@/sse/handlers/stt.js";
import { saveRequestUsage } from "@/lib/usageDb.js";

vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({ requireApiKey: true }), getCustomModels: async () => [] }));
vi.mock("@/sse/services/auth.js", () => ({
  extractApiKey: () => "router-key", isValidApiKey: async () => true,
  getProviderCredentials: async () => ({ apiKey: "provider-key", connectionId: "connection" }),
  markAccountUnavailable: async () => ({}), clearAccountError: vi.fn(),
}));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: async () => null, enforceKeyAccessResolved: async () => null,
}));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: async () => ({ provider: "gemini", model: "gemini-3.5-transcribe-live" }),
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: vi.fn() }));
vi.mock("@/lib/network/connectionProxy.js", () => ({ resolveConnectionProxyConfig: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("attributes the latest provider snapshot once and keeps the response unchanged", async () => {
  vi.stubGlobal("WebSocket", class {
    static OPEN = 1;
    constructor() {
      this.readyState = 1;
      queueMicrotask(() => {
        this.onopen({});
        for (const frame of [
          { setupComplete: {} },
          { usageMetadata: { promptTokenCount: 2 } },
          { serverContent: { inputTranscription: { text: "hello" } } },
          { usageMetadata: { promptTokenCount: 10, cachedContentTokenCount: 3, responseTokenCount: 2 } },
          { serverContent: { turnComplete: true } },
        ]) this.onmessage({ data: JSON.stringify(frame) });
      });
    }
    send() {}
    close() {}
  });
  const body = new FormData();
  body.set("model", "gemini/gemini-3.5-transcribe-live");
  body.set("file", new Blob(["1234"], { type: "audio/pcm;rate=16000" }), "a.pcm");
  body.set("usageMetadata", '{"promptTokenCount":999}');
  const response = await handleStt(new Request("http://localhost/v1/audio/transcriptions", { method: "POST", body }));
  expect(await response.json()).toEqual({ text: "hello" });
  expect(saveRequestUsage).toHaveBeenCalledExactlyOnceWith({
    provider: "gemini", model: "gemini-3.5-transcribe-live", connectionId: "connection", apiKey: "router-key",
    endpoint: "/v1/audio/transcriptions", status: "success",
    tokens: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, cached_tokens: 3 },
  });
});

it("keeps cached OpenAI input inclusive for the existing pricing engine", () => {
  expect(liveTokens("openai", { input_tokens: 12, input_token_details: { cached_tokens: 4 }, output_tokens: 8 }))
    .toEqual({ prompt_tokens: 12, cached_tokens: 4, completion_tokens: 8, total_tokens: 20 });
});

it.each([null, {}, { promptTokenCount: -1 }, { promptTokenCount: 3, cachedContentTokenCount: 9 },
  { promptTokenCount: 3, estimated: true }, { promptTokenCount: 1.1 }, { promptTokenCount: 3, totalTokenCount: 1 }])(
  "drops malformed or estimated counters", usage => {
    expect(liveTokens("gemini", usage)).toBeNull();
  });

it("does not retry billable work on a failed usage write", async () => {
  saveRequestUsage.mockRejectedValue(new Error("offline"));
  await recordLiveUsage({ provider: "gemini", model: "live", connectionId: "local" }, { promptTokenCount: 2 });
  expect(saveRequestUsage).toHaveBeenCalledOnce();
});
