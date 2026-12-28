import { describe, expect, it } from "vitest";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { OpenCodeExecutor } from "../../open-sse/executors/opencode.js";
import "../translator/registerAll.js";
import { translateRequest } from "../../open-sse/translator/index.js";

// oc/deepseek-v4.1-flash-free (OpenCode Zen free lane) serves exactly low|high|max.
// The generic *deepseek-v4.* declarations (medium/xhigh) do not apply, and the
// DeepSeek-API low/medium→high collapse must not swallow "low" — otherwise the
// model's low tier is unreachable from 9router.
const MODEL = "deepseek-v4.1-flash-free";
const PROVIDER = "opencode";
const LEVELS = ["low", "high", "max"];

const effortOnWire = (level, { model = MODEL, provider = PROVIDER, format = FORMATS.OPENAI } = {}) => {
  const body = { model, messages: [], reasoning_effort: level };
  applyThinking(format, model, body, provider);
  return body.reasoning_effort;
};

describe("oc/deepseek-v4.1-flash-free reasoning levels", () => {
  it("advertises exactly low|high|max", () => {
    expect(getThinkingLevels(PROVIDER, MODEL)).toEqual(LEVELS);
    expect(getThinkingLevels(PROVIDER, `oc/${MODEL}`)).toEqual(LEVELS);
    expect(getThinkingLevels(PROVIDER, `${MODEL}(max)`)).toEqual(LEVELS);
  });

  it("resolves the same set through the oc alias and the keyed zen lane", () => {
    for (const provider of ["oc", "opencode-zen", "ocz"]) {
      expect(getThinkingLevels(provider, MODEL)).toEqual(LEVELS);
    }
  });

  it("stays a reasoning model with the deepseek wire format", () => {
    expect(getCapabilitiesForModel(PROVIDER, MODEL)).toMatchObject({
      reasoning: true,
      thinkingFormat: "deepseek",
    });
  });

  it("forwards low|high|max verbatim", () => {
    for (const level of LEVELS) expect(effortOnWire(level)).toBe(level);
  });

  it("collapses the levels the model does not serve", () => {
    expect(effortOnWire("minimal")).toBe("low");
    expect(effortOnWire("medium")).toBe("high");
    expect(effortOnWire("xhigh")).toBe("high");
    expect(effortOnWire("ultra")).toBe("max");
  });

  it("keeps thinking disable working (no effort on the wire)", () => {
    const body = { model: MODEL, messages: [], reasoning_effort: "none" };
    applyThinking(FORMATS.OPENAI, MODEL, body, PROVIDER);
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.thinking).toEqual({ type: "disabled" });
  });

  it("keeps the DeepSeek-API collapse for models whose declared set has no low", () => {
    expect(effortOnWire("low", { model: "deepseek-v4-pro", provider: "deepseek" })).toBe("high");
  });

  it("applies the documented DeepSeek effort mapping on a custom vLLM-style host", () => {
    const provider = "openai-compatible-chat-blablador-test";
    const model = "DeepSeek V4.1 Flash 1214 - fast reasoning & coding, 1M context";
    expect(getThinkingLevels(provider, model)).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
    expect(effortOnWire("minimal", { model, provider })).toBe("low");
    expect(effortOnWire("low", { model, provider })).toBe("low");
    expect(effortOnWire("medium", { model, provider })).toBe("high");
    expect(effortOnWire("high", { model, provider })).toBe("high");
    expect(effortOnWire("xhigh", { model, provider })).toBe("high");
    expect(effortOnWire("max", { model, provider })).toBe("max");
    expect(effortOnWire("ultra", { model, provider })).toBe("max");
  });

  it("keeps the max→high clamp for backends that reject max", () => {
    expect(effortOnWire("max", { model: "mimo-v2.6-flash", provider: "opencode-go" })).toBe("high");
  });

  it("sends the requested level to the OpenCode free chat endpoint end to end", () => {
    const executor = new OpenCodeExecutor();
    for (const level of LEVELS) {
      // The handler strips the provider prefix before dispatch, so the executor
      // only ever sees the bare upstream id (oc/... → keep it that way).
      const body = {
        model: MODEL,
        messages: [{ role: "user", content: "Reply with the single word: ok" }],
        reasoning_effort: level,
        max_tokens: 2048,
      };
      const translated = translateRequest(FORMATS.OPENAI, FORMATS.OPENAI, MODEL, body, true, {}, PROVIDER);
      const out = executor.transformRequest(MODEL, translated, true, { connectionId: "oc-deepseek-effort-test" });
      expect(executor.buildUrl(MODEL)).toBe("https://opencode.ai/inference/openai/v1/chat/completions");
      expect(out.reasoning_effort).toBe(level);
      expect(out.model).toBe(MODEL);
    }
  });
});
