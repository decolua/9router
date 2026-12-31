import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getCustomModels: vi.fn(async () => []),
  getProviderNodes: vi.fn(async () => []),
  getProviderConnections: vi.fn(async () => []),
  getCombos: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));

vi.mock("@/lib/db/index.js", () => db);
vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: vi.fn(async () => ({})) }));

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");
const { clearCodeBuddyModelCache } = await import("../../open-sse/services/codebuddyModels.js");
const { setProviderCapsSource } = await import("../../open-sse/providers/capabilities.js");
const { setProviderThinkingLevelsSource } = await import("../../open-sse/providers/thinkingLevels.js");

const liveModels = [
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
    maxInputTokens: 777000,
    maxOutputTokens: 33000,
    supportsImages: true,
    supportsReasoning: true,
    supportsToolCall: true,
    reasoning: { canDisableThinking: true, supportedEfforts: ["low", "max"] },
  },
  {
    id: "glm-5.0",
    name: "GLM-5.0",
    maxInputTokens: 200000,
    maxOutputTokens: 48000,
    supportsToolCall: true,
    supportsReasoning: true,
  },
];

describe("CodeBuddy live catalog in /v1/models", () => {
  beforeEach(() => {
    clearCodeBuddyModelCache();
    db.getProviderConnections.mockResolvedValue([{
      id: "conn-1",
      provider: "codebuddy-cn",
      isActive: true,
      accessToken: "token-1",
      providerSpecificData: {},
    }]);
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: { models: liveModels } }),
    })));
  });

  afterEach(() => {
    clearCodeBuddyModelCache();
    setProviderCapsSource(null);
    setProviderThinkingLevelsSource(null);
    vi.unstubAllGlobals();
  });

  it("publishes the live limits, capabilities and thinking levels", async () => {
    const models = await buildModelsList(["llm"]);
    const minimax = models.find((model) => model.id === "cbcn/minimax-m4");

    expect(minimax).toMatchObject({
      context_length: 1200000,
      max_completion_tokens: 222000,
      capabilities: {
        vision: true,
        reasoning: true,
        thinkingFormat: "openai",
        thinkingCanDisable: false,
        contextWindow: 1200000,
        maxOutput: 222000,
      },
      thinking_levels: ["low", "high"],
    });

    const future = models.find((model) => model.id === "cbcn/future-model");
    expect(future).toMatchObject({
      context_length: 777000,
      max_completion_tokens: 33000,
      thinking_levels: ["low", "max"],
    });
    expect(models.find((model) => model.id === "cbcn/glm-5.0")).toBeUndefined();
    expect(models.find((model) => model.id === "cbcn/minimax-m3")).toBeTruthy();
  });
});
