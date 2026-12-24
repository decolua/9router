import { createHash } from "node:crypto";
import { beforeEach, describe, it, expect, vi } from "vitest";
import {
  detectRequiredCapabilities, reorderByCapabilities, handleComboChat, resetComboRotation,
  getStickyComboModel, setStickyComboModel,
} from "../../open-sse/services/combo.js";

describe("detectRequiredCapabilities", () => {
  it("text-only -> empty", () => {
    const r = detectRequiredCapabilities({ messages: [{ role: "user", content: "hi" }] });
    expect(r.size).toBe(0);
  });

  it("openai image_url -> vision", () => {
    const r = detectRequiredCapabilities({ messages: [{ role: "user", content: [
      { type: "image_url", image_url: { url: "x" } },
    ] }] });
    expect(r.has("vision")).toBe(true);
  });

  it("openai file -> pdf", () => {
    const r = detectRequiredCapabilities({ messages: [{ role: "user", content: [
      { type: "file", file: { file_data: "data:application/pdf;base64,x" } },
    ] }] });
    expect(r.has("pdf")).toBe(true);
  });

  it("gemini inlineData image -> vision", () => {
    const r = detectRequiredCapabilities({ contents: [{ role: "user", parts: [
      { inlineData: { mimeType: "image/png", data: "x" } },
    ] }] });
    expect(r.has("vision")).toBe(true);
  });

  it("antigravity request.contents image -> vision", () => {
    const r = detectRequiredCapabilities({ request: { contents: [{ role: "user", parts: [
      { inlineData: { mimeType: "image/jpeg", data: "x" } },
    ] }] } });
    expect(r.has("vision")).toBe(true);
  });

  it("does not auto-switch for web_search while search routing is disabled", () => {
    const r = detectRequiredCapabilities({ messages: [{ role: "user", content: "q" }], tools: [
      { type: "web_search" },
    ] });
    expect(r.has("search")).toBe(false);
  });

  it("responses input_image -> vision", () => {
    const r = detectRequiredCapabilities({ input: [{ role: "user", content: [
      { type: "input_image", image_url: "x" },
    ] }] });
    expect(r.has("vision")).toBe(true);
  });
});

describe("reorderByCapabilities", () => {
  it("no required -> unchanged", () => {
    const models = ["a/x", "b/y"];
    expect(reorderByCapabilities(models, new Set())).toBe(models);
  });

  it("floats vision-capable model to front, keeps fallback", () => {
    // deepseek-chat = no vision; claude-sonnet = vision
    const models = ["deepseek/deepseek-chat", "anthropic/claude-sonnet-4.6"];
    const out = reorderByCapabilities(models, new Set(["vision"]));
    expect(out[0]).toBe("anthropic/claude-sonnet-4.6");
    expect(out).toContain("deepseek/deepseek-chat"); // not dropped
    expect(out).toHaveLength(2);
  });

  it("keeps order when no model matches", () => {
    const models = ["deepseek/deepseek-chat", "deepseek/deepseek-reasoner"];
    const out = reorderByCapabilities(models, new Set(["vision"]));
    expect(out).toBe(models);
  });

  it("single model -> unchanged", () => {
    const models = ["a/x"];
    expect(reorderByCapabilities(models, new Set(["vision"]))).toBe(models);
  });
});

