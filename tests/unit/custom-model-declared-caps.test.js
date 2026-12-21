// getCapabilitiesForModel honors the capabilities a user declared for a custom
// model ("Add custom model" → capability checkboxes). The saved caps used to be
// dead data on the request path: the resolver fell back to the name heuristics,
// so an uncatalogued vision model was routed to the capacity-adapter pool and
// had its images stripped before reaching the user's own endpoint.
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

const { getCapabilitiesForModel, setCustomCapsSource } = await import("../../open-sse/providers/capabilities.js");
const { getDeclaredCaps, installCustomCapsSource, reloadCustomCaps } = await import("../../open-sse/providers/customCapsOverride.js");
const { augmentModelsWithCapacityAdapter } = await import("../../open-sse/services/capacityAdapter.js");
const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { stripUnsupportedModalities } = await import("../../open-sse/translator/concerns/modality.js");
const { CAPACITY_META } = await import("../../src/shared/constants/models.js");
const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

const NODE = "openai-compatible-chat-00000000-0000-0000-0000-000000000000";
const OTHER_NODE = "openai-compatible-chat-11111111-1111-1111-1111-111111111111";
const PREFIX = "my-endpoint";
const MODEL = "qwen4-35b-a3b-ud-q4_k_xl";

// What "Add custom model" saves: every checkbox, ticked or not.
const saved = (providerAlias, id, caps) => ({ providerAlias, id, type: "llm", name: id, caps });
const nodes = [
  { id: NODE, type: "openai-compatible", prefix: PREFIX },
  { id: OTHER_NODE, type: "openai-compatible", prefix: "other-box" },
];

// Point the reader at new table rows and wait until it has read them.
async function declare(customModels) {
  db.getCustomModels.mockResolvedValue(customModels);
  db.getProviderNodes.mockResolvedValue(nodes);
  await reloadCustomCaps();
}

beforeEach(async () => {
  await installCustomCapsSource();
});

afterEach(async () => {
  await declare([]);
  db.getProviderConnections.mockResolvedValue([]);
  setCustomCapsSource(null);
});

describe("declared caps of a custom model", () => {
  it("leaves an uncatalogued vision model text-only until the user says otherwise", () => {
    // The gap the declared caps close: the id matches the qwen pattern, which
    // knows the thinking side but nothing about images.
    expect(getCapabilitiesForModel(NODE, MODEL)).toMatchObject({ vision: false, reasoning: true });
  });

  it("preserves Helium input audio only for the declaring provider while Hydrogen stays enabled", async () => {
    expect(CAPACITY_META.audioInput).toBeDefined();
    await declare([saved(NODE, "gemini-helium-medium", { audioInput: true })]);
    const body = () => ({ messages: [{ content: [{ type: "input_audio", input_audio: { data: "abc", format: "wav" } }] }] });
    const declared = body();
    stripUnsupportedModalities(declared, FORMATS.OPENAI, getCapabilitiesForModel(NODE, "gemini-helium-medium"));
    expect(declared.messages[0].content[0].type).toBe("input_audio");
    const undeclared = body();
    stripUnsupportedModalities(undeclared, FORMATS.OPENAI, getCapabilitiesForModel(OTHER_NODE, "gemini-helium-medium"));
    expect(undeclared.messages[0].content.some((block) => block.type === "input_audio")).toBe(false);
    expect(getCapabilitiesForModel(NODE, "gemini-4-hydrogen-medium").audioInput).toBe(true);
  });

  it("turns on what the user ticked, by node id and by node prefix", async () => {
    await declare([saved(NODE, MODEL, { vision: true, reasoning: false })]);
    for (const provider of [NODE, PREFIX]) {
      expect(getCapabilitiesForModel(provider, MODEL)).toMatchObject({ vision: true, reasoning: true });
    }
    expect(getCapabilitiesForModel(NODE, "my-local-model")).toMatchObject({ vision: false, reasoning: false });
    await declare([saved(NODE, "my-local-model", { vision: true, reasoning: true })]);
    expect(getCapabilitiesForModel(NODE, "my-local-model")).toMatchObject({ vision: true, reasoning: true });
  });

  it("only ever turns a capability on", async () => {
    // Unticked boxes are saved too; they must not undo what the tables know.
    await declare([saved(NODE, MODEL, { vision: false, reasoning: false }), saved(NODE, "gpt-4o", { vision: false })]);
    expect(getDeclaredCaps(NODE, MODEL)).toBeNull();
    expect(getCapabilitiesForModel(NODE, MODEL)).toMatchObject({ vision: false, reasoning: true });
    expect(getCapabilitiesForModel(NODE, "gpt-4o").vision).toBe(true);
  });

  it("scopes the declaration to its own provider and model", async () => {
    await declare([saved(NODE, MODEL, { vision: true })]);
    // The same id on another node, another id on this node, a built-in provider.
    for (const provider of [OTHER_NODE, "other-box", "ollama"]) {
      expect(getCapabilitiesForModel(provider, MODEL).vision).toBe(false);
    }
    expect(getCapabilitiesForModel(NODE, "my-local-model").vision).toBe(false);
  });

  it("ignores keys that are not booleans the result already carries", async () => {
    const untouched = getCapabilitiesForModel(OTHER_NODE, MODEL);
    await declare([saved(NODE, MODEL, { vision: true, contextWindow: 999999, thinkingFormat: "qwen", notACapability: true })]);
    const caps = getCapabilitiesForModel(NODE, MODEL);
    expect(caps.vision).toBe(true);
    expect(caps.contextWindow).toBe(untouched.contextWindow);
    expect(caps.thinkingFormat).toBe(untouched.thinkingFormat);
    expect(caps).not.toHaveProperty("notACapability");
  });

  it("forgets the declaration once the custom model is removed", async () => {
    await declare([saved(NODE, MODEL, { vision: true })]);
    expect(getCapabilitiesForModel(PREFIX, MODEL).vision).toBe(true);
    await declare([]);
    expect(getCapabilitiesForModel(PREFIX, MODEL).vision).toBe(false);
  });

  it("keeps serving the previous copy when the table cannot be read", async () => {
    await declare([saved(NODE, MODEL, { vision: true })]);
    db.getCustomModels.mockRejectedValueOnce(new Error("database is locked"));
    await reloadCustomCaps();
    expect(getCapabilitiesForModel(NODE, MODEL).vision).toBe(true);

    await declare([]);
    expect(getCapabilitiesForModel(NODE, MODEL).vision).toBe(false);
  });

  it("re-reads the table once the copy is older than the TTL", async () => {
    vi.useFakeTimers();
    try {
      await declare([saved(NODE, MODEL, { vision: true })]);
      const reads = db.getCustomModels.mock.calls.length;
      getDeclaredCaps(NODE, MODEL);
      expect(db.getCustomModels.mock.calls.length).toBe(reads);
      vi.setSystemTime(Date.now() + 10_000);
      getDeclaredCaps(NODE, MODEL);
      await vi.waitFor(() => expect(db.getCustomModels).toHaveBeenCalledTimes(reads + 1));
    } finally {
      vi.useRealTimers();
    }
  });

  it("is inert without the server-installed reader", async () => {
    await declare([saved(NODE, MODEL, { vision: true })]);
    setCustomCapsSource(null);
    expect(getCapabilitiesForModel(NODE, MODEL).vision).toBe(false);
  });
});

