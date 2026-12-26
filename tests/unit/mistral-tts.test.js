import { beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
  keys: {},
  getProviderCredentials: vi.fn(),
  proxyAwareFetch: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: true }),
  getModelAliases: async () => ({}),
  getComboByName: async () => null,
  getProviderNodes: async () => [],
  getProviderConnections: async () => [],
}));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async (key) => fixtures.keys[key] ?? null }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [] }));
vi.mock("@/sse/services/auth.js", () => ({
  extractApiKey: (request) => request.headers.get("Authorization")?.replace(/^Bearer /, ""),
  isValidApiKey: async (key) => fixtures.keys[key]?.isActive === true,
  getProviderCredentials: fixtures.getProviderCredentials,
  markAccountUnavailable: async () => ({ shouldFallback: false }),
  clearAccountError: async () => {},
}));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: fixtures.proxyAwareFetch }));
vi.mock("open-sse/config/runtimeConfig.js", async (importOriginal) => ({
  ...await importOriginal(),
  FETCH_CONNECT_TIMEOUT_MS: 30,
}));

const { POST } = await import("../../src/app/api/v1/audio/speech/route.js");

const modelId = "voxtral-mini-tts-3-0";
const model = `mistral/${modelId}`;
const text = "Your order has shipped.";
const audio = "YXVkaW8=";

function speak(body, key = "router-key") {
  return POST(new Request("http://localhost/v1/audio/speech", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, input: text, ...body }),
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  fixtures.keys = {
    "router-key": { id: "open", isActive: true, access: { restricted: false, allow: [] } },
    "speech-key": { id: "speech", isActive: true, access: { restricted: true, allow: [model] } },
    "other-key": { id: "other", isActive: true, access: { restricted: true, allow: ["mistral/codestral-latest"] } },
  };
  fixtures.getProviderCredentials.mockResolvedValue({
    apiKey: "mistral-key",
    baseUrl: "https://example.test/",
    providerSpecificData: { connectionProxyPoolId: "proxy-1", strictProxy: true },
  });
  fixtures.proxyAwareFetch.mockResolvedValue(Response.json({ audio_data: audio }));
});

describe("Mistral at POST /v1/audio/speech", () => {
  it("sends Voxtral speech to the official endpoint and returns decoded audio", async () => {
    const response = await speak({ voice: "gb_jane_neutral", response_format: "wav", watermarking: true }, "speech-key");
    expect(fixtures.getProviderCredentials).toHaveBeenCalledWith("mistral", new Set(), modelId);
    const [url, request, proxy] = fixtures.proxyAwareFetch.mock.calls[0];
    expect(url).toBe("https://api.mistral.ai/v1/audio/speech");
    expect(request).toMatchObject({ method: "POST", redirect: "error" });
    expect(request.headers.Authorization).toBe("Bearer mistral-key");
    expect(JSON.parse(request.body)).toEqual({
      model: modelId, input: text, voice_id: "gb_jane_neutral", response_format: "wav", watermarking: true,
    });
    expect(proxy).toMatchObject({ proxyPoolId: "proxy-1", strictProxy: true });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("audio/wav");
    expect(await response.text()).toBe("audio");
  });

  it("supports the model/voice convention and the gateway's JSON audio format", async () => {
    const response = await speak({ model: `${model}/saved_voice`, response_format: "json" });
    expect(JSON.parse(fixtures.proxyAwareFetch.mock.calls[0][1].body)).toEqual({
      model: modelId, input: text, voice_id: "saved_voice", response_format: "mp3",
    });
    expect(await response.json()).toEqual({ audio, format: "mp3" });
  });

  it("passes through Mistral's native speech events when HTTP streaming is requested", async () => {
    const events = `event: speech.audio.delta\ndata: {"audio_data":"${audio}"}\n\nevent: speech.audio.done\ndata: {"usage":{}}\n\n`;
    fixtures.proxyAwareFetch.mockResolvedValue(new Response(events, { headers: { "Content-Type": "text/event-stream" } }));

    const response = await speak({ stream: true });
    const [, request] = fixtures.proxyAwareFetch.mock.calls[0];
    expect(request.headers.Accept).toBe("text/event-stream");
    expect(JSON.parse(request.body)).toMatchObject({ stream: true, voice_id: "gb_jane_neutral" });
    expect(response.headers.get("Content-Type")).toBe("text/event-stream");
    expect(await response.text()).toBe(events);
  });

  it("keeps a speech stream open past the connection deadline after headers arrive", async () => {
    let send;
    fixtures.proxyAwareFetch.mockImplementationOnce(async (_, { signal }) => {
      const body = new ReadableStream({
        start(controller) {
          signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
          send = () => {
            controller.enqueue(new TextEncoder().encode("data: done\n\n"));
            controller.close();
          };
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    });

    const response = await speak({ stream: true });
    await new Promise((resolve) => setTimeout(resolve, 60));
    send();
    expect(await response.text()).toBe("data: done\n\n");
  });

  it("still times out if the speech stream never returns headers", async () => {
    fixtures.proxyAwareFetch.mockImplementationOnce((_, { signal }) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })));
    expect((await speak({ stream: true })).status).toBe(504);
  });

  it("denies a restricted key before selecting provider credentials", async () => {
    expect((await speak({}, "other-key")).status).toBe(403);
    expect(fixtures.getProviderCredentials).not.toHaveBeenCalled();
    expect(fixtures.proxyAwareFetch).not.toHaveBeenCalled();
  });

  it("rejects an unsupported audio format or model without contacting Mistral", async () => {
    expect((await speak({ response_format: "aac" })).status).toBe(400);
    expect((await speak({ model: "mistral/codestral-latest" })).status).toBe(400);
    expect(fixtures.proxyAwareFetch).not.toHaveBeenCalled();
  });

  it("preserves upstream error status without returning private diagnostics", async () => {
    fixtures.proxyAwareFetch.mockResolvedValue(new Response("private diagnostics", { status: 429 }));
    const response = await speak({});
    expect(response.status).toBe(429);
    expect(await response.text()).not.toContain("private diagnostics");
  });

  it("rejects a successful upstream response with no audio", async () => {
    fixtures.proxyAwareFetch.mockResolvedValue(Response.json({ usage: {} }));
    expect((await speak({})).status).toBe(502);
  });
});