describe("nested combo capability routing", () => {
  const wrapper = "wrapper-pool";
  const direct = "gemini/gemini-4-hydrogen";
  const members = ["gemini-wrapper/gemini-4-hydrogen-medium", "gw-other/gemini-4-hydrogen-medium"];
  const lookup = { [wrapper]: members, outer: [wrapper] };

  it.each(["audioInput", "vision", "pdf", "videoInput"])("keeps capable nested first for %s", (cap) => {
    const models = ["outer", direct];
    expect(reorderByCapabilities(models, new Set([cap]), lookup)).toEqual(models);
  });

  it("promotes a capable nested combo over an incompatible model", () => {
    expect(reorderByCapabilities(["deepseek/deepseek-chat", wrapper], new Set(["audioInput"]), lookup))
      .toEqual([wrapper, "deepseek/deepseek-chat"]);
  });

  it("requires all hard capabilities on one leaf, not a union", () => {
    const mixed = { mixed: ["gemini/gemini-2.5-flash", "anthropic/claude-sonnet-4.6"] };
    expect(reorderByCapabilities(["mixed", direct], new Set(["audioInput", "pdf"]), mixed))
      .toEqual([direct, "mixed"]);
  });

  it("ignores recursive cycles and still recognizes reachable leaves", () => {
    const cyclic = { a: ["b"], b: ["a"], c: ["c", ...members] };
    expect(reorderByCapabilities(["a", "c", direct], new Set(["audioInput"]), cyclic))
      .toEqual(["c", direct, "a"]);
  });

  it("does not infer capabilities from an incompatible combo name", () => {
    const named = "gemini-4-hydrogen";
    expect(reorderByCapabilities([named, direct], new Set(["audioInput"]), { [named]: ["deepseek/deepseek-chat"] }))
      .toEqual([direct, named]);
  });

  it("resolves provider aliases for nested members", () => {
    const models = [wrapper, direct];
    expect(reorderByCapabilities(models, new Set(["vision"]), { [wrapper]: ["kr/auto"] })).toBe(models);
  });

  it("scores shared subtrees once without recursion or mixing partial matches", () => {
    const tree = { pool: ["deepseek/deepseek-chat"] };
    let root = "pool";
    for (let i = 0; i < 30; i++) {
      tree[`left-${i}`] = [root];
      tree[`right-${i}`] = [root];
      root = `group-${i}`;
      tree[root] = [`left-${i}`, `right-${i}`];
    }
    const visits = vi.fn(() => ["deepseek/deepseek-chat"]);
    Object.defineProperty(tree, "pool", { get: visits });
    expect(reorderByCapabilities([root, direct], new Set(["audioInput"]), tree)).toEqual([direct, root]);
    expect(visits).toHaveBeenCalledTimes(1);
  });

  it("keeps text-only routing untouched", () => {
    const models = [wrapper, direct];
    expect(reorderByCapabilities(models, new Set(), lookup)).toBe(models);
  });

  it("dispatches audio to the configured nested fallback first", async () => {
    const seen = [];
    const body = { messages: [{ role: "user", content: [{ type: "input_audio", input_audio: { data: "AA==", format: "wav" } }] }] };
    const response = await handleComboChat({
      body, models: [wrapper, direct], comboName: "audio-routing-test", comboStrategy: "fallback", comboLookup: lookup,
      log: { info() {}, warn() {}, error() {}, debug() {} },
      handleSingleModel: async (_body, model) => { seen.push(model); return new Response("ok"); },
    });
    expect(response.ok).toBe(true);
    expect(seen).toEqual([wrapper]);
  });
});

const routing = vi.hoisted(() => ({
  combos: [], settings: {}, unavailable: new Set(), empty: new Set(), seen: [],
  list: vi.fn(async () => routing.combos),
}));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({
  getApiKeyByKey: async () => ({ id: "limited", access: { restricted: true, allow: ["main"] } }),
}));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({
  getCombos: routing.list,
  getComboByName: async (name) => routing.combos.find((combo) => combo.name === name),
}));
vi.mock("@/lib/localDb", () => ({
  getComboByName: async (name) => routing.combos.find((combo) => combo.name === name),
  getSettings: async () => routing.settings,
  getProviderNodes: async () => [],
  getModelAliases: async () => ({}),
}));
vi.mock("@/sse/services/auth.js", () => ({
  extractApiKey: () => null,
  getProviderCredentials: async (provider) => {
    routing.seen.push(provider);
    return routing.unavailable.has(provider) ? null : { connectionId: "test" };
  },
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: async (_, credentials) => credentials }));
vi.mock("open-sse/handlers/chatCore.js", () => ({
  handleChatCore: async ({ body, modelInfo }) => ({
    success: true,
    response: Response.json(routing.empty.has(modelInfo.provider) ? { choices: [] } : { messages: body.messages }),
  }),
}));

