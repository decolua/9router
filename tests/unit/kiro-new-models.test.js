import { describe, it, expect } from "vitest";
import kiro from "../../open-sse/providers/registry/kiro.js";

describe("Kiro registry catalog", () => {
  it("lists the Claude 5.6 generation (21 Dec 2026)", () => {
    const ids = kiro.models.map((m) => m.id);
    expect(ids).toContain("claude-sonnet-5.6");
    expect(ids).toContain("claude-sonnet-5.6-thinking");
    expect(ids).toContain("claude-sonnet-5.6-agentic");
    expect(ids).toContain("claude-sonnet-5.6-thinking-agentic");
  });

  it("lists Claude Haiku 5.5 (7 Oct 2026) with all four variants", () => {
    for (const suffix of ["", "-thinking", "-agentic", "-thinking-agentic"]) {
      expect(kiro.models.map((m) => m.id)).toContain(`claude-haiku-5.5${suffix}`);
    }
  });

  it("lists GPT 6.2 Astra among the non-Anthropic models", () => {
    const model = kiro.models.find((m) => m.id === "gpt-6.2-astra");
    expect(model).toBeDefined();
  });

  it("keeps the 5.6 Sonnet generation ahead of the 5.5 Opus entries", () => {
    const ids = kiro.models.map((m) => m.id);
    expect(ids.indexOf("claude-sonnet-5.6")).toBeLessThan(ids.indexOf("claude-opus-5.5"));
  });
});
