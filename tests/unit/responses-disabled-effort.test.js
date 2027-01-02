/**
 * Codex thinking-off emits reasoning effort "disabled" (configuration_update
 * history items). Strict Responses upstreams (cx/gpt-6.3-astra) accept only
 * none|low|medium|high|xhigh|max and 400 the whole request on "disabled".
 * 9Router must normalize disabled → none at every translation boundary.
 */
import { describe, it, expect } from "vitest";
import {
  openaiToOpenAIResponsesRequest,
  openaiResponsesToOpenAIRequest,
} from "../../open-sse/translator/request/openai-responses.js";
import { extractThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";

describe("reasoning effort 'disabled' normalization", () => {
  it("extractThinking treats disabled as none in all shapes", () => {
    expect(extractThinking({ reasoning_effort: "disabled" })).toEqual({ mode: "none" });
    expect(extractThinking({ reasoning: { effort: "disabled" } })).toEqual({ mode: "none" });
    expect(extractThinking({ output_config: { effort: "disabled" } })).toEqual({ mode: "none" });
  });

  it("responses passthrough sanitizes configuration_update items and top-level reasoning", () => {
    const body = {
      input: [
        { type: "configuration_update", reasoning: { effort: "disabled" } },
        { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
      ],
      reasoning: { effort: "disabled", summary: "auto" },
    };
    const out = openaiToOpenAIResponsesRequest("cx/gpt-6.3-astra[1m]", body, true, null);
    expect(out.input[0].reasoning.effort).toBe("none");
    expect(out.reasoning.effort).toBe("none");
    // original body untouched
    expect(body.input[0].reasoning.effort).toBe("disabled");
    expect(body.reasoning.effort).toBe("disabled");
  });

  it("chat → responses maps disabled reasoning_effort/reasoning to none", () => {
    const msg = [{ role: "user", content: "hi" }];
    const a = openaiToOpenAIResponsesRequest("gpt-6.3-astra", { messages: msg, reasoning_effort: "disabled" }, true, null);
    expect(a.reasoning.effort).toBe("none");
    const b = openaiToOpenAIResponsesRequest("gpt-6.3-astra", { messages: msg, reasoning: { effort: "disabled" } }, true, null);
    expect(b.reasoning.effort).toBe("none");
  });

  it("responses → chat maps disabled effort to reasoning_effort none", () => {
    const body = {
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      reasoning: { effort: "disabled" },
    };
    const out = openaiResponsesToOpenAIRequest("gpt-6.3-astra", body, true, null);
    expect(out.reasoning_effort).toBe("none");
  });

  it("non-disabled efforts pass through unchanged", () => {
    const body = {
      input: [{ type: "configuration_update", reasoning: { effort: "high" } }],
      reasoning: { effort: "xhigh" },
    };
    const out = openaiToOpenAIResponsesRequest("gpt-6.3-astra", body, true, null);
    expect(out.input[0].reasoning.effort).toBe("high");
    expect(out.reasoning.effort).toBe("xhigh");
  });
});
