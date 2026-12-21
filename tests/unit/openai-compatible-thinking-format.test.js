// Dynamic compat nodes speak the plain OpenAI wire, so the thinking format must
// stay "openai" whatever the model id is called.
//
// Live case (T-112): an `openai-compatible-chat-<uuid>` connection pointed at
// https://developer.amd.com.cn/radeon/api/v1 serves MiMo-V2.6-Flash and
// GLM-5.3-Flash. The capability tables match those ids by name and used to hand
// back thinkingFormat "deepseek"/"zai", so the gateway emitted
// `thinking: {type:"enabled"}`. AMD answers HTTP 400:
//   "thinking" is not supported on /v1/chat/completions and was not applied.
//   Use "reasoning_effort" (or "reasoning.effort") to control thinking.
// reasoning_effort is accepted at every level (none..max probed live, all 200);
// `thinking` is rejected for every model on that endpoint.
import { describe, expect, it } from "vitest";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";

const AMD = "openai-compatible-chat-a23f08d4-483b-430c-95f9-1765ed02e6aa";

const applied = (provider, model, body) => {
  const copy = JSON.parse(JSON.stringify(body));
  applyThinking("openai", model, copy, provider);
  return copy;
};

describe("openai-compatible nodes never use a vendor-native thinking format", () => {
  it("coerces the model-name format to openai but keeps the reasoning flag", () => {
    for (const model of ["MiMo-V2.6-Flash", "GLM-5.3-Flash"]) {
      const caps = getCapabilitiesForModel(AMD, model);
      expect(caps.reasoning).toBe(true);
      expect(caps.thinkingFormat).toBe("openai");
    }
  });

  it("emits reasoning_effort instead of the thinking object", () => {
    const out = applied(AMD, "MiMo-V2.6-Flash", {
      messages: [{ role: "user", content: "hi" }],
      reasoning_effort: "high",
    });
    expect(out.thinking).toBeUndefined();
    expect(out.enable_thinking).toBeUndefined();
    expect(out.reasoning_effort).toBe("high");
  });

  it("translates a client thinking block into a portable effort level", () => {
    const out = applied(AMD, "GLM-5.3-Flash", {
      messages: [{ role: "user", content: "hi" }],
      thinking: { type: "enabled", budget_tokens: 4096 },
    });
    expect(out.thinking).toBeUndefined();
    expect(["low", "medium", "high"]).toContain(out.reasoning_effort);
  });

  it("still disables thinking with the portable none level", () => {
    const out = applied(AMD, "GLM-5.3-Flash", {
      messages: [{ role: "user", content: "hi" }],
      thinking: { type: "disabled" },
    });
    expect(out.thinking).toBeUndefined();
    expect(out.reasoning_effort).toBe("none");
  });

  it("leaves first-class provider formats untouched", () => {
    expect(getCapabilitiesForModel("deepseek", "deepseek-v4-flash").thinkingFormat).toBe("deepseek");
    expect(getCapabilitiesForModel("zai", "glm-5.2").thinkingFormat).toBe("zai");
    expect(getCapabilitiesForModel("anthropic", "claude-sonnet-4.6").thinkingFormat).toBe("claude-adaptive");
    expect(getCapabilitiesForModel("openai", "gpt-5.2").thinkingFormat).toBe("openai");
  });

  it("leaves anthropic-compatible nodes on the Claude wire", () => {
    const caps = getCapabilitiesForModel("anthropic-compatible-abc", "claude-sonnet-4.6");
    expect(caps.thinkingFormat).toBe("claude-adaptive");
  });
});
