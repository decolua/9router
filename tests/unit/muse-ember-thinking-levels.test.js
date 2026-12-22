import { describe, it, expect, afterEach } from "vitest";

import "../translator/registerAll.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { setCustomCapsSource } from "../../open-sse/providers/capabilities.js";

// Muse Ember advertises minimal/low/medium/high/xhigh/max on both lanes that
// serve it (OpenCode Go console API and OpenRouter via models.dev). Without a
// pattern row it fell back to the openai format list (no "max"), so a requested
// effort max was clamped to xhigh on the wire. The declared-caps stub below
// stands in for the custom-model caps / catalog that make the model reasoning-
// capable in production (master has no built-in muse-ember caps row yet).
const LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

describe("Muse Ember thinking levels include max", () => {
  afterEach(() => setCustomCapsSource(null));

  const stubReasoning = () =>
    setCustomCapsSource({ getDeclaredCaps: () => ({ reasoning: true }) });

  it("opencode-go offers max", () => {
    stubReasoning();
    expect(getThinkingLevels("opencode-go", "muse-ember-1.1")).toEqual(LEVELS);
  });

  it("openrouter offers max", () => {
    stubReasoning();
    expect(getThinkingLevels("openrouter", "meta/muse-ember-1.1")).toEqual(LEVELS);
  });

  it("unqualified providers get the muse-ember row", () => {
    stubReasoning();
    expect(getThinkingLevels("x-custom", "muse-ember-1.1")).toEqual(LEVELS);
  });

  it("effort max survives the Claude→Responses translation on opencode-go", () => {
    stubReasoning();
    const out = translateRequest(
      FORMATS.CLAUDE,
      FORMATS.OPENAI_RESPONSES,
      "muse-ember-1.1",
      {
        model: "muse-ember-1.1",
        messages: [{ role: "user", content: "hi" }],
        output_config: { effort: "max" },
      },
      true,
      null,
      "opencode-go",
    );
    expect(out.reasoning?.effort).toBe("max");
  });

  it("effort max survives the Claude→OpenAI translation on openrouter", () => {
    stubReasoning();
    const out = translateRequest(
      FORMATS.CLAUDE,
      FORMATS.OPENAI,
      "meta/muse-ember-1.1",
      {
        model: "meta/muse-ember-1.1",
        messages: [{ role: "user", content: "hi" }],
        reasoning_effort: "max",
      },
      true,
      null,
      "openrouter",
    );
    expect(out.reasoning_effort).toBe("max");
  });

  it("does not widen mimo-v2.5-pro, which rejects max on opencode-go", () => {
    stubReasoning();
    expect(getThinkingLevels("opencode-go", "mimo-v2.5-pro")).not.toContain("max");
  });
});
