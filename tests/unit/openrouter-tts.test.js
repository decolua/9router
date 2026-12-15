import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({ requireApiKey: false }) }));
vi.mock("@/sse/services/auth.js", () => ({
  extractApiKey: vi.fn(),
  checkApiKeyQuota: vi.fn(),
  getProviderCredentials: async () => ({ apiKey: "openrouter-test", connectionId: "connection" }),
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
  clearAccountError: vi.fn(),
}));
vi.mock("@/sse/services/model.js", () => ({
  getComboModels: async () => null,
  getModelInfo: async (id) => ({ provider: "openrouter", model: id.slice("openrouter/".length) }),
}));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: vi.fn(),
  enforceKeyAccess: vi.fn(),
}));

import { POST } from "@/app/api/v1/audio/speech/route.js";
import { getTtsVoicesForModel } from "open-sse/config/ttsModels.js";
import { PROVIDER_MODELS } from "open-sse/config/providerModels.js";

const SPEECH_URL = "https://openrouter.ai/api/v1/audio/speech";
const INPUT = "Testing speech.";
const FISH = "fish-audio/drama-3";
const ELEVEN = "elevenlabs/eleven-v4-turbo";
const AUDIO = new Uint8Array(256).fill(42);
const upstream = vi.fn();

function speech(model, fields = {}) {
  return POST(new Request("http://router.test/v1/audio/speech", {
    method: "POST",
    body: JSON.stringify({ model: "openrouter/" + model, input: INPUT, ...fields }),
  }));
}

function requestBody() {
  return JSON.parse(upstream.mock.calls[0][1].body);
}

beforeEach(() => {
  upstream.mockReset();
  upstream.mockImplementation(async (url) => url === SPEECH_URL
    ? new Response(AUDIO, { headers: { "Content-Type": "audio/mpeg" } })
    : Response.json({
        error: { message: "Use the /api/v1/audio/speech endpoint instead" },
      }, { status: 400 }));
  vi.stubGlobal("fetch", upstream);
});

afterEach(() => vi.unstubAllGlobals());

it("returns binary speech unchanged for a bare OpenRouter model ID", async () => {
  const response = await speech(FISH);

  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("audio/mpeg");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(AUDIO);
  const [url, init] = upstream.mock.calls[0];
  expect(url).toBe(SPEECH_URL);
  expect(init.method).toBe("POST");
  expect(init.headers.Authorization).toBe("Bearer openrouter-test");
  expect(requestBody()).toEqual({ model: FISH, input: INPUT, response_format: "mp3" });
});

it("forwards a body voice and a requested codec for an unlisted OpenRouter model", async () => {
  upstream.mockResolvedValueOnce(new Response(AUDIO, { headers: { "Content-Type": "audio/pcm" } }));
  const response = await speech("publisher/another-tts", { voice: "speaker", response_format: "pcm" });

  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("audio/pcm");
  expect(requestBody()).toEqual({
    model: "publisher/another-tts", input: INPUT, voice: "speaker", response_format: "pcm",
  });
});

it("preserves the model/voice route and the JSON audio envelope", async () => {
  const response = await speech(ELEVEN + "/liam", { voice: "sarah", response_format: "json" });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    audio: Buffer.from(AUDIO).toString("base64"), format: "mp3",
  });
  expect(requestBody()).toEqual({ model: ELEVEN, input: INPUT, voice: "liam", response_format: "mp3" });
});

it("advertises the models and chooses a documented default voice when available", async () => {
  const response = await speech(ELEVEN);

  expect(response.status).toBe(200);
  expect(requestBody().voice).toBe("george");
  for (const id of [FISH, ELEVEN]) {
    expect(PROVIDER_MODELS.openrouter).toContainEqual(expect.objectContaining({ id, kind: "tts" }));
  }
  expect(getTtsVoicesForModel("openrouter", ELEVEN)).toContainEqual(expect.objectContaining({ id: "liam" }));
  expect(getTtsVoicesForModel("openrouter", FISH)).toEqual([]);
});
