import { describe, it, expect } from "vitest";
import { detectRequiredCapabilities, reorderByCapabilities, handleComboChat } from "../../open-sse/services/combo.js";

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

  it("web_search tool -> search", () => {
    const r = detectRequiredCapabilities({ messages: [{ role: "user", content: "q" }], tools: [
      { type: "web_search" },
    ] });
    expect(r.has("search")).toBe(true);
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
