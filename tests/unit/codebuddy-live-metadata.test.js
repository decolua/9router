import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearCodeBuddyModelCache,
  getCodeBuddyModelMetadata,
  resolveCodeBuddyModels,
} from "../../open-sse/services/codebuddyModels.js";
import { installCodeBuddyMetadataSource } from "../../open-sse/providers/codebuddyMetadataOverride.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";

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
    maxInputTokens: 777000,
    maxOutputTokens: 33000,
    supportsImages: true,
    supportsReasoning: true,
    supportsToolCall: true,
    reasoning: { canDisableThinking: true, supportedEfforts: ["low", "max"] },
  },
  {
    id: "default",
    name: "Default",
    maxInputTokens: 200000,
    maxOutputTokens: 24000,
    supportsToolCall: true,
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
    vi.restoreAllMocks();
  });

  it("filters chat models and feeds capabilities and thinking levels from the live catalog", async () => {
    const fetchImpl = vi.fn(async () => productConfigResponse());
    const result = await resolveCodeBuddyModels(conn, "codebuddy-cn", { fetchImpl });

    expect(result.models.map((model) => model.id)).toEqual(["minimax-m4", "future-model"]);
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
    expect(getCapabilitiesForModel("codebuddy-cn", "future-alias")).toMatchObject({
      contextWindow: 777000,
      maxOutput: 33000,
    });
    expect(getCodeBuddyModelMetadata("codebuddy-cn", "future-model")).toMatchObject({
      caps: { contextWindow: 777000, maxOutput: 33000 },
    });
  });

  it("refreshes an expired token once after a 401 and retries with the new token", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 401, text: async () => "unauthorized" })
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

    expect(result.models.map((model) => model.id)).toEqual(["minimax-m4", "future-model"]);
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

    expect(result.models.map((model) => model.id)).toEqual(["minimax-m4", "future-model"]);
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
