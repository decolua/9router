import { beforeEach, describe, expect, it, vi } from "vitest";

const proxyAwareFetch = vi.hoisted(() => vi.fn());
vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...(await importOriginal()),
  proxyAwareFetch,
}));

const { AntigravityExecutor } = await import("../../open-sse/executors/antigravity.js");
const { handleImageGenerationCore } = await import("../../open-sse/handlers/imageGenerationCore.js");
const { checkFallbackError } = await import("../../open-sse/services/accountFallback.js");

const credentials = { accessToken: "synthetic-token", projectId: "synthetic-project", connectionId: "synthetic-connection" };
const NANO_BANANA = "gemini-nano-banana-3";
const FLASH_IMAGE = "gemini-3.1-flash-image";

describe("AntigravityExecutor image_gen requests for Nano Banana", () => {
  const imageBody = () => ({
    requestType: "image_gen",
    contents: [{ role: "user", parts: [{ text: "a red fox" }] }],
  });

  it("strips the aspect ratio suffix and sends only imageConfig", () => {
    const out = new AntigravityExecutor().transformRequest(`${NANO_BANANA}-3x4`, imageBody(), false, credentials);

    expect(out.model).toBe(NANO_BANANA);
    expect(out.requestType).toBe("image_gen");
    expect(out.request.contents).toEqual(imageBody().contents);
    expect(out.request.generationConfig).toEqual({ imageConfig: { aspectRatio: "3:4" } });
  });

  it("keeps the generation defaults of the other image models", () => {
    const out = new AntigravityExecutor().transformRequest(FLASH_IMAGE, imageBody(), false, credentials);

    expect(out.request.generationConfig).toEqual({
      temperature: 1.0, topP: 0.95, topK: 40, maxOutputTokens: 8192, imageConfig: { aspectRatio: "1:1" },
    });
  });

  it("leaves chat requests for Nano Banana on the chat path", () => {
    const executor = new AntigravityExecutor();
    const out = executor.transformRequest(NANO_BANANA, {
      request: { contents: [{ role: "user", parts: [{ text: "a red fox" }] }] },
    }, true, credentials);

    expect(out.requestType).toBeUndefined();
    expect(executor.buildUrl(NANO_BANANA, true)).toContain(":streamGenerateContent");
  });

  it("does not rebuild a native client envelope", () => {
    const out = new AntigravityExecutor().transformRequest(NANO_BANANA, {
      requestType: "image_gen",
      request: {
        contents: [{ role: "user", parts: [{ text: "a red fox" }] }],
        generationConfig: { imageConfig: { aspectRatio: "16:9" } },
      },
    }, false, credentials);

    expect(out.request.generationConfig.imageConfig).toEqual({ aspectRatio: "16:9" });
  });
});

describe("Antigravity /v1/images/generations model choice", () => {
  beforeEach(() => {
    proxyAwareFetch.mockReset();
    proxyAwareFetch.mockImplementation(async () => new Response(JSON.stringify({
      response: { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "aW1n" } }] } }] },
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
  });

  const generate = (model, body = {}, onRequestSuccess) => handleImageGenerationCore({
    body: { prompt: "a red fox", ...body },
    modelInfo: { provider: "antigravity", model },
    credentials: { ...credentials },
    log: null,
    onRequestSuccess,
  });
  const sentBody = () => JSON.parse(proxyAwareFetch.mock.calls[0][1].body);

  it.each([
    [NANO_BANANA, {}, "1:1"],
    [NANO_BANANA, { size: "1024x1024" }, "1:1"],
    [NANO_BANANA, { size: "1792x1024" }, "16:9"],
    [NANO_BANANA, { aspect_ratio: "3:4", size: "1024x1024" }, "3:4"],
    ["gemini-nano-banana-2.1", { aspect_ratio: "3:4" }, "3:4"],
    [FLASH_IMAGE, {}, "1:1"],
    [FLASH_IMAGE, { aspect_ratio: "3:4" }, "3:4"],
  ])("runs %s with %j as the requested model", async (model, body, aspectRatio) => {
    const result = await generate(model, body);

    expect(result.success).toBe(true);
    expect((await result.response.json()).data).toEqual([{ b64_json: "aW1n" }]);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
    expect(proxyAwareFetch.mock.calls[0][0]).toMatch(/:generateContent$/);
    expect(sentBody()).toMatchObject({ model, requestType: "image_gen" });
    expect(sentBody().request.generationConfig.imageConfig).toEqual({ aspectRatio });
  });

  it("forwards reference images to Nano Banana ahead of the prompt", async () => {
    await generate(NANO_BANANA, { images: ["data:image/png;base64,AAAA", "data:image/jpeg;base64,BBBB"] });

    expect(sentBody().request.contents).toEqual([{
      role: "user",
      parts: [
        { inlineData: { mimeType: "image/png", data: "AAAA" } },
        { inlineData: { mimeType: "image/jpeg", data: "BBBB" } },
        { text: "a red fox" },
      ],
    }]);
  });

  it.each(["gemini-2.5-flash", "claude-sonnet-4-6", "model-palsu-123"])(
    "rejects %s instead of generating with another model",
    async (model) => {
      const onRequestSuccess = vi.fn();
      const result = await generate(model, { size: "1024x1024" }, onRequestSuccess);

      expect(result).toMatchObject({ success: false, status: 400 });
      expect(result.error).toContain(`'${model}' is not an Antigravity image model`);
      expect(proxyAwareFetch).not.toHaveBeenCalled();
      expect(onRequestSuccess).not.toHaveBeenCalled();
      // The account is healthy: no rotation, no cooldown.
      expect(checkFallbackError(result.status, result.error, 0, "antigravity"))
        .toMatchObject({ shouldFallback: false, cooldownMs: 0 });
    },
  );

  it.each([undefined, null, ""])("uses the default image model when the model is %j", async (model) => {
    const result = await generate(model);

    expect(result.success).toBe(true);
    expect(sentBody().model).toBe(FLASH_IMAGE);
  });
});
