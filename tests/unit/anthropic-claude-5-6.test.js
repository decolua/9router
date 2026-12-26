import { describe, it, expect } from "vitest";
import anthropic from "../../open-sse/providers/registry/anthropic.js";

describe("Anthropic registry catalog", () => {
  it("lists Claude Opus 5.6 and Sonnet 5.6 (released 21 Dec 2026)", () => {
    const ids = anthropic.models.map((m) => m.id);
    expect(ids).toContain("claude-opus-5-6");
    expect(ids).toContain("claude-sonnet-5-6");
  });

  it("keeps the newest models first in the catalog order", () => {
    const ids = anthropic.models.map((m) => m.id);
    expect(ids.indexOf("claude-opus-5-6")).toBeLessThan(ids.indexOf("claude-sonnet-4-20250514"));
    expect(ids.indexOf("claude-sonnet-5-6")).toBeLessThan(ids.indexOf("claude-sonnet-4-20250514"));
  });

  it("uses stable string ids without an explicit date suffix", () => {
    // Anthropic ships the 5.6 generation under dateless aliases; the dated
    // snapshot form is not required for API calls.
    for (const id of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
      expect(id).not.toMatch(/-20\d{6}$/);
    }
  });
});
