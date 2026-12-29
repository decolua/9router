import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { credentials, unavailable, refresh, saveUsage, access } = vi.hoisted(() => ({
  credentials: vi.fn(), unavailable: vi.fn(), refresh: vi.fn(), saveUsage: vi.fn(), access: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({}) }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: saveUsage }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: credentials, markAccountUnavailable: unavailable, clearAccountError: vi.fn(),
  extractApiKey: vi.fn(), isValidApiKey: vi.fn(),
}));
vi.mock("@/sse/services/keyAccess.js", () => ({ getKeyAccessContext: vi.fn(), enforceKeyAccess: access }));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: async id => ({ provider: "xai", model: id.split("/")[1] }),
  getComboModels: async () => null,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: refresh, updateProviderCredentials: vi.fn() }));
vi.mock("open-sse/services/combo.js", () => ({ handleComboChat: vi.fn() }));

import { POST } from "@/app/api/v1/images/generations/route.js";
import { getProviderModels } from "open-sse/config/providerModels.js";
import { getImageAdapter } from "open-sse/handlers/imageProviders/index.js";

const model = "grok-imagine-image-2.0";
const adapter = getImageAdapter("xai");
const prompt = "a lighthouse";
const image = { data: [{ url: "https://example.invalid/image" }], usage: { cost_in_usd_ticks: 400000000 } };

function send(options = {}) {
  return POST(new Request("http://localhost/v1/images/generations", {
    method: "POST",
    body: JSON.stringify({ model: "xai/" + model, prompt, ...options }),
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(image)));
  credentials.mockResolvedValue({
    connectionId: "api", authType: "apikey", apiKey: "fixture",
    providerSpecificData: { baseUrl: "https://ignored.invalid" },
  });
  refresh.mockImplementation(async (_, credential) => credential);
  saveUsage.mockResolvedValue(undefined);
  unavailable.mockResolvedValue({ shouldFallback: false });
});
afterEach(() => vi.unstubAllGlobals());

it("exposes the native controls in the first-party image catalog", () => {
  expect(getProviderModels("xai").find(m => m.id === model)).toMatchObject({
    kind: "image", params: expect.arrayContaining(["aspect_ratio", "resolution", "quality"]),
  });
});

it("passes only native controls and preserves the provider's cost without inventing token counts", async () => {
  const options = { aspect_ratio: "19.5:9", resolution: "2k", quality: "medium", n: 2, response_format: "url" };
  const response = await send({ ...options, size: "512x512", style: "vivid", user: "private", arbitrary: true });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(image);
  const [url, init] = fetch.mock.lastCall;
  expect(url).toBe("https://api.x.ai/v1/images/generations");
  expect(init.headers.Authorization).toBe("Bearer fixture");
  expect(JSON.parse(init.body)).toEqual({ model, prompt, ...options });
  expect(saveUsage).toHaveBeenCalledTimes(1);
  expect(saveUsage).toHaveBeenCalledWith(expect.objectContaining({ provider: "xai", model, connectionId: "api", tokens: {} }));
});

it("preserves upstream defaults, base64 results and reported usage", async () => {
  const data = { data: [{ b64_json: "YQ==" }], usage: { input_tokens: 4, output_tokens: 2 } };
  fetch.mockResolvedValueOnce(Response.json(data));
  expect(await (await send({ response_format: "b64_json" })).json()).toEqual(data);
  expect(JSON.parse(fetch.mock.lastCall[1].body)).toEqual({ model, prompt, n: 1, response_format: "b64_json" });
  expect(saveUsage.mock.lastCall[0].tokens).toEqual({ prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 });
});

it.each([{ n: 0 }, { n: 11 }, { n: 1.5 }, { resolution: "4k" }, { quality: "hd" },
  { aspect_ratio: "invalid" }, { response_format: "png" }, { deferred: true }, { stream: true }])(
  "rejects invalid or asynchronous options before charging or rotating an account, case %#", async fields => {
    expect((await send(fields)).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
    expect(saveUsage).not.toHaveBeenCalled();
    expect(unavailable).not.toHaveBeenCalled();
  });

it("leaves older xAI models and the OpenAI adapter unchanged", () => {
  const older = "grok-2-image-1212";
  expect(adapter.buildBody(older, { prompt, quality: "medium", resolution: "1k", aspect_ratio: "1:1" }))
    .toEqual({ model: older, prompt, n: 1 });
  expect(getImageAdapter("openai").buildBody("gpt-image-1", { prompt, quality: "high" }))
    .toMatchObject({ quality: "high", size: "1024x1024" });
});

it("checks model access before requesting any credentials", async () => {
  access.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect((await send()).status).toBe(403);
  expect(credentials).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it("skips a subscription account without refreshing or locking it", async () => {
  credentials.mockResolvedValueOnce({ connectionId: "sub", authType: "oauth", accessToken: "subscription" });
  expect((await send()).status).toBe(200);
  expect(credentials.mock.lastCall[1].has("sub")).toBe(true);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(fetch.mock.lastCall[1].headers.Authorization).toBe("Bearer fixture");
  expect(unavailable).not.toHaveBeenCalled();
});

it("preserves upstream failures without recording an image", async () => {
  fetch.mockResolvedValueOnce(Response.json({ error: { message: "limited" } }, { status: 429 }));
  expect((await send()).status).toBe(429);
  expect(saveUsage).not.toHaveBeenCalled();
});
