import { afterEach, describe, expect, it, vi } from "vitest";
import { handleImageGenerationCore } from "../../open-sse/handlers/imageGenerationCore.js";

// Regression tests for decolua/9router#5905 gap 1: the OpenAI images/edits
// multi-image form `image: [...]` (array under the singular key) was silently
// dropped by the Codex image adapter, and a present-but-unreadable image field
// proceeded as plain text-to-image instead of failing with a 400.

const refA = "data:image/png;base64,QUFB";
const refB = "data:image/png;base64,QkJC";
const image = { created: 123, data: [{ b64_json: "aW1hZ2U=" }] };
const credentials = {
  accessToken: "test-oauth-token",
  providerSpecificData: { chatgptAccountId: "test-account" },
};

const nativeRequest = (body) => ({
  modelInfo: { provider: "codex", model: "gpt-image-2.5" },
  body,
  credentials: structuredClone(credentials),
});

const responsesEvents = [
  ["response.output_item.done", { item: { type: "image_generation_call", result: "ZmluYWw=" } }],
  ["response.completed", { response: { usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 } } }],
];
const responsesSse = () => new Response(
  responsesEvents.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""),
  { headers: { "Content-Type": "text/event-stream" } },
);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Codex images: image array form (#5905 gap 1)", () => {
  it("forwards image: [...] to the native edits endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json(image));
    vi.stubGlobal("fetch", fetchMock);

    const result = await handleImageGenerationCore(nativeRequest({
      prompt: "Combine these two references",
      image: [refA, refB],
    }));

    expect(result.success).toBe(true);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe("https://chatgpt.com/backend-api/codex/images/edits");
    expect(JSON.parse(options.body).images).toEqual([{ image_url: refA }, { image_url: refB }]);
  });

  it("forwards image: [...] as Responses input_image content", async () => {
    const fetchMock = vi.fn().mockResolvedValue(responsesSse());
    vi.stubGlobal("fetch", fetchMock);

    const result = await handleImageGenerationCore({
      modelInfo: { provider: "codex", model: "gpt-6-sol-image" },
      body: { prompt: "Make the squares blue", image: [refA, refB], size: "1024x1024" },
      credentials: { accessToken: "test-token" },
    });

    expect(result.success).toBe(true);
    const [, options] = fetchMock.mock.calls[0];
    const upstream = JSON.parse(options.body);
    const inputImages = upstream.input[0].content.filter((part) => part.type === "input_image");
    expect(inputImages).toEqual([
      { type: "input_image", image_url: refA, detail: "high" },
      { type: "input_image", image_url: refB, detail: "high" },
    ]);
  });

  it("still combines images: [...] with a string image", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json(image));
    vi.stubGlobal("fetch", fetchMock);

    const result = await handleImageGenerationCore(nativeRequest({
      prompt: "Combine these two references",
      images: [refA],
      image: refB,
    }));

    expect(result.success).toBe(true);
    const [, options] = fetchMock.mock.calls[0];
    expect(JSON.parse(options.body).images).toEqual([{ image_url: refA }, { image_url: refB }]);
  });

  it.each([
    ["image as a number", { image: 12345 }],
    ["image array with a non-string entry", { image: [refA, 42] }],
    ["image array with a null entry", { image: [null] }],
    ["images as a non-array", { images: refA }],
    ["images array with an object entry", { images: [refA, { url: refB }] }],
  ])("rejects a present-but-unreadable image field (%s) with 400 and no upstream call", async (_name, fields) => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json(image));
    vi.stubGlobal("fetch", fetchMock);

    const result = await handleImageGenerationCore(nativeRequest({ prompt: "Edit this", ...fields }));

    expect(result.success).toBe(false);
    expect(result.status).toBe(400);
    expect(result.error).toMatch(/image/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
