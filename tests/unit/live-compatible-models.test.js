import { afterEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getCombos: vi.fn(async () => []),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));
const disabled = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: disabled }));

const { loadLiveRouteModels } = await import("../../src/lib/modelCatalog/liveRoutes.js");
const { augmentModelsWithCapacityAdapter, createCapabilityRanker } = await import("../../open-sse/services/capacityAdapter.js");
const { reorderByCapabilities } = await import("../../open-sse/services/combo.js");
const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");
const rows = [
  { id: "refuseless/glm-5.3-flash-abliterated", vision: true, context_length: 1048576,
    reasoning_efforts: ["low", "high", "max"] },
  { id: "gpt-4o", vision: false, capabilities: { tools: false }, reasoning_efforts: [] },
  { id: "new-image-reader", modalities: { input: ["text", "image/png", "application/pdf"], output: ["text"] },
    limit: { context: 27000, output: 1000 }, capabilities: { tools: { supported: true } } },
  { id: "new-text-reader", architecture: { input_modalities: ["text"], output_modalities: ["text"] } },
];

function configure(id, enabledModels, response = rows) {
  db.getProviderConnections.mockResolvedValue([{
    id, isActive: true, provider: "openai-compatible-chat-fixture", apiKey: "test-key",
    providerSpecificData: { baseUrl: "https://fixture.invalid/v1", prefix: "refuseless", enabledModels },
  }]);
  disabled.mockResolvedValue({});
  db.getCombos.mockResolvedValue([]);
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    if (url !== "https://fixture.invalid/v1/models") return new Response(null, { status: 404 });
    return response ? Response.json({ data: response }) : new Response(null, { status: 503 });
  }));
}

afterEach(() => vi.unstubAllGlobals());

