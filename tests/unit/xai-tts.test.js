import { beforeEach, expect, it, vi } from "vitest";

const { getCredentials, proxyFetch } = vi.hoisted(() => ({
  getCredentials: vi.fn(),
  proxyFetch: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({ requireApiKey: false }) }));
vi.mock("@/sse/services/auth.js", () => ({
  extractApiKey: vi.fn(),
  isValidApiKey: vi.fn(),
  getProviderCredentials: getCredentials,
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
  clearAccountError: vi.fn(),
}));
vi.mock("@/sse/services/model.js", () => ({
  getComboModels: vi.fn(),
  getModelInfo: async (id) => ({ provider: "xai", model: id.slice(4) }),
}));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: vi.fn(),
  enforceKeyAccess: vi.fn(),
}));
vi.mock("open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...await importOriginal(),
  proxyAwareFetch: proxyFetch,
}));

import { POST } from "@/app/api/v1/audio/speech/route.js";
import { PROVIDER_MEDIA } from "open-sse/providers/index.js";
import { PROVIDER_MODELS } from "open-sse/config/providerModels.js";

const audio = Uint8Array.of(17, 26, 42);

function synthesize(fields = {}) {
  return POST(new Request("http://router.test/v1/audio/speech", {
    method: "POST",
    body: JSON.stringify({ model: "xai/grok-tts", input: "Testing speech", ...fields }),
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  getCredentials.mockResolvedValue({
    apiKey: "xai-test-key",
    connectionId: "connection",
    providerSpecificData: { connectionProxyPoolId: "speech-pool", strictProxy: true },
  });
  proxyFetch.mockImplementation(async () => new Response(audio));
});

it("advertises the speech model and returns MP3 using the official key and endpoint", async () => {
  expect(PROVIDER_MODELS.xai).toContainEqual(expect.objectContaining({ id: "grok-tts", kind: "tts" }));
  expect(PROVIDER_MEDIA.xai.serviceKinds).toContain("tts");

  const response = await synthesize();
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("audio/mpeg");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(audio);
  expect(getCredentials).toHaveBeenCalledWith(
    "xai", expect.any(Set), "grok-tts", { authType: "apikey", requiredConnectionId: null, preferredConnectionId: null, allowedConnectionIds: null }
  );
  const [url, options, proxyOptions] = proxyFetch.mock.calls[0];
  expect(url).toBe("https://api.x.ai/v1/tts");
  expect(options.headers.Authorization).toBe("Bearer xai-test-key");
  expect(options.redirect).toBe("error");
  expect(proxyOptions).toMatchObject({ proxyPoolId: "speech-pool", strictProxy: true });
  expect(JSON.parse(options.body)).toEqual({
    text: "Testing speech",
    voice_id: "eve",
    language: "auto",
    output_format: { codec: "mp3" },
  });
});

it("forwards codec, voice, timing and pronunciation options", async () => {
  const withTimestamps = { audio: "ERoq", timestamps: { graph_chars: ["T"], graph_times: [0] } };
  proxyFetch.mockResolvedValueOnce(Response.json(withTimestamps));

  const response = await synthesize({
    model: "xai/grok-tts/ara",
    language: "en",
    response_format: "wav",
    output_format: { sample_rate: 48000 },
    speed: 1.2,
    with_timestamps: true,
    replace: { Northwind: "North wind" },
  });

  expect(await response.json()).toEqual(withTimestamps);
  expect(JSON.parse(proxyFetch.mock.calls[0][1].body)).toEqual({
    text: "Testing speech",
    voice_id: "ara",
    language: "en",
    output_format: { codec: "wav", sample_rate: 48000 },
    speed: 1.2,
    with_timestamps: true,
    replace: { Northwind: "North wind" },
  });
});

it("provides the existing base64 JSON response when timestamps were omitted", async () => {
  const response = await synthesize({
    response_format: "json",
    output_format: { codec: "alaw" },
    voice: "custom-voice",
  });
  expect(await response.json()).toEqual({ audio: "ERoq", format: "alaw" });
  expect(JSON.parse(proxyFetch.mock.calls[0][1].body).voice_id).toBe("custom-voice");
});

it("rejects a chat model or unsupported codec before sending speech", async () => {
  expect((await synthesize({ model: "xai/grok-4" })).status).toBe(400);
  expect((await synthesize({ response_format: "flac" })).status).toBe(400);
  expect(proxyFetch).not.toHaveBeenCalled();
});
