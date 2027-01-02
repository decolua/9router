import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearCodeBuddyModelCache,
  getCodeBuddyModelMetadata,
  resolveCodeBuddyModels,
} from "../../open-sse/services/codebuddyModels.js";
import { installCodeBuddyMetadataSource } from "../../open-sse/providers/codebuddyMetadataOverride.js";
import {
  getCapabilitiesForModel,
  setProviderCapsSource,
} from "../../open-sse/providers/capabilities.js";
import {
  getThinkingLevels,
  setProviderThinkingLevelsSource,
} from "../../open-sse/providers/thinkingLevels.js";
import {
  getCodeBuddyLegacyAliases,
  getStaticCodeBuddyCaps,
} from "../../open-sse/providers/codebuddyCatalog.js";
import codebuddyIntlRegistry from "../../open-sse/providers/registry/codebuddy-intl.js";

// Deliberately different limits from the static snapshot so the test proves the
// live product-config overlay wins, not just that the static values happen to
// match.
const LIVE_MODELS = [
  {
    id: "minimax-m4",
    name: "MiniMax-M4",
    maxInputTokens: 1200000,
    maxOutputTokens: 222000,
    supportsImages: true,
    supportsReasoning: true,
    supportsToolCall: true,
    onlyReasoning: true,
    reasoning: { canDisableThinking: false, supportedEfforts: ["low", "high"] },
  },
  {
    id: "future-model",
    name: "Future Model",
    aliases: ["future-alias"],
    tags: ["new"],
    maxInputTokens: 777000,
    maxOutputTokens: 33000,
    supportsImages: true,
    supportsReasoning: true,
    supportsToolCall: true,
    reasoning: { canDisableThinking: true, supportedEfforts: ["low", "max"] },
  },
  {
    id: "glm-5.9",
    name: "GLM-5.9",
    maxInputTokens: 999999,
    maxOutputTokens: 11111,
    supportsImages: true,
    supportsReasoning: true,
    supportsToolCall: true,
    reasoning: { canDisableThinking: false, supportedEfforts: ["low"] },
  },
  {
    id: "default",
    name: "Default",
    maxInputTokens: 200000,
    maxOutputTokens: 24000,
    supportsToolCall: true,
  },
  {
    id: "glm-5.0",
    name: "GLM-5.0",
    maxInputTokens: 200000,
    maxOutputTokens: 48000,
    supportsToolCall: true,
    supportsReasoning: true,
  },
  {
    id: "hunyuan-image-alpha",
    name: "Hunyuan Image Alpha",
    tags: ["text-to-image"],
  },
];

const conn = {
  id: "conn-1",
  provider: "codebuddy-cn",
  accessToken: "token-1",
  refreshToken: "refresh-1",
};

const productConfigResponse = (models = LIVE_MODELS) => ({
  ok: true,
  status: 200,
  json: async () => ({ data: { models } }),
});

