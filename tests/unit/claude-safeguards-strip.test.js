import { describe, it, expect } from "vitest";
import { normalizeClaudePassthrough } from "../../open-sse/translator/formats/claude.js";

// #4190: newer Claude Code attaches a top-level `safeguards` object (its
// safety-classifier configuration) to /v1/messages requests. The field is not
// part of the Anthropic Messages API schema, so in native passthrough the API
// rejects the whole request with
//   400 "safeguards: Extra inputs are not permitted"
// on every account. normalizeClaudePassthrough must strip it.
describe("normalizeClaudePassthrough — safeguards field (#4190)", () => {
  const baseBody = () => ({
    model: "claude-opus-5",
    max_tokens: 1024,
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    tools: [{ name: "Read", description: "read a file", input_schema: { type: "object" } }],
    thinking: { type: "enabled", budget_tokens: 2048 },
  });

  it("strips a top-level safeguards object and leaves everything else untouched", () => {
    const body = {
      ...baseBody(),
      safeguards: { classifier: { model: "claude-haiku-4-5", threshold: 0.5 } },
    };
    const out = normalizeClaudePassthrough(body, "claude-opus-5");
    expect("safeguards" in out).toBe(false);
    expect(out.model).toBe("claude-opus-5");
    expect(out.max_tokens).toBe(1024);
    expect(out.tools).toHaveLength(1);
    expect(out.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
    expect(out.messages).toHaveLength(1);
  });

  it("strips safeguards whatever its shape (null, array, string)", () => {
    for (const safeguards of [null, [], "on", 0]) {
      const body = { ...baseBody(), safeguards };
      const out = normalizeClaudePassthrough(body, "claude-sonnet-5");
      expect("safeguards" in out, `shape ${JSON.stringify(safeguards)}`).toBe(false);
    }
  });

  it("strips safeguards for every model family, not just Opus", () => {
    for (const model of ["claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5"]) {
      const body = { ...baseBody(), model, safeguards: { enabled: true } };
      const out = normalizeClaudePassthrough(body, model);
      expect("safeguards" in out, `model ${model}`).toBe(false);
    }
  });

  it("leaves a body without safeguards unchanged", () => {
    const body = baseBody();
    const out = normalizeClaudePassthrough(body, "claude-opus-5");
    expect("safeguards" in out).toBe(false);
    expect(out.max_tokens).toBe(1024);
    expect(out.tools).toHaveLength(1);
    expect(out.messages).toHaveLength(1);
  });
});
