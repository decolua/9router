import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getExecutor } from "../../open-sse/executors/index.js";
import { handleImageGeneration } from "../../src/sse/handlers/imageGeneration.js";

const mocks = vi.hoisted(() => ({
  saveRequestUsage: vi.fn(),
  clearAccountError: vi.fn(),
}));

vi.mock("../../src/sse/services/auth.js", () => ({
  getProviderCredentials: async () => ({ accessToken: "provider-token", connectionId: "connection-a" }),
  markAccountUnavailable: async () => ({ shouldFallback: false }),
  clearAccountError: mocks.clearAccountError,
  extractApiKey: () => "client-key",
  isValidApiKey: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false }),
}));

vi.mock("../../src/sse/services/model.js", async () => ({
  getModelInfo: (await import("../../open-sse/services/model.js")).getModelInfoCore,
  getComboModels: async () => null,
}));

vi.mock("../../src/sse/services/tokenRefresh.js", () => ({
  updateProviderCredentials: vi.fn(),
  checkAndRefreshToken: async (_provider, credentials) => credentials,
}));

vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: mocks.saveRequestUsage }));

const endpoint = "/v1/images/generations";
const image = "aW1hZ2U=";
const usageMetadata = { promptTokenCount: 7, candidatesTokenCount: 20, totalTokenCount: 27 };

function generate(model, { stream = false, binary = false } = {}) {
  return handleImageGeneration(new Request(`http://localhost${endpoint}${binary ? "?response_format=binary" : ""}`, {
    method: "POST",
    headers: { Accept: stream ? "text/event-stream" : "application/json" },
    body: JSON.stringify({ model, prompt: "draw a cat" }),
  }));
}

function antigravityResponse(metadata, nested = true, parts = [{ inlineData: { data: image } }]) {
  const payload = { candidates: [{ content: { parts } }], usageMetadata: metadata };
  vi.spyOn(getExecutor("antigravity"), "execute").mockResolvedValueOnce({
    response: Response.json(nested ? { response: payload } : payload),
  });
}

describe("Image usage persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", vi.fn());
    mocks.saveRequestUsage.mockResolvedValue(undefined);
    mocks.clearAccountError.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([false, true])("persists exact Codex token counts once (stream: %s)", async (stream) => {
    const response = {
      output: [{ type: "image_generation_call", result: image }],
      usage: {
        input_tokens: 321, output_tokens: 654, total_tokens: 975,
        input_tokens_details: { cached_tokens: 111 }, output_tokens_details: { reasoning_tokens: 22 },
      },
    };
    fetch.mockResolvedValueOnce(new Response(`event: response.completed\ndata: ${JSON.stringify({ response })}\n\n`));
    const result = await generate("cx/gpt-6-sol-image", { stream });
    expect(await result.text()).toContain(image);
    expect(mocks.saveRequestUsage).toHaveBeenCalledExactlyOnceWith({
      provider: "codex", model: "gpt-6-sol-image", connectionId: "connection-a", apiKey: "client-key", endpoint,
      tokens: { prompt_tokens: 321, completion_tokens: 654, total_tokens: 975, cached_tokens: 111, reasoning_tokens: 22 },
      status: "success",
    });
  });

  it("records a completed Codex stream without fabricating usage", async () => {
    fetch.mockResolvedValueOnce(Response.json({ data: [{ b64_json: image }] }));
    const result = await generate("cx/gpt-image-2", { stream: true });
    expect(await result.text()).toContain("event: done");
    expect(mocks.saveRequestUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tokens: {} }));
  });

  it("does not count a failed stream as a successful response", async () => {
    fetch.mockResolvedValueOnce(new Response('event: response.failed\ndata: {"error":{"message":"failed"}}\n\n'));
    const result = await generate("cx/gpt-6-sol-image", { stream: true });
    expect(await result.text()).toContain("event: error");
    expect(mocks.saveRequestUsage).not.toHaveBeenCalled();
  });

  it.each([true, false])("records Antigravity usage without changing the image (nested: %s)", async (nested) => {
    antigravityResponse({ ...usageMetadata, privateField: "do not log" }, nested);
    const result = await generate("ag/gemini-3.1-flash-image", { binary: !nested });
    if (nested) expect((await result.json()).data).toEqual([{ b64_json: image }]);
    else expect(await result.text()).toBe("image");
    expect(mocks.saveRequestUsage).toHaveBeenCalledExactlyOnceWith({
      provider: "antigravity", model: "gemini-3.1-flash-image", connectionId: "connection-a", apiKey: "client-key", endpoint,
      tokens: { prompt_tokens: 7, completion_tokens: 20, total_tokens: 27 }, status: "success",
    });
  });

  it.each([undefined, { promptTokenCount: 7 }, { ...usageMetadata, candidatesTokenCount: -1 }])(
    "counts an Antigravity image once without inventing missing or invalid counters: %j", async (metadata) => {
      antigravityResponse(metadata);
      const result = await generate("ag/gemini-3.1-flash-image");
      expect(result.ok).toBe(true);
      expect(mocks.saveRequestUsage).toHaveBeenCalledExactlyOnceWith({
        provider: "antigravity", model: "gemini-3.1-flash-image", connectionId: "connection-a", apiKey: "client-key", endpoint,
        tokens: {}, status: "success",
      });
    },
  );

  it("does not log text-only Antigravity responses as generated images", async () => {
    antigravityResponse(usageMetadata, true, [{ text: "no image" }]);
    await generate("ag/gemini-3.1-flash-image");
    expect(mocks.saveRequestUsage).not.toHaveBeenCalled();
  });

  it("counts multiple images from a local provider as one request", async () => {
    fetch.mockResolvedValueOnce(Response.json({ images: [image, image] }));
    const result = await generate("sdwebui/local");
    expect((await result.json()).data).toHaveLength(2);
    expect(mocks.saveRequestUsage).toHaveBeenCalledExactlyOnceWith({
      provider: "sdwebui", model: "local", apiKey: "client-key", endpoint, tokens: {}, status: "success",
    });
  });

  it("keeps provider-reported counts from OpenAI image responses", async () => {
    fetch.mockResolvedValueOnce(Response.json({
      data: [{ url: "https://example.com/image.png" }], usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
    }));
    await generate("openai/gpt-image-1");
    expect(mocks.saveRequestUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      tokens: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    }));
  });
});
