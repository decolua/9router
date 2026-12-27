import { describe, expect, it } from "vitest";

import { toOllamaTags } from "../../open-sse/services/ollamaTags.js";

describe("toOllamaTags", () => {
  it("lists every model id as name and model", () => {
    const { models } = toOllamaTags([{ id: "ollama/gpt-oss:120b" }, { id: "my-combo" }]);

    expect(models.map((m) => [m.name, m.model])).toEqual([
      ["ollama/gpt-oss:120b", "ollama/gpt-oss:120b"],
      ["my-combo", "my-combo"],
    ]);
  });

  it("converts created seconds to an ISO modified_at", () => {
    const { models } = toOllamaTags([{ id: "a", created: 1_700_000_000 }]);

    expect(models[0].modified_at).toBe("2023-11-14T22:13:20.000Z");
  });

  it("uses the epoch when created is missing", () => {
    const { models } = toOllamaTags([{ id: "a" }]);

    expect(models[0].modified_at).toBe("1970-01-01T00:00:00.000Z");
  });

  it("uses the epoch when created is finite but out of range", () => {
    const { models } = toOllamaTags([{ id: "a", created: 1e20 }]);

    expect(models[0].modified_at).toBe("1970-01-01T00:00:00.000Z");
  });

  it("does not invent size or digest, and leaves the unknown detail fields empty", () => {
    const { models } = toOllamaTags([{ id: "a", created: 1 }]);

    expect(Object.keys(models[0]).sort()).toEqual(["details", "model", "modified_at", "name"]);
    expect(models[0].details).toMatchObject({ parameter_size: "", quantization_level: "" });
  });

  it("skips entries without a string id and lists duplicates once", () => {
    const { models } = toOllamaTags([{ id: "a" }, { id: "a" }, { id: 7 }, null, {}, { id: "" }]);

    expect(models.map((m) => m.name)).toEqual(["a"]);
  });

  it("returns an empty list for a non-array input", () => {
    expect(toOllamaTags(undefined)).toEqual({ models: [] });
  });
});
