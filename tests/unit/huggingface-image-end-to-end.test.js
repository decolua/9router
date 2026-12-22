/**
 * HuggingFace image generation — end-to-end through the real core handler.
 *
 * The registry/adapter tests pin the URL and payload in isolation. These tests
 * drive `handleImageGenerationCore` — the same function the `/v1/images/generations`
 * route calls — so the whole seam is exercised: adapter selection, buildUrl /
 * buildBody / buildHeaders, the fetch call, and the response parse.
 *
 * Every mapped model is served by fal-ai behind router.huggingface.co, and the router
 * forwards the body to fal untouched. The mocked replies below copy what the live
 * router returned on 2026-12-06: `{ inputs }` → 422 "body.prompt: Field required";
 * fal's own JSON → 200 with `{ images: [{ url: "data:image/jpeg;base64,…" }] }`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { handleImageGenerationCore } from "../../open-sse/handlers/imageGenerationCore.js";

const originalFetch = global.fetch;
const CREDS = { apiKey: "hf_test_token" };

// A 1x1 transparent PNG — enough to prove the bytes survive the round trip.
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PNG_1X1 = Buffer.from(PNG_B64, "base64");

function mockFalResponse(images = [{ url: `data:image/png;base64,${PNG_B64}`, width: 1, height: 1 }]) {
  const payload = { images, seed: 42, prompt: "x" };
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

function mockBinaryResponse() {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "image/png" }),
    arrayBuffer: async () => PNG_1X1.buffer.slice(PNG_1X1.byteOffset, PNG_1X1.byteOffset + PNG_1X1.byteLength),
  };
}

async function generate(body, model) {
  return handleImageGenerationCore({
    body,
    modelInfo: { provider: "huggingface", model },
    credentials: CREDS,
    log: null,
  });
}

describe("HuggingFace image generation — end to end", () => {
  beforeEach(() => {
    global.fetch = vi.fn().mockResolvedValue(mockFalResponse());
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("posts fal's own text-to-image payload to the fal-ai router path", async () => {
    const result = await generate({ prompt: "a lighthouse at dusk" }, "black-forest-labs/FLUX.1-schnell");

    expect(result.success).toBe(true);

    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe("https://router.huggingface.co/fal-ai/fal-ai/flux/schnell");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ prompt: "a lighthouse at dusk", sync_mode: true });
  });

  it("authenticates with the connection's API key", async () => {
    await generate({ prompt: "x" }, "black-forest-labs/FLUX.1-schnell");

    const [, init] = global.fetch.mock.calls[0];
    expect(init.headers.Authorization).toBe("Bearer hf_test_token");
  });

  it("never touches the dead api-inference host", async () => {
    await generate({ prompt: "x" }, "black-forest-labs/FLUX.1-schnell");

    expect(global.fetch.mock.calls[0][0]).not.toContain("api-inference.huggingface.co");
  });

  it("posts an image-to-image request with the source image in fal's image_urls", async () => {
    const result = await generate(
      { prompt: "make it snow", image: "data:image/png;base64,AAAB" },
      "Qwen/Qwen-Image-Edit"
    );

    expect(result.success).toBe(true);

    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe("https://router.huggingface.co/fal-ai/fal-ai/qwen-image-edit");
    expect(JSON.parse(init.body)).toEqual({
      prompt: "make it snow",
      sync_mode: true,
      image_urls: ["data:image/png;base64,AAAB"],
    });
  });

  it("posts FLUX.1 Kontext's single image_url", async () => {
    await generate({ prompt: "make it green", image: "data:image/png;base64,AAAB" }, "black-forest-labs/FLUX.1-Kontext-dev");

    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe("https://router.huggingface.co/fal-ai/fal-ai/flux-kontext/dev");
    expect(JSON.parse(init.body)).toEqual({ prompt: "make it green", sync_mode: true, image_url: "data:image/png;base64,AAAB" });
  });

  it("rejects an image-to-image model that was given no source image", async () => {
    const result = await generate({ prompt: "make it snow" }, "Qwen/Qwen-Image-Edit");

    expect(result.success).toBe(false);
    expect(result.status).toBe(400);
    expect(result.error).toMatch(/requires a source image/i);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("rejects a model with no router mapping before calling upstream", async () => {
    const result = await generate({ prompt: "x" }, "some-org/unmapped-model");

    expect(result.success).toBe(false);
    expect(result.status).toBe(400);
    expect(result.error).toMatch(/no HuggingFace router mapping/i);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("returns the image fal sent as a data URI as base64 to the client", async () => {
    const result = await generate({ prompt: "x" }, "black-forest-labs/FLUX.1-schnell");

    const payload = await result.response.json();
    expect(payload.data[0].b64_json).toBe(PNG_B64);
  });

  it("fetches an image fal sent as a URL", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(mockFalResponse([{ url: "https://v3.fal.media/files/x.png" }]))
      .mockResolvedValueOnce(mockBinaryResponse());

    const result = await generate({ prompt: "x" }, "black-forest-labs/FLUX.1-schnell");

    expect(global.fetch.mock.calls[1][0]).toBe("https://v3.fal.media/files/x.png");
    const payload = await result.response.json();
    expect(payload.data[0].b64_json).toBe(PNG_B64);
  });

  it("returns every image of a batch", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      mockFalResponse([{ url: `data:image/png;base64,${PNG_B64}` }, { url: `data:image/png;base64,${PNG_B64}` }])
    );

    const result = await generate({ prompt: "x", n: 2 }, "black-forest-labs/FLUX.1-schnell");

    expect(JSON.parse(global.fetch.mock.calls[0][1].body).num_images).toBe(2);
    const payload = await result.response.json();
    expect(payload.data).toHaveLength(2);
  });

  it("fails clearly when fal answers without an image", async () => {
    global.fetch = vi.fn().mockResolvedValue(mockFalResponse([]));

    const result = await generate({ prompt: "x" }, "black-forest-labs/FLUX.1-schnell");

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/no image/i);
  });

  it("keeps the legacy payload and binary reply for a self-hosted endpoint", async () => {
    global.fetch = vi.fn().mockResolvedValue(mockBinaryResponse());

    const result = await handleImageGenerationCore({
      body: { prompt: "x" },
      modelInfo: { provider: "huggingface", model: "my-org/my-tgi-model" },
      credentials: { apiKey: "k", providerSpecificData: { baseUrl: "https://tgi.internal" } },
      log: null,
    });

    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe("https://tgi.internal/my-org/my-tgi-model");
    expect(JSON.parse(init.body)).toEqual({ inputs: "x" });
    const payload = await result.response.json();
    expect(payload.data[0].b64_json).toBe(PNG_B64);
  });

  it("keeps the legacy payload for a fal-mapped model on a self-hosted endpoint", async () => {
    global.fetch = vi.fn().mockResolvedValue(mockBinaryResponse());

    await handleImageGenerationCore({
      body: { prompt: "x" },
      modelInfo: { provider: "huggingface", model: "black-forest-labs/FLUX.1-schnell" },
      credentials: { apiKey: "k", providerSpecificData: { baseUrl: "https://tgi.internal" } },
      log: null,
    });

    expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toEqual({ inputs: "x" });
  });

  it("surfaces an upstream error instead of a broken image", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 402,
      text: async () => JSON.stringify({ error: "You have depleted your monthly included credits." }),
      json: async () => ({ error: "You have depleted your monthly included credits." }),
    });

    const result = await generate({ prompt: "x" }, "black-forest-labs/FLUX.1-schnell");

    expect(result.success).toBe(false);
    expect(result.status).toBe(402);
  });
});
