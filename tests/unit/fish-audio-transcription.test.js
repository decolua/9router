import { beforeEach, afterEach, expect, it, vi } from "vitest";

const { account, mark, upload, access } = vi.hoisted(() => ({
  account: vi.fn(), mark: vi.fn(), upload: vi.fn(), access: vi.fn(),
}));
vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({}),
  getCustomModels: async () => [{ type: "stt", providerAlias: "fish-audio", id: "transcribe-2-pro", transport: "gemini-live" }],
}));
vi.mock("@/sse/services/auth.js", () => ({
  extractApiKey: vi.fn(), isValidApiKey: vi.fn(), getProviderCredentials: account,
  markAccountUnavailable: mark, clearAccountError: vi.fn(),
}));
vi.mock("@/sse/services/keyAccess.js", () => ({ getKeyAccessContext: vi.fn(), enforceKeyAccessResolved: access }));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: vi.fn() }));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: upload }));

import { POST } from "@/app/api/v1/audio/transcriptions/route.js";
import { AI_PROVIDERS } from "@/shared/constants/providers";
import { PROVIDER_MODELS } from "open-sse/config/providerModels.js";

const audio = new File(["RIFF"], "sample.wav", { type: "audio/wav" });
const transcript = {
  text: "Hello", language_code: "en", duration: 1.2, request_id: "internal",
  segments: [{ text: "Hello", start: 0.1, end: 0.6 }, { text: "bad", start: 1, end: 0 }],
};

function send(fields = {}, signal) {
  const body = new FormData();
  for (const [key, value] of Object.entries({ model: "fish/transcribe-2-pro", file: audio, ...fields })) {
    for (const part of [value].flat()) body.append(key, part);
  }
  return POST(new Request("http://localhost/v1/audio/transcriptions", { method: "POST", body, signal }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected direct fetch")));
  account.mockResolvedValue({
    apiKey: "fixture", connectionId: "ok", accessToken: "unused",
    providerSpecificData: { baseUrl: "https://ignored.invalid", strictProxy: true },
  });
  mark.mockResolvedValue({ shouldFallback: false });
  upload.mockImplementation(async () => Response.json(transcript));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("advertises only the supported Pro model alongside the existing TTS catalog", () => {
  expect(PROVIDER_MODELS.fish.filter(m => m.kind === "stt").map(m => m.id)).toEqual(["transcribe-2-pro"]);
  expect(AI_PROVIDERS["fish-audio"].ttsConfig.baseUrl).toBe("https://api.fish.audio/v1/tts");
});

it("pins the endpoint, model header and account proxy, and maps word times in seconds", async () => {
  const response = await send({
    language: "en", response_format: "verbose_json", "timestamp_granularities[]": "word",
    keyterms: ["Alice", "A7"], text_format: "spoken", verbatim: "true",
    audio: "https://ignored.invalid", Authorization: "ignored", ignore_timestamps: "true",
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ text: "Hello", duration: 1.2, language: "en", words: [{ word: "Hello", start: 0.1, end: 0.6 }] });
  expect(account).toHaveBeenCalledWith("fish-audio", expect.any(Set), "transcribe-2-pro", { authType: "apikey" });
  const [url, options, proxy] = upload.mock.lastCall;
  expect(url).toBe("https://api.fish.audio/v1/asr");
  expect(options).toMatchObject({ method: "POST", redirect: "error", signal: expect.any(AbortSignal) });
  expect(options.headers).toEqual({ Authorization: "Bearer fixture", model: "transcribe-2-pro" });
  expect(proxy.strictProxy).toBe(true);
  expect(Object.fromEntries(options.body)).toEqual({
    audio: expect.anything(), language: "en", diarize: "false", ignore_timestamps: "false",
    keyterms: "A7", text_format: "spoken", verbatim: "true",
  });
  expect(options.body.getAll("keyterms")).toEqual(["Alice", "A7"]);
  expect(await options.body.get("audio").text()).toBe("RIFF");
});

it("supports the full provider id, default JSON, plain text, and silence", async () => {
  expect(await (await send({ model: "fish-audio/transcribe-2-pro" })).json()).toEqual({ text: "Hello" });
  expect(upload.mock.lastCall[1].body.get("ignore_timestamps")).toBe("true");
  upload.mockResolvedValueOnce(Response.json({ text: "" }));
  const plain = await send({ response_format: "text" });
  expect(plain.headers.get("content-type")).toContain("text/plain");
  expect(await plain.text()).toBe("");
});

it.each([
  { model: "fish/transcribe-1" }, { model: "fish/Transcribe-2-Pro" }, { model: "fish/s2-pro" },
  { file: "invalid" }, { file: new File([], "empty.wav") }, { stream: "true" },
  { response_format: "vtt" }, { timestamp_granularities: "segment" }, { verbatim: "1" },
  { text_format: "unknown" }, { language: ["en", "ja"] }, { keyterms: Array(129).fill("a") },
])("rejects malformed or unsupported input before upload (%#)", async fields => {
  expect((await send(fields)).status).toBe(400);
  expect(upload).not.toHaveBeenCalled();
  expect(mark).not.toHaveBeenCalled();
});

it("enforces key access before lookup and never substitutes OAuth credentials", async () => {
  access.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect((await send()).status).toBe(403);
  expect(account).not.toHaveBeenCalled();
  account.mockResolvedValueOnce({ accessToken: "unused" });
  expect((await send()).status).toBe(401);
  expect(upload).not.toHaveBeenCalled();
});

it("rebuilds the multipart body with the next account on rate limits", async () => {
  account.mockResolvedValueOnce({ apiKey: "first", connectionId: "limited" });
  upload.mockResolvedValueOnce(new Response(null, { status: 429 }));
  mark.mockResolvedValueOnce({ shouldFallback: true });
  expect((await send()).status).toBe(200);
  expect(account.mock.lastCall[1].has("limited")).toBe(true);
  expect(upload.mock.calls.map(c => c[1].headers.Authorization)).toEqual(["Bearer first", "Bearer fixture"]);
  expect(upload.mock.calls[0][1].body).not.toBe(upload.mock.calls[1][1].body);
});

it("keeps client errors off account cooldowns and sanitizes upstream failures", async () => {
  upload.mockResolvedValueOnce(new Response("private", { status: 413 }))
    .mockResolvedValueOnce(Response.json({ message: "private" }))
    .mockRejectedValueOnce(new Error("private"));
  for (const status of [413, 502, 502]) {
    const response = await send();
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain("private");
    if (status === 413) expect(mark).not.toHaveBeenCalled();
  }
});

it("honors cancellation and timeouts without retrying", async () => {
  expect((await send({}, AbortSignal.abort())).status).toBe(504);
  expect(upload).not.toHaveBeenCalled();
  const timeout = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
  upload.mockImplementationOnce(async (_, options) => {
    timeout.abort();
    options.signal.throwIfAborted();
    return Response.json(transcript);
  });
  expect((await send()).status).toBe(504);
  expect(mark).not.toHaveBeenCalled();
});
