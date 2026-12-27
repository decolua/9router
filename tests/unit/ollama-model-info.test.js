import { describe, expect, it } from "vitest";

import { findModelEntry, toOllamaDetails, toOllamaShow } from "../../open-sse/services/ollamaModelInfo.js";
import { toOllamaTags } from "../../open-sse/services/ollamaTags.js";

const ENTRY = {
  id: "ollama/gpt-oss:120b",
  context_length: 131072,
  capabilities: { tools: true, reasoning: true, vision: false, contextWindow: 131072 },
};

describe("toOllamaShow", () => {
  it("reports the context length under <family>.context_length in model_info", () => {
    const show = toOllamaShow(ENTRY);

    expect(show.model_info["ollama.context_length"]).toBe(131072);
    expect(show.model_info["general.architecture"]).toBe("ollama");
  });

  it("falls back to the capabilities context window when the entry has no context_length", () => {
    const show = toOllamaShow({ id: "xai/grok-4", capabilities: { contextWindow: 256000 } });

    expect(show.model_info["xai.context_length"]).toBe(256000);
  });

  it("leaves the context length out when the gateway does not know it", () => {
    const show = toOllamaShow({ id: "team-combo" });

    expect(show.model_info).toEqual({ "general.architecture": "9router" });
  });

  it.each([
    ["tools and reasoning", { tools: true, reasoning: true }, ["completion", "tools", "thinking"]],
    ["vision", { vision: true }, ["completion", "vision"]],
    ["nothing known", {}, ["completion"]],
  ])("maps capabilities to Ollama names: %s", (_label, capabilities, expected) => {
    expect(toOllamaShow({ id: "a/b", capabilities }).capabilities).toEqual(expected);
  });

  it("uses empty strings for the fields a gateway cannot know", () => {
    expect(toOllamaDetails(ENTRY)).toMatchObject({ parameter_size: "", quantization_level: "", format: "" });
  });

  it("declares the fields Ollama's OpenAPI ShowResponse lists", () => {
    expect(toOllamaShow(ENTRY)).toMatchObject({
      renderer: "",
      parser: "",
      template_source: "none",
      license: "",
      licenses: [],
      modified_at: "1970-01-01T00:00:00.000Z",
      parameters: "",
      template: "",
      modelfile: "",
    });
  });

  it("reports only the embedding capability for an embedding model", () => {
    expect(toOllamaShow({ id: "a/embed", kind: "embedding", capabilities: { tools: true } }).capabilities).toEqual(["embedding"]);
  });

  it("reports modified_at as ISO 8601 when the list entry has a created time", () => {
    expect(toOllamaShow({ id: "a/b", created: 1_700_000_000 }).modified_at).toBe("2023-11-14T22:13:20.000Z");
  });
});

describe("findModelEntry", () => {
  const MODELS = [ENTRY, { id: "team-combo" }];

  it("finds a model by its exact id", () => {
    expect(findModelEntry(MODELS, "team-combo")).toBe(MODELS[1]);
  });

  it("accepts the :latest tag Ollama clients append to a bare name", () => {
    expect(findModelEntry(MODELS, "team-combo:latest")).toBe(MODELS[1]);
  });

  it("prefers an exact id that itself ends in :latest", () => {
    const models = [{ id: "x:latest" }, { id: "x" }];

    expect(findModelEntry(models, "x:latest")).toBe(models[0]);
  });

  it.each([["unknown", "nope"], ["empty", ""], ["non-string", 5]])("returns null for %s names", (_label, name) => {
    expect(findModelEntry(MODELS, name)).toBeNull();
  });
});

describe("toOllamaTags details", () => {
  it("adds the details block with the provider as family", () => {
    const { models } = toOllamaTags([ENTRY]);

    expect(models[0].details).toMatchObject({ family: "ollama", families: ["ollama"] });
  });
});
