import { beforeEach, expect, it, vi } from "vitest";

const { getCredentials, markUnavailable, proxyFetch } = vi.hoisted(() => ({
  getCredentials: vi.fn(), markUnavailable: vi.fn(), proxyFetch: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({ requireApiKey: false }), getCustomModels: async () => [] }));
vi.mock("@/sse/services/auth.js", () => ({
  extractApiKey: vi.fn(), isValidApiKey: vi.fn(), getProviderCredentials: getCredentials,
  markAccountUnavailable: markUnavailable, clearAccountError: vi.fn(),
}));
vi.mock("@/sse/services/model.js", () => ({
  async getModelInfo(id) {
    const [provider, model] = id.split("/");
    return { provider, model };
  },
}));
vi.mock("@/sse/services/keyAccess.js", () => ({ getKeyAccessContext: vi.fn(), enforceKeyAccessResolved: vi.fn() }));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: vi.fn() }));
vi.mock("@/lib/network/connectionProxy.js", () => ({
  resolveConnectionProxyConfig: async () => ({ proxyPoolId: "pool-1", strictProxy: true }),
}));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: proxyFetch }));

import { POST } from "@/app/api/v1/audio/transcriptions/route.js";
import { PROVIDER_MODELS } from "open-sse/config/providerModels.js";

const model = "voxtral-mini-transcribe-3-0";
const transcript = {
  text: "hello", model, language: "en",
  segments: [{ text: "hello", start: 0.1, end: 0.9, speaker_id: "speaker_1" }],
  usage: { prompt_audio_seconds: 1 },
};

function send(fields = {}) {
  const form = new FormData();
  form.append("model", `mistral/${model}`);
  form.append("file", new File([new Uint8Array([1, 2, 3])], "sample.wav", { type: "audio/wav" }));
  for (const [key, value] of Object.entries(fields)) {
    for (const entry of Array.isArray(value) ? value : [value]) form.append(key, entry);
  }
  return POST(new Request("http://localhost/v1/audio/transcriptions", { method: "POST", body: form }));
}

beforeEach(() => {
  vi.resetAllMocks();
  getCredentials.mockResolvedValue({ connectionId: "mistral-1", apiKey: "provider-secret",
    providerSpecificData: { baseUrl: "https://example.invalid/ignore" } });
  proxyFetch.mockImplementation(async () => Response.json(transcript));
});

it("advertises both file models and transcribes through the existing route with native multipart parameters", async () => {
  const catalog = PROVIDER_MODELS.mistral.filter(({ kind }) => kind === "stt");
  expect(catalog.map(({ id }) => id)).toEqual(expect.arrayContaining([model, "voxtral-small-transcribe-3-0"]));
  const response = await send({ language: "en", context_bias: ["Northwind", "Alpine"], prompt: "ignore",
    diarize: "true", response_format: "verbose_json", "timestamp_granularities[]": "segment" });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ...transcript, duration: 1, segments: [{ id: 0, ...transcript.segments[0] }] });
  expect(getCredentials).toHaveBeenCalledWith("mistral", expect.any(Set), model);
  const [url, options, proxy] = proxyFetch.mock.calls[0];
  expect(url).toBe("https://api.mistral.ai/v1/audio/transcriptions");
  expect(options.headers).toEqual({ Authorization: "Bearer provider-secret" });
  expect(proxy).toMatchObject({ proxyPoolId: "pool-1", strictProxy: true });
  expect(options.body.get("file").name).toBe("sample.wav");
  expect(options.body.get("model")).toBe(model);
  expect(options.body.get("language")).toBe("en");
  expect(options.body.get("diarize")).toBe("true");
  expect(options.body.getAll("timestamp_granularities")).toEqual(["segment"]);
  expect(options.body.getAll("context_bias")).toEqual(["Northwind", "Alpine"]);
  expect(options.body.has("response_format")).toBe(false);
  expect(options.body.has("prompt")).toBe(false);
});

it("supports native JSON and plain text and maps a standard prompt to context bias", async () => {
  const json = await send();
  expect(await json.json()).toEqual(transcript);
  const plain = await send({ response_format: "text", prompt: "A term to recognize" });
  expect(plain.headers.get("content-type")).toMatch(/^text\/plain/);
  expect(await plain.text()).toBe("hello");
  expect(proxyFetch.mock.calls[1][1].body.get("context_bias")).toBe("A term to recognize");
});

it("rejects streaming and word timestamps without calling the provider or disabling its account", async () => {
  expect((await send({ stream: "true" })).status).toBe(400);
  expect((await send({ "timestamp_granularities[]": "word" })).status).toBe(400);
  expect(proxyFetch).not.toHaveBeenCalled();
  expect(markUnavailable).not.toHaveBeenCalled();
});
