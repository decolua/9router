import { beforeEach, expect, it, vi } from "vitest";

const { credentials, fetchAudio, clearError } = vi.hoisted(() => ({
  credentials: vi.fn(), fetchAudio: vi.fn(), clearError: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: true }),
  getModelAliases: async () => ({}),
  getComboByName: async () => null,
  getProviderNodes: async () => [],
  getProviderConnections: async () => [],
}));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({
  getApiKeyByKey: async (key) => ({
    id: key, isActive: true, access: { restricted: key === "limited", allow: ["deepgram/flux-sienna-en"] },
  }),
}));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [] }));
vi.mock("@/sse/services/auth.js", () => ({
  extractApiKey: (req) => req.headers.get("Authorization")?.slice(7),
  isValidApiKey: async (key) => ["client", "limited"].includes(key),
  getProviderCredentials: credentials,
  clearAccountError: clearError,
  markAccountUnavailable: async () => ({ shouldFallback: false }),
}));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: fetchAudio }));

import { POST } from "@/app/api/v1/audio/speech/route.js";
import { PROVIDER_MEDIA, PROVIDER_MODELS } from "open-sse/providers/index.js";

const model = "deepgram/flux-camille-fr";
const input = "Bonjour !";
function speech(fields = {}, key = "client", signal) {
  return POST(new Request("http://router.test/v1/audio/speech", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, input, ...fields }),
    signal,
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  credentials.mockResolvedValue({
    connectionId: "test", apiKey: "test-key",
    providerSpecificData: { connectionProxyPoolId: "speech", strictProxy: true },
  });
  fetchAudio.mockImplementation(async () =>
    new Response("audio", { headers: { "Content-Type": "audio/mpeg" } }));
});

it("advertises Flux without losing Nova transcription", () => {
  expect(PROVIDER_MEDIA.deepgram.serviceKinds).toEqual(expect.arrayContaining(["stt", "tts"]));
  expect(PROVIDER_MODELS.deepgram).toContainEqual(expect.objectContaining({ id: "flux-sienna-en", kind: "tts" }));
  expect(PROVIDER_MODELS.deepgram).toContainEqual(expect.objectContaining({ id: "nova-3", kind: "stt" }));
});

it("routes a multilingual Flux voice through the selected account and forwards only speech fields", async () => {
  const res = await speech({ speed: 1.1, expressivity: -1, normalize_volume: false, callback: "https://ignored.test" });
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("audio");
  expect(res.headers.get("Content-Type")).toBe("audio/mpeg");
  const [url, init, proxy] = fetchAudio.mock.calls[0];
  const endpoint = new URL(url);
  expect(endpoint.origin + endpoint.pathname).toBe("https://api.deepgram.com/v2/speak");
  expect(Object.fromEntries(endpoint.searchParams)).toEqual({
    model: "flux-camille-fr", encoding: "mp3", speed: "1.1", expressivity: "-1", normalize_volume: "false",
  });
  expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { Authorization: "Token test-key" } });
  expect(JSON.parse(init.body)).toEqual({ text: input });
  expect(proxy).toMatchObject({ proxyPoolId: "speech", strictProxy: true });
  expect(clearError).toHaveBeenCalledOnce();
});

it("keeps English speed limits and supports JSON audio", async () => {
  const res = await speech({ model: "deepgram/flux-sienna-en", speed: 1.5, response_format: "json" }, "limited");
  expect(await res.json()).toEqual({ audio: "YXVkaW8=", format: "mp3" });
});

it("keeps Aura voices on the original endpoint", async () => {
  const res = await speech({ model: "deepgram/aura-2-thalia-en" });
  expect(res.status).toBe(200);
  expect(fetchAudio.mock.calls[0][0]).toMatch(/^https:\/\/api\.deepgram\.com\/v1\/speak\?/);
});

it("requests a linear16 WAV container and accepts dynamic voice IDs", async () => {
  fetchAudio.mockResolvedValueOnce(new Response("RIFF", { headers: { "Content-Type": "audio/wav" } }));
  const res = await speech({ model: "deepgram/flux-ayumi-ja", response_format: "wav", speed: 0.85 });
  expect(res.headers.get("Content-Type")).toBe("audio/wav");
  const url = new URL(fetchAudio.mock.calls[0][0]);
  expect(url.searchParams.get("container")).toBe("wav");
  expect(url.searchParams.get("encoding")).toBe("linear16");
});

it("does not substitute a different voice under an allowed model", async () => {
  const res = await speech({ model: "deepgram/flux-sienna-en", voice: "flux-camille-fr" }, "limited");
  expect(res.status).toBe(400);
  expect(fetchAudio).not.toHaveBeenCalled();
});

it.each([
  { speed: 0.8 }, { speed: 1.11 }, { speed: "1" }, { expressivity: 3 },
  { normalize_volume: 1 }, { input: "a".repeat(2001) }, { model: "deepgram/nova-3" },
  { model: "deepgram/flux-foo-en?callback=x" }, { response_format: "invalid" }, { stream: true },
])("rejects invalid batch options without an upstream request (case %#)", async (fields) => {
  expect((await speech(fields)).status).toBe(400);
  expect(fetchAudio).not.toHaveBeenCalled();
});

it("applies the key allowlist before looking up an account", async () => {
  expect((await speech({}, "limited")).status).toBe(403);
  expect(credentials).not.toHaveBeenCalled();
  expect(fetchAudio).not.toHaveBeenCalled();
});

it("propagates cancellation and hides private upstream diagnostics", async () => {
  const controller = new AbortController();
  fetchAudio.mockResolvedValueOnce(new Response("private diagnostics", { status: 429 }));
  const res = await speech({}, "client", controller.signal);
  controller.abort();
  expect(fetchAudio.mock.calls[0][1].signal.aborted).toBe(true);
  expect(res.status).toBe(429);
  expect(await res.text()).not.toContain("private diagnostics");
  expect(clearError).not.toHaveBeenCalled();
});

it("refuses a JSON acknowledgement instead of audio", async () => {
  fetchAudio.mockResolvedValueOnce(Response.json({ request_id: "test" }));
  expect((await speech()).status).toBe(502);
});
