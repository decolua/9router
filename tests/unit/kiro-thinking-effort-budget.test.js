import { describe, expect, it } from "vitest";

import {
  KIRO_THINKING_BUDGET_DEFAULT,
  KIRO_THINKING_BUDGET_MAX,
  buildKiroAdditionalModelRequestFields,
  buildKiroAdditionalModelRequestFieldsForModel,
  buildThinkingSystemPrefix,
} from "../../open-sse/config/kiroConstants.js";

describe("Kiro Sonnet 5.5 adaptive thinking", () => {
  it.each([
    ["claude-sonnet-5.5", { reasoning_effort: "high" }, { output_config: { effort: "high" } }],
    ["claude-sonnet-5.5-thinking", { thinking: { type: "enabled", budget_tokens: 8192 } }, {}],
  ])("sends adaptive thinking without a budget for %s", (model, body, extra) => {
    expect(buildKiroAdditionalModelRequestFieldsForModel(body, model)).toEqual({
      thinking: { type: "adaptive" },
      ...extra,
    });
  });

  it.each([{}, { reasoning_effort: "none" }])("leaves thinking off for %j", (body) => {
    expect(buildKiroAdditionalModelRequestFieldsForModel(body, "claude-sonnet-5.5")).toBeUndefined();
  });
});

// On Opus, Kiro answers HTTP 200 with no reasoning content when the request carries
// `thinking: adaptive` or `output_config.effort`, so the effort tier has to be
// expressed as an enabled budget to reach the client at all.
describe("Kiro additionalModelRequestFields: effort becomes a thinking budget", () => {
  it("expresses the Claude effort tier as an enabled budget", () => {
    const fields = buildKiroAdditionalModelRequestFields(
      { reasoning_effort: "high" },
      "output_config",
      "claude-opus-5.5",
    );

    expect(fields.thinking.type).toBe("enabled");
    expect(fields.thinking.budget_tokens).toBe(24576);
    expect(fields.output_config).toBeUndefined();
  });

  it("clamps the largest tier to the Kiro ceiling", () => {
    const fields = buildKiroAdditionalModelRequestFields(
      { reasoning_effort: "max" },
      "output_config",
      "claude-opus-5.5",
    );

    expect(fields.thinking.budget_tokens).toBe(KIRO_THINKING_BUDGET_MAX);
  });

  it.each([
    {},
    { reasoning_effort: "low" },
    { reasoning: { effort: "medium" } },
  ])("preserves explicit Kiro effort with %j", (extra) => {
    const fields = buildKiroAdditionalModelRequestFields(
      { output_config: { effort: "xhigh" }, ...extra },
      "output_config",
      "claude-sonnet-5",
    );

    expect(fields.output_config).toEqual({ effort: "xhigh" });
    expect(fields.thinking.type).toBe("adaptive");
  });

  it("leaves an explicit client budget alone", () => {
    const fields = buildKiroAdditionalModelRequestFields(
      { thinking: { type: "enabled", budget_tokens: 2048 } },
      "output_config",
      "claude-opus-5.5",
    );

    expect(fields).toBeUndefined();
  });

  it("keeps the GPT effort path on the reasoning field", () => {
    const fields = buildKiroAdditionalModelRequestFields(
      { reasoning_effort: "high" },
      "reasoning",
      "gpt-5.6-sol",
    );

    expect(fields).toEqual({ reasoning: { effort: "high" } });
  });

  it("returns nothing when the request carries no effort", () => {
    expect(buildKiroAdditionalModelRequestFields({}, "output_config", "claude-opus-5.5")).toBeUndefined();
  });
});

describe("Kiro thinking system prefix", () => {
  it("clamps an oversized budget instead of forwarding it", () => {
    const prefix = buildThinkingSystemPrefix(128000);

    expect(prefix).toContain(`<max_thinking_length>${KIRO_THINKING_BUDGET_MAX}</max_thinking_length>`);
  });

  it("falls back to the default budget", () => {
    expect(buildThinkingSystemPrefix()).toContain(`<max_thinking_length>${KIRO_THINKING_BUDGET_DEFAULT}</max_thinking_length>`);
  });
});