describe("what the declared caps change on the request path", () => {
  const settings = { capacityAdapter: { vision: { enabled: true, models: ["oc/gpt-4o"] } } };
  const target = [`${PREFIX}/${MODEL}`];
  const imageRequest = () => ({
    model: `${PREFIX}/${MODEL}`,
    messages: [{
      role: "user",
      content: [
        { type: "text", text: "What color is this?" },
        { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
      ],
    }],
  });

  it("keeps a vision request on the user's model instead of the adapter pool", async () => {
    expect(augmentModelsWithCapacityAdapter(target, ["vision"], settings)).toEqual(["oc/gpt-4o", ...target]);
    await declare([saved(NODE, MODEL, { vision: true })]);
    expect(augmentModelsWithCapacityAdapter(target, ["vision"], settings)).toBe(target);
  });

  it("lets the image through to the endpoint instead of stripping it", async () => {
    const stripped = imageRequest();
    stripUnsupportedModalities(stripped, FORMATS.OPENAI, getCapabilitiesForModel(NODE, MODEL));
    expect(stripped.messages[0].content).toEqual([
      { type: "text", text: "What color is this?" },
      { type: "text", text: "[image omitted: model has no vision support]" },
    ]);

    await declare([saved(NODE, MODEL, { vision: true })]);
    const kept = imageRequest();
    stripUnsupportedModalities(kept, FORMATS.OPENAI, getCapabilitiesForModel(NODE, MODEL));
    expect(kept).toEqual(imageRequest());
  });

  it("advertises the same capabilities in /v1/models", async () => {
    db.getProviderConnections.mockResolvedValue([{
      id: 1,
      provider: NODE,
      isActive: true,
      providerSpecificData: { prefix: PREFIX, enabledModels: [MODEL] },
    }]);
    const advertised = async () =>
      (await buildModelsList(["llm"])).find((model) => model.id === `${PREFIX}/${MODEL}`)?.capabilities;

    expect(await advertised()).toMatchObject({ vision: false });
    await declare([saved(NODE, MODEL, { vision: true })]);
    expect(await advertised()).toMatchObject({ vision: true });
  });
});