describe("CodeBuddy live product-config metadata", () => {
  beforeEach(() => {
    clearCodeBuddyModelCache();
    installCodeBuddyMetadataSource();
  });

  afterEach(() => {
    clearCodeBuddyModelCache();
    setProviderCapsSource(null);
    setProviderThinkingLevelsSource(null);
    vi.restoreAllMocks();
  });

  it("filters chat models and feeds capabilities and thinking levels from the live catalog", async () => {
    const fetchImpl = vi.fn(async () => productConfigResponse());
    const result = await resolveCodeBuddyModels(conn, "codebuddy-cn", { fetchImpl });

    const ids = result.models.map((model) => model.id);
    expect(ids.slice(0, 2)).toEqual(["minimax-m4", "future-model"]);
    expect(ids).not.toContain("default");
    expect(ids).not.toContain("hunyuan-image-alpha");
    expect(ids).not.toContain("glm-5.0");
    // Keep previously published ids exposed when the product config drops them.
    expect(ids).toEqual(expect.arrayContaining(["glm-5.1", "minimax-m3", "hy3", "hy4-preview"]));
    expect(getCapabilitiesForModel("codebuddy-cn", "minimax-m4")).toMatchObject({
      vision: true,
      reasoning: true,
      contextWindow: 1200000,
      maxOutput: 222000,
      thinkingFormat: "openai",
      thinkingCanDisable: false,
    });
    expect(getThinkingLevels("codebuddy-cn", "minimax-m4")).toEqual(["low", "high"]);

    expect(getCapabilitiesForModel("codebuddy-cn", "future-model")).toMatchObject({
      vision: true,
      reasoning: true,
      contextWindow: 777000,
      maxOutput: 33000,
      thinkingFormat: "openai",
    });
    expect(getThinkingLevels("codebuddy-cn", "future-model")).toEqual(["low", "max"]);
    // A chat model with a feature tag such as "new" must stay selectable.
    expect(ids).toContain("future-model");
    // Live metadata is complete and must not inherit unrelated modality flags
    // from a name pattern (e.g. *glm*).
    expect(getCapabilitiesForModel("codebuddy-cn", "glm-5.9")).toMatchObject({
      vision: true,
      reasoning: true,
      contextWindow: 999999,
      maxOutput: 11111,
      pdf: false,
      videoInput: false,
      search: false,
    });
    expect(getThinkingLevels("codebuddy-cn", "glm-5.9")).toEqual(["low"]);
    expect(getCapabilitiesForModel("codebuddy-cn", "future-alias")).toMatchObject({
      contextWindow: 777000,
      maxOutput: 33000,
    });
    expect(getCodeBuddyModelMetadata("codebuddy-cn", "future-model")).toMatchObject({
      caps: { contextWindow: 777000, maxOutput: 33000 },
    });
    // intl must not inherit CN live metadata: its lineup and limits differ.
    expect(getCodeBuddyModelMetadata("codebuddy-intl", "future-model")).toBeNull();
    expect(getCapabilitiesForModel("codebuddy-intl", "future-model").contextWindow).not.toBe(777000);
  });

  it("keeps live metadata isolated between codebuddy-intl and codebuddy-cn", async () => {
    const fetchImpl = vi.fn(async () => productConfigResponse());
    await resolveCodeBuddyModels(
      { ...conn, provider: "codebuddy-intl", accessToken: "intl-token" },
      "codebuddy-intl",
      { fetchImpl }
    );

    expect(getCodeBuddyModelMetadata("codebuddy-intl", "minimax-m4")).toMatchObject({
      caps: { contextWindow: 1200000, maxOutput: 222000 },
    });
    // CN must not pick up a catalog fetched for intl (nor vice versa).
    expect(getCodeBuddyModelMetadata("codebuddy-cn", "future-model")).toBeNull();
    expect(getStaticCodeBuddyCaps("codebuddy-intl", "minimax-m4")).toBeNull();
  });

  it("fetches intl /v3/config with a CLI identity while leaving CN config and chat IDE headers untouched", async () => {
    const fetchImpl = vi.fn(async () => productConfigResponse());
    await resolveCodeBuddyModels(
      { ...conn, provider: "codebuddy-intl", accessToken: "intl-token" },
      "codebuddy-intl",
      { fetchImpl }
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [intlUrl, intlInit] = fetchImpl.mock.calls[0];
    expect(intlUrl).toBe("https://www.codebuddy.ai/v3/config");
    expect(intlInit.headers).toMatchObject({
      Authorization: "Bearer intl-token",
      "User-Agent": "CLI/2.192.0 CodeBuddy/2.192.0",
      "X-IDE-Type": "CLI",
      "X-IDE-Name": "CLI",
      "X-Product": "SaaS",
    });

    fetchImpl.mockClear();
    await resolveCodeBuddyModels(conn, "codebuddy-cn", { fetchImpl });
    const [cnUrl, cnInit] = fetchImpl.mock.calls[0];
    expect(cnUrl).toBe("https://copilot.tencent.com/v3/config");
    expect(cnInit.headers).toMatchObject({
      "User-Agent": "CLI/2.108.1 CodeBuddy/2.108.1",
      "X-IDE-Type": "CLI",
      "X-IDE-Name": "CLI",
    });

    // Chat inference identity on intl must remain IDE (gateway channel checks).
    expect(codebuddyIntlRegistry.transport.headers).toMatchObject({
      "User-Agent": "IDE/2.108.1 CodeBuddy/2.108.1",
      "X-IDE-Type": "IDE",
      "X-IDE-Name": "IDE",
    });
  });

  it("forwards caller abort signal into the product-config fetch", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async () => productConfigResponse());
    await resolveCodeBuddyModels(conn, "codebuddy-intl", {
      fetchImpl,
      forceRefresh: true,
      signal: controller.signal,
    });
    expect(fetchImpl.mock.calls[0][1].signal).toBe(controller.signal);
  });

  it("returns intl live chat models without legacy or media pollution, and intl legacy aliases are empty", async () => {
    const { CODEBUDDY_INTL_MODELS_SNAPSHOT } = await import(
      "../../open-sse/providers/codebuddyIntlModelData.js"
    );
    const payload = [
      ...CODEBUDDY_INTL_MODELS_SNAPSHOT,
      { id: "hy-image-3.5", name: "HY-Image-3.5", tags: ["text-to-image"] },
      { id: "kling-video-v3", name: "Kling-Video-V3", tags: ["text-to-video"] },
    ];
    const fetchImpl = vi.fn(async () => productConfigResponse(payload));
    const result = await resolveCodeBuddyModels(
      { ...conn, provider: "codebuddy-intl", accessToken: "intl-token-live" },
      "codebuddy-intl",
      { fetchImpl }
    );
    expect(result).not.toBeNull();
    expect(result.models.map((m) => m.id)).toEqual(
      CODEBUDDY_INTL_MODELS_SNAPSHOT.map((m) => m.id)
    );
    for (const legacy of ["minimax-m3", "minimax-m4", "glm-5.1", "glm-5.0-turbo", "hy4std"]) {
      expect(result.models.map((m) => m.id)).not.toContain(legacy);
    }
    expect(getCodeBuddyLegacyAliases("codebuddy-intl")).toEqual({});
  });

  it("reuses the per-account cache until a forced refresh", async () => {
    const fetchImpl = vi.fn(async () => productConfigResponse());
    await resolveCodeBuddyModels(conn, "codebuddy-cn", { fetchImpl });
    await resolveCodeBuddyModels(conn, "codebuddy-cn", { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    await resolveCodeBuddyModels(conn, "codebuddy-cn", { fetchImpl, forceRefresh: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("keeps the previous catalog when the response has no chat models", async () => {
    const firstFetch = vi.fn(async () => productConfigResponse());
    await resolveCodeBuddyModels(conn, "codebuddy-cn", { fetchImpl: firstFetch });
    expect(getCapabilitiesForModel("codebuddy-cn", "minimax-m4")).toMatchObject({
      contextWindow: 1200000,
    });

    const nonChatFetch = vi.fn(async () => productConfigResponse([{
      id: "hunyuan-image-alpha",
      name: "Hunyuan Image Alpha",
      tags: ["text-to-image"],
    }]));
    const result = await resolveCodeBuddyModels(conn, "codebuddy-cn", {
      fetchImpl: nonChatFetch,
      forceRefresh: true,
    });
    expect(result).toBeNull();
    expect(getCapabilitiesForModel("codebuddy-cn", "minimax-m4")).toMatchObject({
      contextWindow: 1200000,
    });
  });

  it("uses apiKey connections when no OAuth access token is present", async () => {
    const fetchImpl = vi.fn(async () => productConfigResponse());
    const result = await resolveCodeBuddyModels(
      { id: "key-conn", provider: "codebuddy-cn", apiKey: "api-key-1" },
      "codebuddy-cn",
      { fetchImpl }
    );
    expect(result.models.map((model) => model.id)).toContain("minimax-m4");
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBe("Bearer api-key-1");
  });

  it.each([401, 403])("refreshes an expired token once after a %i and retries with the new token", async (status) => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status, text: async () => "unauthorized" })
      .mockResolvedValueOnce(productConfigResponse());
    const refreshImpl = vi.fn(async () => ({
      accessToken: "token-2",
      refreshToken: "refresh-2",
      expiresIn: 3600,
    }));
    const onCredentialsRefreshed = vi.fn(async () => {});

    const result = await resolveCodeBuddyModels(conn, "codebuddy-cn", {
      fetchImpl,
      refreshImpl,
      onCredentialsRefreshed,
    });

    expect(result.models.map((model) => model.id).slice(0, 2)).toEqual(["minimax-m4", "future-model"]);
    expect(refreshImpl).toHaveBeenCalledWith("refresh-1");
    expect(onCredentialsRefreshed).toHaveBeenCalledWith(expect.objectContaining({ accessToken: "token-2" }));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1][1].headers.Authorization).toBe("Bearer token-2");
  });

  it("uses the CodeBuddy plugin refresh endpoint when no refresh hook is injected", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 401, text: async () => "unauthorized" })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          code: 0,
          data: { accessToken: "token-2", refreshToken: "refresh-2", expiresIn: 3600 },
        }),
      })
      .mockResolvedValueOnce(productConfigResponse());
    const onCredentialsRefreshed = vi.fn(async () => {});

    const result = await resolveCodeBuddyModels(conn, "codebuddy-cn", {
      fetchImpl,
      onCredentialsRefreshed,
    });

    expect(result.models.map((model) => model.id).slice(0, 2)).toEqual(["minimax-m4", "future-model"]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const refreshUrl = fetchImpl.mock.calls[1][0];
    expect(refreshUrl).toBe("https://copilot.tencent.com/v2/plugin/auth/token/refresh");
    expect(fetchImpl.mock.calls[1][1].headers).toMatchObject({
      "X-Refresh-Token": "refresh-1",
      "X-Domain": "copilot.tencent.com",
    });
    expect(fetchImpl.mock.calls[2][1].headers.Authorization).toBe("Bearer token-2");
    expect(onCredentialsRefreshed).toHaveBeenCalledWith(expect.objectContaining({
      accessToken: "token-2",
      refreshToken: "refresh-2",
      expiresIn: 3600,
    }));
  });

  it("keeps using the static snapshot when the live catalog request fails", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 500, text: async () => "down" }));
    const result = await resolveCodeBuddyModels(conn, "codebuddy-cn", { fetchImpl });

    expect(result).toBeNull();
    expect(getCapabilitiesForModel("codebuddy-cn", "minimax-m4")).toMatchObject({
      vision: true,
      contextWindow: 1000000,
      maxOutput: 128000,
      thinkingFormat: "openai",
      thinkingCanDisable: false,
    });
    expect(getThinkingLevels("codebuddy-cn", "minimax-m4")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });
});