async function published(options) {
  return Object.fromEntries((await buildModelsList(["llm"], options))
    .filter((model) => model.id.startsWith("refuseless/") || model.id === "fixture-combo")
    .map((model) => [model.id.replace(/^refuseless\//, ""), model]));
}

describe("compatible provider catalog metadata", () => {
  it("uses explicit vision, tools, context and reasoning metadata without changing model ids", async () => {
    configure("live");
    const result = await published();
    expect(Object.keys(result)).toEqual([
      "glm-5.3-flash-abliterated", "gpt-4o", "new-image-reader", "new-text-reader",
    ]);
    expect(result["glm-5.3-flash-abliterated"]).toMatchObject({
      capabilities: { vision: true, reasoning: true },
      context_length: 1048576,
      thinking_levels: ["low", "high", "max"],
    });
    expect(result["gpt-4o"].capabilities).toMatchObject({ vision: false, tools: false, reasoning: false });
    expect(result["gpt-4o"]).not.toHaveProperty("thinking_levels");
    expect(result["new-image-reader"]).toMatchObject({
      capabilities: { vision: true, pdf: true }, context_length: 27000, max_completion_tokens: 1000,
    });
    expect(result["new-text-reader"].capabilities.vision).toBe(false);
  });

  it("enriches enabled routes and combos while respecting the enabled and disabled lists", async () => {
    configure("enabled", ["glm-5.3-flash-abliterated", "gpt-4o"]);
    disabled.mockResolvedValue({ refuseless: ["gpt-4o"] });
    db.getCombos.mockResolvedValue([{ name: "fixture-combo", models: ["refuseless/glm-5.3-flash-abliterated(max)"] }]);
    const result = await published();
    expect(Object.keys(result)).toEqual(["fixture-combo", "glm-5.3-flash-abliterated"]);
    expect(result["fixture-combo"]).toMatchObject({ capabilities: { vision: true }, context_length: 1048576 });
    expect(result["glm-5.3-flash-abliterated"].capabilities.vision).toBe(true);
  });

  it("keeps explicitly configured routes when the upstream catalog fails or fetches are skipped", async () => {
    configure("offline", ["gpt-4o"], null);
    expect((await published())["gpt-4o"].capabilities.vision).toBe(true);
    configure("skip", ["gpt-4o"]);
    expect((await published({ skipDynamicFetch: true }))["gpt-4o"].capabilities.vision).toBe(true);
    expect(fetch).not.toHaveBeenCalledWith("https://fixture.invalid/v1/models", expect.anything());
  });
});

it("lets live provider declarations drive capability-based routing", async () => {
  configure("adapter");
  const flash = "refuseless/glm-5.3-flash-abliterated";
  const text = "refuseless/gpt-4o";
  const required = new Set(["vision"]);
  const find = await loadLiveRouteModels(await db.getProviderConnections(), [flash, text]);
  const resolve = (route) => find(route)?.capabilities;
  const rank = createCapabilityRanker(required, null, null, resolve);
  const settings = { capacityAdapter: { vision: { enabled: true, models: [flash] } } };

  expect(reorderByCapabilities([text, flash], required, null, rank)).toEqual([flash, text]);
  expect(augmentModelsWithCapacityAdapter([text], required, settings, rank)).toEqual([flash, text]);
  expect(augmentModelsWithCapacityAdapter([flash], required, settings, rank)).toEqual([flash]);
  const combos = { outer: ["inner"], inner: ["outer", flash] };
  const nestedRank = createCapabilityRanker(required, combos, null, resolve);
  expect(reorderByCapabilities([text, "outer"], required, combos, nestedRank)).toEqual(["outer", text]);
  expect(augmentModelsWithCapacityAdapter(["outer"], required, settings, nestedRank)).toEqual(["outer"]);
});

it("matches image support across the Refuseless dashboard roster", async () => {
  const vision = {
    "glm-5.3-abliterated": false,
    "glm-5.3-flash-abliterated": true,
    "deepseek-v4.1-flash-abliterated": true,
    "deepseek-v4.1-flash-fast": true,
    "minimax-m3.1-flash": true,
    "kimi-k3.1-pro": true,
    "deepseek-v4.1-flash-abliterated-fast": true,
    "kimi-k3.1-pro-abliterated": true,
    "qwen4-35b-abliterated": true,
    "ergo-1.0": false,
  };
  configure("roster", undefined, Object.entries(vision).map(([id, enabled]) => ({ id, vision: enabled })));
  const result = await published();
  expect(Object.fromEntries(Object.entries(result).map(([id, model]) => [id, model.capabilities.vision]))).toEqual(vision);
});

it("enriches selected OpenCode Go and OpenRouter routes without importing additional models", async () => {
  db.getCombos.mockResolvedValue([]);
  disabled.mockResolvedValue({});
  db.getProviderConnections.mockResolvedValue([
    { provider: "opencode-go", providerSpecificData: { enabledModels: ["glm-5.3"] } },
    { provider: "openrouter", providerSpecificData: { enabledModels: ["nvidia/nemotron-3-ultra-550b-a55b:free"] } },
  ]);
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    if (url === "https://opencode.ai/zen/go/v1/models") return Response.json({ data: [
      { id: "glm-5.3", limit: { output: 131072 }, modalities: { input: ["text"], output: ["text"] } },
      { id: "another-model" },
    ] });
    if (url === "https://openrouter.ai/api/v1/models") return Response.json({ data: [
      { id: "nvidia/nemotron-3-ultra-550b-a55b:free", context_length: 1000000,
        top_provider: { max_completion_tokens: 65536 }, architecture: { input_modalities: ["text"] } },
    ] });
    return new Response(null, { status: 404 });
  }));
  const result = (await buildModelsList(["llm"])).filter((row) => /^(ocg|openrouter)\//.test(row.id));
  expect(result).toHaveLength(2);
  expect(result).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "ocg/glm-5.3", max_completion_tokens: 131072 }),
    expect.objectContaining({ id: "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
      context_length: 1000000, max_completion_tokens: 65536 }),
  ]));
});
