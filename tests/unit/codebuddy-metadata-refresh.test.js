import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  connections: [],
  updates: [],
}));

vi.mock("@/lib/db/index.js", () => ({
  getProviderConnections: vi.fn(async () => db.connections),
  updateProviderConnection: vi.fn(async (id, data) => {
    db.updates.push({ id, data });
    return true;
  }),
}));

const { installCodeBuddyMetadataSource, refreshCodeBuddyMetadataFromDb } =
  await import("../../open-sse/providers/codebuddyMetadataOverride.js");
const { clearCodeBuddyModelCache } =
  await import("../../open-sse/services/codebuddyModels.js");
const { getCapabilitiesForModel, setProviderCapsSource } =
  await import("../../open-sse/providers/capabilities.js");
const { setProviderThinkingLevelsSource } =
  await import("../../open-sse/providers/thinkingLevels.js");

const LIVE_MODELS = [{
  id: "minimax-m4",
  name: "MiniMax-M4",
  maxInputTokens: 1111111,
  maxOutputTokens: 222222,
  supportsImages: true,
  supportsReasoning: true,
  supportsToolCall: true,
  onlyReasoning: true,
  reasoning: { canDisableThinking: false, supportedEfforts: ["low", "high"] },
}];

describe("CodeBuddy background metadata refresh", () => {
  beforeEach(() => {
    clearCodeBuddyModelCache();
    installCodeBuddyMetadataSource();
    db.connections = [];
    db.updates = [];
  });

  afterEach(() => {
    clearCodeBuddyModelCache();
    setProviderCapsSource(null);
    setProviderThinkingLevelsSource(null);
    vi.restoreAllMocks();
  });

  it("forces a live fetch and falls back to the next active connection", async () => {
    db.connections = [
      { id: "bad-conn", provider: "codebuddy-cn", accessToken: "bad-token", refreshToken: "bad-refresh" },
      { id: "good-conn", provider: "codebuddy-cn", apiKey: "good-api-key" },
    ];
    const fetchImpl = vi.fn(async (url, options) => {
      if (options.headers.Authorization === "Bearer bad-token") {
        return { ok: false, status: 500, text: async () => "down" };
      }
      if (options.headers.Authorization === "Bearer good-api-key") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: { models: LIVE_MODELS } }),
        };
      }
      return { ok: false, status: 401, text: async () => "unexpected token" };
    });

    await refreshCodeBuddyMetadataFromDb({ fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(getCapabilitiesForModel("codebuddy-cn", "minimax-m4")).toMatchObject({
      vision: true,
      contextWindow: 1111111,
      maxOutput: 222222,
    });

    // A second background refresh must not be satisfied by the fresh account
    // cache; it has to refetch the live catalog.
    await refreshCodeBuddyMetadataFromDb({ fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
});
