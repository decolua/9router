import { describe, expect, it } from "vitest";
import { AntigravityExecutor } from "../../open-sse/executors/antigravity.js";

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
