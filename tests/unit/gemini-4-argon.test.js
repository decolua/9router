import { describe, expect, it } from "vitest";

import { getModelUpstreamId } from "../../open-sse/config/providerModels.js";
import { AntigravityExecutor } from "../../open-sse/executors/antigravity.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { applyThinking, stripThinkingSuffix } from "../../open-sse/translator/concerns/thinkingUnified.js";

describe("Gemini 4 Argon capabilities", () => {
  it.each(["gemini", "vertex", "antigravity"])("declares level-based always-on reasoning on %s", (provider) => {
    const model = provider === "antigravity" ? "gemini-4-argon-high" : "gemini-4-argon";
    const caps = getCapabilitiesForModel(provider, model);
    expect(caps.reasoning).toBe(true);
    expect(caps.thinkingFormat).toBe("gemini-level");
    expect(caps.thinkingCanDisable).toBe(false);
    expect(caps.contextWindow).toBe(1048576);
    expect(caps.maxOutput).toBe(65536);
    expect(getThinkingLevels(provider, model)).toEqual(["low", "medium", "high"]);
  });
});

describe("Gemini 4 Argon thinking clamp", () => {
  // Argon rejects thinkingLevel "minimal" (and thinkingBudget) with HTTP 400 —
  // every path that would emit "minimal" must clamp to the lowest supported level.
  it("clamps an explicit reasoning_effort none to low", () => {
    const body = { reasoning_effort: "none" };
    applyThinking("gemini", "gemini-4-argon", body, "vertex");
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "low", includeThoughts: true });
  });

  it("clamps a small thinking budget (minimal after conversion) to low", () => {
    const body = { thinking: { type: "enabled", budget_tokens: 512 } };
    applyThinking("gemini", "gemini-4-argon", body, "vertex");
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "low", includeThoughts: true });
  });

  it("passes supported levels through untouched", () => {
    const body = { reasoning_effort: "high" };
    applyThinking("gemini", "gemini-4-argon", body, "vertex");
    expect(body.generationConfig.thinkingConfig.thinkingLevel).toBe("high");
  });

  it("keeps minimal for Gemini 3 models (regression guard)", () => {
    const body = { reasoning_effort: "none" };
    applyThinking("gemini", "gemini-3.8-flash", body, "gemini");
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "minimal", includeThoughts: false });
  });
});

describe("Gemini 4 Argon Antigravity tier", () => {
  it.each([
    ["gemini-4-argon-high", "high"],
    ["gemini-4-argon-medium", "medium"],
    ["gemini-4-argon-low", "low"],
  ])("maps %s to the wire model with a %s thinking level", (modelId, expectedLevel) => {
    const upstreamModel = getModelUpstreamId("ag", modelId);
    expect(upstreamModel).toBe(`${modelId}(${expectedLevel})`);

    const body = {
      model: stripThinkingSuffix(upstreamModel),
      request: {
        contents: [{ role: "user", parts: [{ text: "hello" }] }],
        generationConfig: {},
      },
    };

    applyThinking("antigravity", upstreamModel, body, "antigravity");
    const finalBody = new AntigravityExecutor().transformRequest(
      modelId,
      body,
      true,
      { projectId: "project", connectionId: "connection" }
    );

    expect(finalBody.model).toBe(modelId);
    expect(finalBody.request.generationConfig.thinkingConfig).toEqual({ thinkingLevel: expectedLevel, includeThoughts: true });
  });
});

describe("Gemini 4 Antigravity catalog and thinking levels (#5785)", () => {
  it.each([
    ["gemini-4-carbon", "gemini-4-carbon-high", "high", ["low", "medium", "high"]],
    ["gemini-4-argon", "gemini-4-argon-high", "high", ["low", "medium", "high"]],
    ["gemini-4-neon", "gemini-4-neon-high", "high", ["low", "medium", "high", "xhigh"]],
    ["gemini-4-hydrogen", "gemini-4-hydrogen-high", "high", ["low", "medium", "high", "xhigh"]],
  ])("maps base alias %s to %s(%s) with expected thinking levels", (baseId, expectedWire, expectedLevel, expectedLevels) => {
    const upstreamModel = getModelUpstreamId("ag", baseId);
    expect(upstreamModel).toBe(`${expectedWire}(${expectedLevel})`);
    expect(stripThinkingSuffix(upstreamModel)).toBe(expectedWire);
    expect(getThinkingLevels("antigravity", baseId)).toEqual(expectedLevels);
    expect(getThinkingLevels("ag", baseId)).toEqual(expectedLevels);
  });

  it.each([
    ["gemini-4-neon", "xhigh", "gemini-4-neon-xhigh", "xhigh"],
    ["gemini-4-neon", "max", "gemini-4-neon-xhigh", "xhigh"],
    ["gemini-4-hydrogen", "xhigh", "gemini-4-hydrogen-xhigh", "xhigh"],
    ["gemini-4-hydrogen", "max", "gemini-4-hydrogen-xhigh", "xhigh"],
    ["gemini-4-carbon", "xhigh", "gemini-4-carbon-high", "high"],
    ["gemini-4-argon", "max", "gemini-4-argon-high", "high"],
  ])("resolves %s with reasoning_effort=%s to %s(%s)", (baseId, effort, expectedWire, expectedLevel) => {
    const upstreamModel = getModelUpstreamId("ag", baseId, { reasoning_effort: effort });
    expect(upstreamModel).toBe(`${expectedWire}(${expectedLevel})`);

    const body = {
      model: stripThinkingSuffix(upstreamModel),
      request: {
        contents: [{ role: "user", parts: [{ text: "hello" }] }],
        generationConfig: {},
      },
    };

    applyThinking("antigravity", upstreamModel, body, "antigravity");
    const finalBody = new AntigravityExecutor().transformRequest(
      expectedWire,
      body,
      true,
      { projectId: "project", connectionId: "connection" }
    );

    expect(finalBody.model).toBe(expectedWire);
    expect(finalBody.request.generationConfig.thinkingConfig).toEqual({
      thinkingLevel: expectedLevel,
      includeThoughts: true,
    });
  });

  it.each([
    ["gemini-4-neon-xhigh", { reasoning: { effort: "xhigh" } }, "gemini-4-neon-xhigh(xhigh)"],
    ["gemini-4-neon-xhigh", { reasoning: { effort: "max" } }, "gemini-4-neon-xhigh(xhigh)"],
    ["gemini-4-hydrogen-xhigh", { reasoning_effort: "xhigh" }, "gemini-4-hydrogen-xhigh(xhigh)"],
    ["claude-opus-5-5-max", { output_config: { effort: "max" } }, "claude-opus-5-5-max(max)"],
    ["claude-sonnet-5-5-max", { output_config: { effort: "max" } }, "claude-sonnet-5-5-max(max)"],
    ["gemini-4-neon-xhigh", { reasoning_effort: "low" }, "gemini-4-neon-xhigh(low)"],
  ])("preserves explicit tiered model %s when client body also sends effort", (modelId, clientBody, expectedUpstream) => {
    expect(getModelUpstreamId("ag", modelId, clientBody)).toBe(expectedUpstream);
  });

  it("clamps reasoning_effort none to low for Gemini 4 Neon and Hydrogen", () => {
    for (const model of ["gemini-4-neon", "gemini-4-hydrogen"]) {
      const body = {
        reasoning_effort: "none",
        request: { contents: [], generationConfig: {} },
      };
      applyThinking("antigravity", model, body, "antigravity");
      expect(body.request.generationConfig.thinkingConfig).toEqual({
        thinkingLevel: "low",
        includeThoughts: true,
      });
    }
  });
});
