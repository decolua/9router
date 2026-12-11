import { afterEach, describe, expect, it, vi } from "vitest";
import { handleImageGenerationCore } from "../../open-sse/handlers/imageGenerationCore.js";
import { getExecutor } from "../../open-sse/executors/index.js";

const imageModels = ["gpt-image-1.5", "gpt-image-2", "gpt-image-2.5", "gpt-image-2.5-flare", "gpt-image-2.5-sunburst"];
const image = { created: 123, data: [{ b64_json: "aW1hZ2U=" }] };
const nativeUsage = {
  input_tokens: 15,
  output_tokens: 515,
  total_tokens: 530,
  input_tokens_details: { text_tokens: 8, image_tokens: 7 },
};
const credentials = {
  accessToken: "test-oauth-token",
  apiKey: "unused-platform-key",
  providerSpecificData: { chatgptAccountId: "test-account" },
};
const jsonResponse = (data = image) => Response.json(data);
const request = (overrides = {}) => ({
  modelInfo: { provider: "codex", model: "gpt-image-2.5" },
  body: { prompt: "A cute cat wearing a hat", output_format: "PNG" },
  credentials: structuredClone(credentials),
  ...overrides,
});
const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("native Codex OAuth image generation", () => {
  it.each(imageModels)("generates %s using existing OAuth credentials without a Responses tool", async (model) => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({
      ...image,
      usage: nativeUsage,
    }));
    vi.stubGlobal("fetch", fetchMock);
    const onUsage = vi.fn();
    const onRequestSuccess = vi.fn();
    const result = await handleImageGenerationCore(request({
      modelInfo: { provider: "codex", model },
      onUsage,
      onRequestSuccess,
    }));

    expect(result.success).toBe(true);
    expect(await result.response.json()).toEqual({ ...image, usage: nativeUsage });
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe("https://chatgpt.com/backend-api/codex/images/generations");
    expect(options.headers.authorization).toBe("Bearer test-oauth-token");
    expect(options.headers["chatgpt-account-id"]).toBe("test-account");
    expect(options.headers.accept).toBe("application/json");
    const upstream = JSON.parse(options.body);
    expect(upstream).toMatchObject({ model, prompt: "A cute cat wearing a hat", output_format: "png" });
    expect(upstream).not.toHaveProperty("tools");
    expect(upstream).not.toHaveProperty("reasoning");
    expect(onUsage).toHaveBeenCalledExactlyOnceWith({ prompt_tokens: 15, completion_tokens: 515, total_tokens: 530 });
    expect(onRequestSuccess).toHaveBeenCalledTimes(1);
  });

  it("converts native JSON to the client's existing done SSE contract", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse()));
    const onRequestSuccess = vi.fn();
    const onUsage = vi.fn();
    const result = await handleImageGenerationCore(request({ streamToClient: true, onRequestSuccess, onUsage }));
    expect(result.success).toBe(true);
    expect(result.response.headers.get("content-type")).toBe("text/event-stream");
    expect(await result.response.text()).toBe(sse("done", image));
    expect(onRequestSuccess).toHaveBeenCalledTimes(1);
    expect(onUsage).not.toHaveBeenCalled();
  });

  it("retains binary image output", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse()));
    const result = await handleImageGenerationCore(request({ binaryOutput: true }));
    expect(result.success).toBe(true);
    expect(result.response.headers.get("content-type")).toBe("image/png");
    expect(result.response.headers.has("x-usage-prompt-tokens")).toBe(false);
    expect(Buffer.from(await result.response.arrayBuffer()).toString()).toBe("image");
  });

  it("reports native usage in done events and binary response headers", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => jsonResponse({ ...image, usage: nativeUsage })));
    const streamed = await handleImageGenerationCore(request({ streamToClient: true }));
    expect(await streamed.response.text()).toBe(sse("done", { ...image, usage: nativeUsage }));

    const binary = await handleImageGenerationCore(request({ binaryOutput: true }));
    expect(binary.response.headers.get("x-usage-prompt-tokens")).toBe("15");
    expect(binary.response.headers.get("x-usage-completion-tokens")).toBe("515");
    expect(binary.response.headers.get("x-usage-total-tokens")).toBe("530");
    expect(binary.response.headers.get("access-control-expose-headers")?.toLowerCase()).toContain("x-usage-total-tokens");
    expect(await binary.response.text()).toBe("image");
  });

  it("refreshes OAuth and retries the same native endpoint after HTTP 401", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: { message: "Expired token" } }, { status: 401 }))
      .mockResolvedValueOnce(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(getExecutor("codex"), "refreshCredentials").mockResolvedValue({ accessToken: "refreshed-oauth-token" });
    const onCredentialsRefreshed = vi.fn();
    const result = await handleImageGenerationCore(request({ onCredentialsRefreshed }));
    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, options] = fetchMock.mock.calls[1];
    expect(url).toBe("https://chatgpt.com/backend-api/codex/images/generations");
    expect(options.headers.authorization).toBe("Bearer refreshed-oauth-token");
    expect(JSON.parse(options.body).model).toBe("gpt-image-2.5");
    expect(onCredentialsRefreshed).toHaveBeenCalledExactlyOnceWith({ accessToken: "refreshed-oauth-token" });
  });

  it("rejects missing native image output without inventing an entitlement error or usage", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ data: [] })));
    const onUsage = vi.fn();
    const onRequestSuccess = vi.fn();
    const result = await handleImageGenerationCore(request({ onUsage, onRequestSuccess }));
    expect(result.success).toBe(false);
    expect(result.response.status).toBe(502);
    expect(await result.response.text()).toContain("Codex Images API returned no image.");
    expect(onUsage).not.toHaveBeenCalled();
    expect(onRequestSuccess).not.toHaveBeenCalled();
  });

  it("reports invalid native JSON clearly", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("invalid JSON")));
    const result = await handleImageGenerationCore(request());
    expect(result.success).toBe(false);
    expect(await result.response.text()).toContain("Codex Images API returned invalid JSON.");
  });

  describe("usage limit cooldown", () => {
    const usageLimit = (extra) => Response.json({
      error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "pro", ...extra },
    }, { status: 429 });

    it("returns the provider reset time from resets_at", async () => {
      const resetsAt = Math.floor(Date.now() / 1000) + 15 * 3600;
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(usageLimit({ resets_at: resetsAt })));
      const result = await handleImageGenerationCore(request());
      expect(result.success).toBe(false);
      expect(result.status).toBe(429);
      expect(result.error).toContain("The usage limit has been reached");
      expect(result.resetsAtMs).toBe(resetsAt * 1000);
    });

    it("falls back to resets_in_seconds", async () => {
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now);
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(usageLimit({ resets_in_seconds: 600 })));
      const result = await handleImageGenerationCore(request());
      expect(result.status).toBe(429);
      expect(result.resetsAtMs).toBe(now + 600_000);
    });

    it("leaves the cooldown to backoff when no reset is reported", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(usageLimit({})));
      const result = await handleImageGenerationCore(request());
      expect(result.status).toBe(429);
      expect(result.error).toContain("The usage limit has been reached");
      expect(result.resetsAtMs).toBeUndefined();
    });
  });
});

