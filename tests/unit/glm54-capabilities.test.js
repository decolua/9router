import { describe, expect, it } from "vitest";

import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

// GLM-5.4 had no capabilities entry, so it fell through to the "*glm-5*" catch-all:
// a 200k window and thinkingCanDisable:true.
//
// docs.z.ai/guides/llm/glm-5.4: 1M context, 128K max output, "Text parameters are
// consistent with GLM-5.3". docs.z.ai/guides/capabilities/thinking: "GLM-5.4, GLM-5.3
// and GLM-5.3-Flash no longer support disabling thinking (an error will occur if the
// thinking.type parameter in the API request is set to disabled)", and
// reasoning_effort is supported from GLM-5.2 onward.

const providers = ["glm", "glm-cn"];

describe("GLM-5.4 capabilities", () => {
  it.each(providers)("%s/glm-5.4 has a 1M window and 128K output", (provider) => {
    const caps = getCapabilitiesForModel(provider, "glm-5.4");
    expect(caps.contextWindow).toBe(1000000);
    expect(caps.maxOutput).toBe(128000);
  });

  it.each(providers)("%s/glm-5.4 cannot disable thinking and supports reasoning_effort", (provider) => {
    const caps = getCapabilitiesForModel(provider, "glm-5.4");
    expect(caps.thinkingFormat).toBe("zai");
    expect(caps.thinkingCanDisable).toBe(false);
    expect(caps.thinkingEffortSupported).toBe(true);
  });

  it.each([
    ["reasoning_effort: none", { reasoning_effort: "none" }],
    ["thinking.type: disabled", { thinking: { type: "disabled" } }],
  ])("%s leaves thinking enabled rather than disabling it", (_label, seed) => {
    const body = structuredClone(seed);
    applyThinking("claude", "glm-5.4", body, "glm");
    expect(body.enable_thinking).toBeUndefined();
    expect(body.thinking?.type).not.toBe("disabled");
  });

  it.each(providers)("%s/glm-5.4 accepts image, video and document input", (provider) => {
    const caps = getCapabilitiesForModel(provider, "glm-5.4");
    expect(caps.vision).toBe(true);
    expect(caps.videoInput).toBe(true);
    expect(caps.pdf).toBe(true);
  });

  it("does not change the GLM-5 catch-all", () => {
    const caps = getCapabilitiesForModel("glm", "glm-5");
    expect(caps.contextWindow).toBe(200000);
    expect(caps.thinkingCanDisable).toBe(true);
  });
});
