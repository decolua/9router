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
import { enforceKeyAccessResolved } from "@/sse/services/keyAccess.js";
import { PROVIDER_MODELS } from "open-sse/config/providerModels.js";

const model = "grok-voice-transcribe-2.0";
const transcript = {
  text: "سلام", language: "fa", duration: 1.2,
  words: [{ text: "سلام", start: 0.1, end: 0.9, speaker: 0 }],
};

function send(fields = {}) {
  const form = new FormData();
  form.append("model", `xai/${model}`);
  form.append("file", new File([new Uint8Array([1, 2, 3])], "sample.wav", { type: "audio/wav" }));
  for (const [key, values] of Object.entries(fields)) {
    for (const value of Array.isArray(values) ? values : [values]) form.append(key, value);
  }
  return POST(new Request("http://localhost/v1/audio/transcriptions", { method: "POST", body: form }));
}

beforeEach(() => {
  vi.resetAllMocks();
  getCredentials.mockResolvedValue({
    connectionId: "xai-1", apiKey: "fixture-key",
    providerSpecificData: { baseUrl: "https://example.invalid/ignore" },
  });
  proxyFetch.mockImplementation(async () => Response.json(transcript));
});

it("advertises file transcription and sends native options before the file to the first-party API", async () => {
  expect(PROVIDER_MODELS.xai).toContainEqual(expect.objectContaining({ id: model, kind: "stt" }));
  const response = await send({
    language: "fa", diarize: "true", keyterm: ["Term A", "Term B"], redact: ["pii", "pci"],
    response_format: "verbose_json", "timestamp_granularities[]": "word", url: "https://example.invalid/audio",
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ...transcript, words: [{ ...transcript.words[0], word: "سلام" }] });
  expect(getCredentials).toHaveBeenCalledWith("xai", expect.any(Set), model, { authType: "apikey", requiredConnectionId: null, preferredConnectionId: null, allowedConnectionIds: null });
  const [url, options, proxy] = proxyFetch.mock.lastCall;
  expect(url).toBe("https://api.x.ai/v1/stt");
  expect(options).toMatchObject({ method: "POST", headers: { Authorization: "Bearer fixture-key" }, redirect: "error" });
  expect(proxy).toEqual({ proxyPoolId: "pool-1", strictProxy: true });
  expect([...options.body.keys()]).toEqual(["model", "language", "diarize", "keyterm", "keyterm", "redact", "redact", "file"]);
  expect(options.body.getAll("keyterm")).toEqual(["Term A", "Term B"]);
  expect(options.body.getAll("redact")).toEqual(["pii", "pci"]);
  expect(options.body.get("model")).toBe(model);
  expect(options.body.get("file").name).toBe("sample.wav");
});

it("returns native JSON and plain text", async () => {
  expect(await (await send()).json()).toEqual(transcript);
  const response = await send({ response_format: "text" });
  expect(response.headers.get("content-type")).toMatch(/^text\/plain/);
  expect(await response.text()).toBe(transcript.text);
});

it("rejects unsupported arguments and invalid redaction options without calling the provider", async () => {
  expect((await send({ stream: "true" })).status).toBe(400);
  expect((await send({ "timestamp_granularities[]": "segment" })).status).toBe(400);
  expect((await send({ redact: new File(["pii"], "redact.txt") })).status).toBe(400);
  expect(proxyFetch).not.toHaveBeenCalled();
  expect(markUnavailable).not.toHaveBeenCalled();
});

it("enforces the router key model policy before resolving xAI credentials", async () => {
  enforceKeyAccessResolved.mockResolvedValueOnce(Response.json({ error: "Denied" }, { status: 403 }));
  expect((await send()).status).toBe(403);
  expect(getCredentials).not.toHaveBeenCalled();
  expect(proxyFetch).not.toHaveBeenCalled();
});

it("preserves upstream redaction failures without forwarding their body", async () => {
  proxyFetch.mockResolvedValueOnce(new Response("fixture sensitive upstream error", { status: 503 }));
  markUnavailable.mockResolvedValueOnce({ shouldFallback: false });
  const response = await send({ redact: "pii" });
  expect(response.status).toBe(503);
  expect(await response.text()).toContain("xAI transcription request failed");
});