describe("legacy Codex image Responses compatibility", () => {
  it.each([
    { n: 2 },
    { size: "1024x1024" },
    { output_format: "webp" },
    { output_format: "jpeg" },
    { output_compression: 80 },
    { background: "transparent" },
    { quality: "xhigh" },
    { quality: "max" },
  ])("keeps requests outside the verified native output scope on Responses: %o", async (controls) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(
      sse("response.output_item.done", { item: { type: "image_generation_call", result: "aW1hZ2U=" } }),
      { headers: { "content-type": "text/event-stream" } },
    ));
    vi.stubGlobal("fetch", fetchMock);
    const result = await handleImageGenerationCore(request({ body: { prompt: "cat", ...controls } }));
    expect(result.success).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toHaveProperty("tools");
  });

  it.each([...imageModels, "gpt-image-2.6-flare", "gpt-image-2.6-sunburst"])("sends %s reference-image edits to the native Images edits endpoint", async (model) => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    const result = await handleImageGenerationCore(request({
      modelInfo: { provider: "codex", model },
      body: { prompt: "Edit this image", images: ["data:image/png;base64,cmVm", "Zm9v"], size: "auto" },
    }));
    expect(result.success).toBe(true);
    expect(await result.response.json()).toEqual(image);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe("https://chatgpt.com/backend-api/codex/images/edits");
    expect(options.headers.accept).toBe("application/json");
    expect(JSON.parse(options.body)).toEqual({
      model,
      prompt: "Edit this image",
      images: [{ image_url: "data:image/png;base64,cmVm" }, { image_url: "data:image/png;base64,Zm9v" }],
      n: 1,
      size: "auto",
      quality: "auto",
      background: "auto",
    });
  });

  it("sends a single image reference to the native edits endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    const result = await handleImageGenerationCore(request({ body: { prompt: "Edit this image", image: "data:image/png;base64,cmVm" } }));
    expect(result.success).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe("https://chatgpt.com/backend-api/codex/images/edits");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).images).toEqual([{ image_url: "data:image/png;base64,cmVm" }]);
  });

  it.each([
    { n: 2 },
    { size: "1024x1024" },
    { output_format: "webp" },
  ])("keeps reference-image requests outside the native output scope on Responses: %o", async (controls) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(
      sse("response.output_item.done", { item: { type: "image_generation_call", result: "aW1hZ2U=" } }),
      { headers: { "content-type": "text/event-stream" } },
    ));
    vi.stubGlobal("fetch", fetchMock);
    const result = await handleImageGenerationCore(request({ body: { prompt: "Edit this image", image: "data:image/png;base64,cmVm", ...controls } }));
    expect(result.success).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).input[0].content).toContainEqual({ type: "input_image", image_url: "data:image/png;base64,cmVm", detail: "high" });
  });

  it.each(["error", "response.failed"])("preserves the observed %s instead of guessing a paid plan is missing", async (event) => {
    const error = { type: "image_generation_user_error", code: "invalid_value", message: "Complexity 'medium' is not supported for this image model.", param: "complexity" };
    const data = event === "error" ? { error } : { response: { error } };
    let cancelled = false;
    const upstream = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(sse(event, data))); },
      cancel() { cancelled = true; },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(upstream, { headers: { "content-type": "text/event-stream" } })));
    const onRequestSuccess = vi.fn();
    const result = await handleImageGenerationCore(request({
      body: { prompt: "Edit this image", image: "data:image/png;base64,cmVm", size: "1024x1024" },
      streamToClient: true,
      onRequestSuccess,
    }));
    const output = await result.response.text();
    expect(output).toContain(sse("error", { message: error.message, code: error.code, type: error.type, param: error.param }));
    expect(output).not.toContain("paid ChatGPT plan required");
    expect(onRequestSuccess).not.toHaveBeenCalled();
    expect(cancelled).toBe(true);
  });

  it("accepts a final image included only in response.completed output", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(sse("response.completed", {
      response: { output: [{ type: "image_generation_call", result: "aW1hZ2U=" }] },
    }))));
    const result = await handleImageGenerationCore(request({ modelInfo: { provider: "codex", model: "gpt-6-sol-image" } }));
    expect(result.success).toBe(true);
    expect((await result.response.json()).data).toEqual(image.data);
  });

  it("forwards usage from the final Codex Responses event without changing accounting", async () => {
    const usage = {
      input_tokens: 25,
      output_tokens: 10,
      total_tokens: 35,
      input_tokens_details: { cached_tokens: 15 },
      output_tokens_details: { reasoning_tokens: 8 },
    };
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(sse("response.completed", {
      response: { output: [{ type: "image_generation_call", result: image.data[0].b64_json }], usage },
    }))));
    const options = { modelInfo: { provider: "codex", model: "gpt-6-sol-image" }, onUsage: vi.fn() };
    const json = await handleImageGenerationCore(request(options));
    expect(await json.response.json()).toMatchObject({ data: image.data, usage });

    const streaming = await handleImageGenerationCore(request({ ...options, streamToClient: true }));
    const done = (await streaming.response.text()).match(/event: done\ndata: (.+)/);
    expect(JSON.parse(done?.[1])).toMatchObject({ data: image.data, usage });

    const binary = await handleImageGenerationCore(request({ ...options, binaryOutput: true }));
    expect(binary.response.headers.get("x-usage-prompt-tokens")).toBe("25");
    expect(binary.response.headers.get("x-usage-completion-tokens")).toBe("10");
    expect(binary.response.headers.get("x-usage-total-tokens")).toBe("35");
    expect(options.onUsage).toHaveBeenCalledTimes(3);
    for (const [tokens] of options.onUsage.mock.calls) {
      expect(tokens).toEqual({
        prompt_tokens: 25, completion_tokens: 10, total_tokens: 35, cached_tokens: 15, reasoning_tokens: 8,
      });
    }
  });

  const hostRejected = () => Response.json({
    detail: "The 'gpt-6-sol' model is not supported when using Codex with a ChatGPT account.",
    error: { type: "invalid_request_error", code: "model_not_found" },
  }, { status: 400 });
  const imageStream = () => new Response(
    sse("response.output_item.done", { item: { type: "image_generation_call", result: "aW1hZ2U=" } }),
    { headers: { "content-type": "text/event-stream" } },
  );

  it("retries once on the fallback host model when the account rejects gpt-6-sol", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(hostRejected()).mockResolvedValueOnce(imageStream());
    vi.stubGlobal("fetch", fetchMock);
    const result = await handleImageGenerationCore(request({ body: { prompt: "cat", size: "1024x1024" } }));
    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [first, second] = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(first.model).toBe("gpt-6-sol");
    expect(second.model).toBe("gpt-5.6-terra");
    expect(second.tools[0].model).toBe("gpt-image-2.5");
  });

  it("does not swap the host of a *-image model requested by name", async () => {
    const fetchMock = vi.fn().mockResolvedValue(hostRejected());
    vi.stubGlobal("fetch", fetchMock);
    const result = await handleImageGenerationCore(request({ modelInfo: { provider: "codex", model: "gpt-6-sol-image" } }));
    expect(result.success).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry other upstream 400s", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ detail: "Invalid size." }, { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await handleImageGenerationCore(request({ body: { prompt: "cat", size: "1024x1024" } }));
    expect(result.success).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