describe("nested chat dispatch", () => {
  const audio = { type: "input_audio", input_audio: { data: "AA==", format: "wav" } };
  const primary = "primary/gemini-4-hydrogen";
  const fallback = "backup/gemini-4-hydrogen";
  const text = "plain/deepseek-chat";

  async function send(combos, content = [audio], headers = {}) {
    routing.combos = Object.entries(combos).map(([name, models]) => ({ name, models }));
    const { handleChat } = await import("../../src/sse/handlers/chat.js");
    return handleChat(new Request("http://localhost/v1/chat/completions", {
      method: "POST", headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ model: "main", messages: [{ role: "user", content }] }),
    }));
  }

  beforeEach(() => {
    resetComboRotation("pool");
    routing.seen = [];
    routing.unavailable.clear();
    routing.empty.clear();
    routing.list.mockClear();
    routing.settings = { capacityAdapter: { audioInput: { enabled: true, models: [] } } };
  });

  it("uses the actual nested provider before a direct or default adapter model", async () => {
    const result = await send({ main: ["outer", fallback], outer: ["pool"], pool: [primary] });
    expect(result.ok).toBe(true);
    expect(routing.seen).toEqual(["primary"]);
    expect(routing.list).toHaveBeenCalledTimes(1);
  });

  it("keeps nested round-robin rotation across media requests", async () => {
    routing.settings.comboStrategies = { pool: { fallbackStrategy: "round-robin" } };
    const combos = { main: ["pool", fallback], pool: [primary, "second/gemini-4-hydrogen"] };
    await send(combos);
    await send(combos);
    expect(routing.seen).toEqual(["primary", "second"]);
  });

  it("does not grant a restricted key an extra adapter route through a nested combo", async () => {
    routing.settings.capacityAdapter.audioInput.models = [fallback];
    const result = await send({ main: ["pool"], pool: [text] }, [audio], { "x-api-key": "limited" });
    expect(result.ok).toBe(true);
    expect(routing.seen).toEqual(["plain"]);
  });

  it("tries a capable sibling with the original audio before a text-only nested fallback", async () => {
    routing.unavailable.add("primary");
    const result = await send({ main: ["pool", fallback], pool: [primary, text] });
    expect(routing.seen).toEqual(["primary", "backup"]);
    expect((await result.json()).messages[0].content).toEqual([audio]);
  });

  it("does not turn an empty nested response into a successful error envelope", async () => {
    routing.empty.add("primary");
    const result = await send({ main: ["pool", fallback], pool: [primary, text] });
    expect(routing.seen).toEqual(["primary", "backup"]);
    expect((await result.json()).messages[0].content).toEqual([audio]);
  });

  it("retains the nested fallback if every compatible provider fails", async () => {
    routing.unavailable.add("primary");
    routing.unavailable.add("backup");
    const result = await send({ main: ["pool", fallback], pool: [primary, text] });
    expect(result.ok).toBe(true);
    expect(routing.seen).toEqual(["primary", "backup", "plain"]);
  });

  it("clears a failed deferred model from its own smart session", async () => {
    routing.settings.comboStrategies = { pool: { fallbackStrategy: "smart", smartPolicy: "strict" } };
    const session = "media-failover";
    const scopedSession = JSON.stringify([createHash("sha256").update("local").digest("hex"), session]);
    setStickyComboModel("pool", scopedSession, text);
    for (const provider of ["primary", "backup", "plain"]) routing.unavailable.add(provider);
    const pool = [primary, text];
    await send({ main: ["pool", fallback], pool }, [audio], { "x-session-id": session });
    expect(routing.seen).toEqual(["primary", "backup", "plain"]);
    expect(getStickyComboModel("pool", scopedSession, pool)).toBeNull();
  });

  it("does not let a text-only Fusion member win over a compatible sibling", async () => {
    routing.settings.comboStrategies = { pool: { fallbackStrategy: "fusion" } };
    routing.unavailable.add("primary");
    const result = await send({ main: ["pool", fallback], pool: [primary, text] });
    expect(result.ok).toBe(true);
    expect(routing.seen).toEqual(["primary", "backup"]);
  });

  it("defers a text-only fallback inside a Fusion child until the audio sibling is tried", async () => {
    routing.settings.comboStrategies = { pool: { fallbackStrategy: "fusion" } };
    routing.unavailable.add("primary");
    const result = await send({ main: ["pool", fallback], pool: ["inner"], inner: [primary, text] });
    expect(routing.seen).toEqual(["primary", "backup"]);
    expect((await result.json()).messages[0].content).toEqual([audio]);
  });

  it("keeps a Fusion member as a last resort when every audio provider fails", async () => {
    routing.settings.comboStrategies = { pool: { fallbackStrategy: "fusion" } };
    routing.unavailable.add("primary");
    routing.unavailable.add("backup");
    const result = await send({ main: ["pool", fallback], pool: [primary, text] });
    expect(routing.seen).toEqual(["primary", "backup", "plain"]);
    expect(result.ok).toBe(true);
  });

  it("delays a nested panel fallback across another combo and runs it only once", async () => {
    routing.settings.comboStrategies = { pool: { fallbackStrategy: "fusion" } };
    for (const provider of ["primary", "second", "backup"]) routing.unavailable.add(provider);
    const result = await send({
      main: ["outer", fallback], outer: ["pool"],
      pool: ["inner", "second/gemini-4-hydrogen"], inner: [primary, text],
    });
    expect(routing.seen.slice(0, 2).sort()).toEqual(["primary", "second"]);
    expect(routing.seen.slice(2)).toEqual(["backup", "plain"]);
    expect(result.ok).toBe(true);
  });

  it("keeps both levels of last resorts across nested Fusion panels", async () => {
    routing.settings.comboStrategies = {
      outer: { fallbackStrategy: "fusion" }, pool: { fallbackStrategy: "fusion" },
    };
    for (const provider of ["primary", "backup", "plain"]) routing.unavailable.add(provider);
    const result = await send({
      main: ["outer", fallback], outer: ["pool"],
      pool: ["inner", "other/deepseek-chat"], inner: [primary, text],
    });
    expect(routing.seen).toEqual(["primary", "backup", "plain", "other"]);
    expect(result.ok).toBe(true);
  });

  it("keeps the deepest last resort first after trying all compatible siblings", async () => {
    routing.unavailable.add("primary");
    routing.unavailable.add("backup");
    const result = await send({
      main: ["outer", fallback], outer: ["pool", "other/deepseek-chat"], pool: [primary, text],
    });
    expect(result.ok).toBe(true);
    expect(routing.seen).toEqual(["primary", "backup", "plain"]);
  });

  it("skips a back edge during dispatch without losing the reachable member", async () => {
    const result = await send({ main: ["pool", fallback], pool: ["main", primary] });
    expect(result.ok).toBe(true);
    expect(routing.seen).toEqual(["primary"]);
  });

  it("terminates text-only cycles without loading the media lookup", async () => {
    const result = await send({ main: ["loop"], loop: ["main"] }, "hello");
    expect(result.ok).toBe(false);
    expect(routing.seen).toEqual([]);
    expect(routing.list).not.toHaveBeenCalled();
  });

  it("still adds the adapter when no single member supports all requested inputs", async () => {
    routing.settings.capacityAdapter.audioInput.models = [fallback];
    const result = await send({ main: ["mixed"], mixed: ["gemini/gemini-2.5-flash", "anthropic/claude-sonnet-4.6"] }, [audio, { type: "file" }]);
    expect(result.ok).toBe(true);
    expect(routing.seen).toEqual(["backup"]);
  });
});
