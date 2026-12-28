import { beforeEach, expect, it, vi } from "vitest";

const { credentials, unavailable, fetchAudio, access } = vi.hoisted(() => ({
  credentials: vi.fn(), unavailable: vi.fn(), fetchAudio: vi.fn(), access: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({}), getCustomModels: async () => [] }));
vi.mock("@/sse/services/auth.js", () => ({
  extractApiKey: vi.fn(), isValidApiKey: vi.fn(), getProviderCredentials: credentials,
  markAccountUnavailable: unavailable, clearAccountError: vi.fn(),
}));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: async id => ({ provider: "inworld", model: id.split("/")[1] }),
}));
vi.mock("@/sse/services/keyAccess.js", () => ({ getKeyAccessContext: vi.fn(), enforceKeyAccessResolved: access }));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: vi.fn() }));
vi.mock("@/lib/network/connectionProxy.js", () => ({ resolveConnectionProxyConfig: async () => ({ strictProxy: true }) }));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: fetchAudio }));

import { POST } from "@/app/api/v1/audio/transcriptions/route.js";
import { PROVIDER_MODELS } from "open-sse/config/providerModels.js";
import { AI_PROVIDERS } from "@/shared/constants/providers";

const id = "inworld/inworld-stt-1.5";
const audio = new File(["RIFF"], "sample.wav", { type: "audio/wav" });
const result = {
  transcription: { transcript: "سلام", isFinal: true, wordTimestamps: [{ word: "سلام", startTimeMs: 50, endTimeMs: 850 }] },
  usage: { modelId: id, transcribedAudioMs: 1200 },
};

async function send(fields = {}, signal) {
  const form = new FormData();
  for (const [key, value] of Object.entries({ model: id, file: audio, ...fields })) form.set(key, value);
  return POST(new Request("http://localhost/v1/audio/transcriptions", { method: "POST", body: form, signal }));
}

beforeEach(() => {
  vi.resetAllMocks();
  credentials.mockResolvedValue({
    apiKey: "fixture", connectionId: "one", providerSpecificData: { baseUrl: "https://ignored.invalid" },
  });
  fetchAudio.mockImplementation(async () => Response.json(result));
  unavailable.mockResolvedValue({ shouldFallback: false });
});

it("adds both transcription models without changing the existing speech endpoint", () => {
  expect(PROVIDER_MODELS.inworld.filter(m => m.kind === "stt").map(m => m.id)).toEqual(["inworld-stt-1.5", "inworld-stt-1"]);
  expect(AI_PROVIDERS.inworld.ttsConfig.baseUrl).toBe("https://api.inworld.ai/tts/v1/voice");
});

it("sends the config part first, scopes the key, and maps milliseconds to seconds", async () => {
  const response = await send({ language: "fa", response_format: "verbose_json", "timestamp_granularities[]": "word" });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ text: "سلام", duration: 1.2, words: [{ word: "سلام", start: 0.05, end: 0.85 }] });
  expect(credentials).toHaveBeenCalledWith("inworld", expect.any(Set), "inworld-stt-1.5", { authType: "apikey" });
  const [url, options, proxy] = fetchAudio.mock.lastCall;
  expect(url).toBe("https://api.inworld.ai/stt/v1/transcribe");
  expect(proxy.strictProxy).toBe(true);
  expect(options).toMatchObject({ method: "POST", headers: { Authorization: "Basic fixture" }, redirect: "error" });
  expect([...options.body.keys()]).toEqual(["transcribeConfig", "file"]);
  const config = options.body.get("transcribeConfig");
  expect(config.type).toBe("application/json");
  expect(JSON.parse(await config.text())).toEqual({
    modelId: id, audioEncoding: "AUTO_DETECT", language: "fa", includeWordTimestamps: true,
  });
  expect(await options.body.get("file").text()).toBe("RIFF");
  expect(options.signal).toBeInstanceOf(AbortSignal);
});

it("maps the previous model without inventing timestamps, language or usage", async () => {
  fetchAudio.mockResolvedValueOnce(Response.json({ transcription: { transcript: "" }, usage: null }));
  expect(await (await send({ model: "inworld/inworld-stt-1" })).json()).toEqual({ text: "" });
  const config = fetchAudio.mock.lastCall[1].body.get("transcribeConfig");
  expect(JSON.parse(await config.text())).toEqual({ modelId: "inworld/inworld-stt-1", audioEncoding: "AUTO_DETECT" });
  const plain = await send({ response_format: "text" });
  expect(plain.headers.get("content-type")).toContain("text/plain");
  expect(await plain.text()).toBe("سلام");
});

it.each([
  { stream: "true" }, { response_format: "srt" }, { timestamp_granularities: "segment" },
  { model: "inworld/unlisted" }, { file: "invalid" }, { file: new File([], "empty.wav") },
])("rejects unsupported input locally, case %#", async fields => {
  expect((await send(fields)).status).toBe(400);
  expect(unavailable).not.toHaveBeenCalled();
  expect(fetchAudio).not.toHaveBeenCalled();
});

it("keeps denied requests away from credentials and audio uploads", async () => {
  access.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect((await send()).status).toBe(403);
  expect(credentials).not.toHaveBeenCalled();
  expect(fetchAudio).not.toHaveBeenCalled();
});

it("does not rotate keys on bad audio, or echo upstream error details", async () => {
  fetchAudio.mockResolvedValueOnce(Response.json({ message: "private input" }, { status: 400 }));
  const response = await send();
  expect(response.status).toBe(400);
  expect(await response.text()).not.toContain("private input");
  expect(unavailable).not.toHaveBeenCalled();
});

it("rebuilds the upload with the next account after rate limiting", async () => {
  credentials.mockResolvedValueOnce({ apiKey: "first", connectionId: "limited" });
  fetchAudio.mockResolvedValueOnce(new Response(null, { status: 429 }));
  unavailable.mockResolvedValueOnce({ shouldFallback: true });
  expect(await (await send()).json()).toEqual({ text: "سلام" });
  expect(credentials.mock.lastCall[1].has("limited")).toBe(true);
  expect(fetchAudio.mock.calls.map(c => c[1].headers.Authorization)).toEqual(["Basic first", "Basic fixture"]);
});

it("rejects malformed or partial results and hides transport errors", async () => {
  fetchAudio.mockResolvedValueOnce(Response.json({ transcription: {} }))
    .mockResolvedValueOnce(Response.json({ transcription: { transcript: "partial", isFinal: false } }))
    .mockRejectedValueOnce(new Error("private input"));
  for (let i = 0; i < 3; i++) {
    const response = await send();
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("private input");
  }
});

it("does not upload with a cancelled signal", async () => {
  expect((await send({}, AbortSignal.abort())).status).toBe(504);
  expect(fetchAudio).not.toHaveBeenCalled();
  expect(unavailable).not.toHaveBeenCalled();
});

it("rejects files that already reach the request limit before multipart overhead", async () => {
  const file = new File([new Uint8Array(16 * 1024 * 1024)], "large.wav");
  expect((await send({ file })).status).toBe(413);
  expect(unavailable).not.toHaveBeenCalled();
  expect(fetchAudio).not.toHaveBeenCalled();
});
