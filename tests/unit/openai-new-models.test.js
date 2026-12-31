import { describe, it, expect } from "vitest";
import openai from "../../open-sse/providers/registry/openai.js";

describe("OpenAI registry catalog", () => {
  it("lists the GPT-Image-2.6 Flare and Sunburst variants (4 Nov 2026)", () => {
    const ids = openai.models.map((m) => m.id);
    expect(ids).toContain("gpt-image-2.6-flare");
    expect(ids).toContain("gpt-image-2.6-sunburst");
  });

  it("keeps the 2.6 image variants on the generations endpoint parameter surface", () => {
    for (const id of ["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"]) {
      const model = openai.models.find((m) => m.id === id);
      expect(model.kind).toBe("image");
      expect(model.params).toEqual(["n","size","quality","response_format"]);
    }
  });
});
