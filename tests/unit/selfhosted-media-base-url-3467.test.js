// Regression for #3467: the runtime of selfhosted-stt, selfhosted-tts and
// selfhosted-embedding already reads providerSpecificData.baseUrl, and their
// own registry auth hints told operators to set it — but the dashboard had no
// field that wrote it. Connections created in the UI silently fell back to
// localhost, which inside Docker is the 9router container itself.
//
// A real-world case: pointing selfhosted-stt at an OpenAI-compatible gateway
// such as https://openrouter.ai/api/v1/audio/transcriptions previously required
// editing providerConnections.data in SQLite by hand.
import { afterEach, describe, expect, it, vi } from "vitest";
import { AI_PROVIDERS } from "../../src/shared/constants/providers.js";
import REGISTRY from "../../open-sse/providers/registry/index.js";
import { withConnectionBaseUrl } from "../../src/shared/utils/connectionBaseUrl.js";
import { normalizeProviderSpecificData } from "../../src/lib/providerNormalization.js";
import { handleSttCore } from "../../open-sse/handlers/sttCore.js";
import selfhostedTts from "../../open-sse/handlers/ttsProviders/selfhostedTts.js";

const BASE_URL_PROVIDERS = ["selfhosted-stt", "selfhosted-tts", "selfhosted-embedding"];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("connectionBaseUrl - registry and dashboard whitelist", () => {
  it.each(BASE_URL_PROVIDERS)("%s declares the field and carries it through AI_PROVIDERS", (id) => {
    const entry = AI_PROVIDERS[id];
    expect(entry.connectionBaseUrl).toEqual({
      label: expect.any(String),
      placeholder: expect.any(String),
      hint: expect.any(String),
    });
    const registryEntry = REGISTRY.find((r) => r.id === id);
    expect(registryEntry.auth.apiKey.text).not.toContain("providerSpecificData.baseUrl");
  });

  it.each(["openai", "ollama-local"])("%s does not gain the field", (id) => {
    expect(AI_PROVIDERS[id].connectionBaseUrl).toBeUndefined();
  });
});

describe("withConnectionBaseUrl - add and edit payload construction", () => {
  it("trims and stores the endpoint on add", () => {
    expect(withConnectionBaseUrl(undefined, "  https://openrouter.ai/api/v1/audio/transcriptions  "))
      .toEqual({ baseUrl: "https://openrouter.ai/api/v1/audio/transcriptions" });
  });

  it("saves nothing when the field is left blank on add", () => {
    expect(withConnectionBaseUrl(undefined, "")).toBeUndefined();
    expect(withConnectionBaseUrl(undefined, "   ")).toBeUndefined();
  });

  it("merges into existing providerSpecificData without mutating it and keeps proxy settings", () => {
    const existing = { connectionProxyEnabled: true, connectionProxyUrl: "http://proxy:8080" };
    const result = withConnectionBaseUrl(existing, "http://ai-gateway:8100/v1/audio/transcriptions");
    expect(result).toEqual({
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://proxy:8080",
      baseUrl: "http://ai-gateway:8100/v1/audio/transcriptions",
    });
    expect(existing).toEqual({ connectionProxyEnabled: true, connectionProxyUrl: "http://proxy:8080" });
  });

  it("sends the null removal marker when an edit clears a saved Base URL", () => {
    expect(withConnectionBaseUrl({ baseUrl: "http://old:8080/v1", region: "eu" }, "", { clearMarker: true }))
      .toEqual({ baseUrl: null, region: "eu" });
    expect(withConnectionBaseUrl({ baseUrl: "http://old:8080/v1" }, "", { clearMarker: true }))
      .toEqual({ baseUrl: null });
  });

  it("returns undefined when neither a Base URL nor other settings remain", () => {
    expect(withConnectionBaseUrl({}, "", { clearMarker: true })).toBeUndefined();
  });

  it("survives normalizeProviderSpecificData on POST /api/providers", () => {
    const psd = withConnectionBaseUrl(undefined, "https://openrouter.ai/api/v1/audio/transcriptions");
    expect(normalizeProviderSpecificData("selfhosted-stt", {}, psd)).toEqual(psd);
  });
});

describe("saved Base URL reaches the runtime endpoint", () => {
  it("sttCore POSTs to the connection's transcriptions URL", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ text: "fictitious transcript" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);

    const saved = withConnectionBaseUrl(undefined, "  https://openrouter.ai/api/v1/audio/transcriptions  ");
    const fd = new FormData();
    fd.append("file", new Blob(["fake-audio"], { type: "audio/wav" }), "test.wav");

    const result = await handleSttCore({
      provider: "selfhosted-stt",
      model: "whisper-1",
      formData: fd,
      credentials: { apiKey: "test-key", providerSpecificData: saved },
      sttConfig: AI_PROVIDERS["selfhosted-stt"].sttConfig,
    });

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer test-key");
    expect(fetchMock.mock.calls[0][1].body.get("model")).toBe("whisper-1");
  });

  it("sttCore still uses the registry default when no Base URL is set", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ text: "fictitious transcript" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);

    const fd = new FormData();
    fd.append("file", new Blob(["fake-audio"], { type: "audio/wav" }), "test.wav");

    await handleSttCore({
      provider: "selfhosted-stt",
      model: "whisper-1",
      formData: fd,
      credentials: { apiKey: "test-key" },
      sttConfig: AI_PROVIDERS["selfhosted-stt"].sttConfig,
    });

    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:8080/v1/audio/transcriptions");
  });

  it("selfhostedTts.synthesize POSTs to the saved server root", async () => {
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const saved = withConnectionBaseUrl(undefined, "  http://ai-gateway:8100  ");
    const result = await selfhostedTts.synthesize("hello", "kokoro/af_heart", {
      apiKey: "test-key",
      providerSpecificData: saved,
    });

    expect(result.base64).toBeTruthy();
    expect(fetchMock.mock.calls[0][0]).toBe("http://ai-gateway:8100/v1/audio/speech");
  });
});
