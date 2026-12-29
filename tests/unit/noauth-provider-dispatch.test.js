import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as localDb from "@/lib/localDb";
import * as usageDb from "@/lib/usageDb.js";
import * as modelService from "@/sse/services/model.js";
import * as keyAccessService from "@/sse/services/keyAccess.js";
import * as ssrfGuard from "@/shared/utils/ssrfGuard.js";
import { AI_PROVIDERS } from "@/shared/constants/providers.js";
import { getProviderCredentials } from "@/sse/services/auth.js";
import { handleSystemone } from "@/sse/handlers/systemone.js";
import { resolveSmartChoice } from "@/sse/services/systemoneRouter.js";
import { handleTts } from "@/sse/handlers/tts.js";
import { handleStt } from "@/sse/handlers/stt.js";
import { handleSearch } from "@/sse/handlers/search.js";
import { handleFetch } from "@/sse/handlers/fetch.js";
import { handleImageGeneration } from "@/sse/handlers/imageGeneration.js";
import { handleVideoCreate } from "@/sse/handlers/videoGeneration.js";

describe("noAuth provider runtime dispatch refusal & sibling provider isolation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(keyAccessService, "getKeyAccessContext").mockResolvedValue(null);
    vi.spyOn(keyAccessService, "enforceKeyAccess").mockResolvedValue(null);
    vi.spyOn(keyAccessService, "enforceKeyAccessResolved").mockResolvedValue(null);
    vi.spyOn(keyAccessService, "enforceKeyAccessProvider").mockResolvedValue(null);
    vi.spyOn(localDb, "getCombos").mockResolvedValue([]);
    vi.spyOn(localDb, "getCustomModels").mockResolvedValue([]);
    vi.spyOn(localDb, "getProviderConnections").mockResolvedValue([]);
    vi.spyOn(usageDb, "saveRequestUsage").mockResolvedValue({});
  });

  afterEach(() => {
    delete AI_PROVIDERS["__test_noauth_fetch__"];
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns null from getProviderCredentials for disabled OpenCode Free (opencode / oc) and virtual credentials when enabled", async () => {
    vi.spyOn(localDb, "getSettings").mockResolvedValue({
      requireApiKey: false,
      disabledProviders: ["opencode"],
      providerStrategies: {},
    });

    await expect(getProviderCredentials("opencode")).resolves.toBeNull();
    await expect(getProviderCredentials("oc")).resolves.toBeNull();

    // Disabling opencode (oc) must not block connected sibling opencode-zen (ocz)
    vi.mocked(localDb.getProviderConnections).mockResolvedValueOnce([
      {
        id: "conn-ocz-1",
        provider: "opencode-zen",
        name: "Zen Key",
        authType: "apikey",
        apiKey: "test-placeholder-key",
        isActive: true,
        testStatus: "active",
      },
    ]);
    const zenCreds = await getProviderCredentials("opencode-zen");
    expect(zenCreds).toMatchObject({
      connectionId: "conn-ocz-1",
    });

    vi.mocked(localDb.getSettings).mockResolvedValue({
      requireApiKey: false,
      disabledProviders: [],
      providerStrategies: {},
    });
    const enabledCreds = await getProviderCredentials("opencode");
    expect(enabledCreds).toMatchObject({
      id: "noauth",
      isActive: true,
      accessToken: "public",
    });
  });

  it("rejects direct POST /v1/systemone to disabled opencode with HTTP 400 before upstream fetch", async () => {
    const fetchMock = vi.fn(() => {
      throw new Error("upstream fetch must not run for disabled provider");
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(localDb, "getSettings").mockResolvedValue({
      requireApiKey: false,
      disabledProviders: ["opencode"],
    });
    vi.spyOn(modelService, "getModelInfo").mockResolvedValueOnce({
      provider: "opencode",
      model: "jev-1.13-free",
    });

    const res = await handleSystemone(
      new Request("http://localhost:20128/v1/systemone", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "opencode/jev-1.13-free",
          state: "direct request",
          questions: { q: { type: "noul", instructions: "test" } },
        }),
      })
    );
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails open to null in resolveSmartChoice when router provider opencode is disabled", async () => {
    const fetchMock = vi.fn(() => {
      throw new Error("upstream fetch must not run for disabled router provider");
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(localDb, "getSettings").mockResolvedValue({
      requireApiKey: false,
      disabledProviders: ["opencode"],
    });
    vi.spyOn(modelService, "getModelInfo").mockResolvedValue({
      provider: "opencode",
      model: "jev-1.13-free",
    });
    const mockLog = { debug: vi.fn(), warn: vi.fn(), info: vi.fn() };

    const choice = await resolveSmartChoice({
      body: { messages: [{ role: "user", content: "Route this query" }] },
      models: ["cx/gpt-5-mini", "ds/deepseek-v4"],
      routerModel: "opencode/jev-1.13-free",
      log: mockLog,
    });

    expect(choice).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects direct requests across all 6 media noAuth handlers with uniform HTTP 400 when disabled", async () => {
    const fetchMock = vi.fn(() => {
      throw new Error("upstream fetch must not run for disabled media noAuth provider");
    });
    vi.stubGlobal("fetch", fetchMock);

    AI_PROVIDERS["__test_noauth_fetch__"] = {
      id: "__test_noauth_fetch__",
      alias: "__test_noauth_fetch__",
      noAuth: true,
      serviceKinds: ["webFetch"],
      fetchConfig: { baseUrl: "https://example.com/fetch" },
    };

    vi.spyOn(localDb, "getSettings").mockResolvedValue({
      requireApiKey: false,
      disabledProviders: [
        "edge-tts",
        "local-device",
        "searxng",
        "__test_noauth_fetch__",
        "sdwebui",
        "veoaifree-web",
      ],
    });
    vi.spyOn(modelService, "getComboModels").mockResolvedValue(null);
    vi.spyOn(ssrfGuard, "assertPublicUrlResolved").mockResolvedValue(undefined);

    // 1. TTS (edge-tts)
    vi.spyOn(modelService, "getModelInfo").mockResolvedValueOnce({
      provider: "edge-tts",
      model: "en-US-AriaNeural",
    });
    const ttsRes = await handleTts(
      new Request("http://localhost:20128/v1/audio/speech", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "edge-tts/en-US-AriaNeural", input: "Hello" }),
      })
    );
    expect(ttsRes.status).toBe(400);
    expect(JSON.stringify(await ttsRes.json())).toContain("Provider is disabled: edge-tts");

    // 2. STT (local-device)
    vi.spyOn(modelService, "getModelInfo").mockResolvedValueOnce({
      provider: "local-device",
      model: "whisper-base",
    });
    const form = new FormData();
    form.set("model", "local-device/whisper-base");
    form.set("file", new Blob(["audio-bytes"], { type: "audio/wav" }), "test.wav");
    const sttRes = await handleStt(
      new Request("http://localhost:20128/v1/audio/transcriptions", {
        method: "POST",
        body: form,
      })
    );
    expect(sttRes.status).toBe(400);
    expect(JSON.stringify(await sttRes.json())).toContain("Provider is disabled: local-device");

    // 3. Search (searxng)
    const searchRes = await handleSearch(
      new Request("http://localhost:20128/v1/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "searxng", query: "9router" }),
      })
    );
    expect(searchRes.status).toBe(400);
    expect(JSON.stringify(await searchRes.json())).toContain("Provider is disabled: searxng");

    // 4. Web Fetch (noAuth fetch path)
    const webFetchRes = await handleFetch(
      new Request("http://localhost:20128/v1/web/fetch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "__test_noauth_fetch__", url: "https://example.com" }),
      })
    );
    expect(webFetchRes.status).toBe(400);
    expect(JSON.stringify(await webFetchRes.json())).toContain(
      "Provider is disabled: __test_noauth_fetch__"
    );

    // 5. Image Generation (sdwebui)
    vi.spyOn(modelService, "getModelInfo").mockResolvedValueOnce({
      provider: "sdwebui",
      model: "sdxl",
    });
    const imgRes = await handleImageGeneration(
      new Request("http://localhost:20128/v1/images/generations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "sdwebui/sdxl", prompt: "A lighthouse" }),
      })
    );
    expect(imgRes.status).toBe(400);
    expect(JSON.stringify(await imgRes.json())).toContain("Provider is disabled: sdwebui");

    // 6. Video Generation (veoaifree-web)
    vi.spyOn(modelService, "getModelInfo").mockResolvedValueOnce({
      provider: "veoaifree-web",
      model: "veo-3",
    });
    const vidRes = await handleVideoCreate(
      new Request("http://localhost:20128/v1/videos/generations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "veoaifree-web/veo-3", prompt: "Ocean waves" }),
      }),
      "generations"
    );
    expect(vidRes.status).toBe(400);
    expect(JSON.stringify(await vidRes.json())).toContain("Provider is disabled: veoaifree-web");

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
