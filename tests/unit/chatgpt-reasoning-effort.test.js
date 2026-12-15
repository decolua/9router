// Regression: Claude Code sends a top-level reasoning_effort. The ChatGPT plan
// endpoint speaks the Responses API, which only accepts reasoning.effort, and
// answered every such request with 400 "Unsupported parameter: reasoning_effort".
import { describe, expect, it } from "vitest";
import { prepareChatGptRequest } from "../../open-sse/executors/chatgpt.js";

const input = [{ role: "user", content: "hi" }];

describe("prepareChatGptRequest — reasoning_effort", () => {
  it("moves top-level reasoning_effort into reasoning.effort", () => {
    const body = prepareChatGptRequest("gpt-6.3-astra", { input, reasoning_effort: "high" });
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(body.reasoning).toEqual({ effort: "high" });
  });

  it("keeps an explicit reasoning.effort and other reasoning fields", () => {
    const body = prepareChatGptRequest("gpt-6.3-astra", {
      input,
      reasoning_effort: "high",
      reasoning: { effort: "low", summary: "auto" },
    });
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(body.reasoning).toEqual({ effort: "low", summary: "auto" });
  });

  it("adds effort next to an existing summary", () => {
    const body = prepareChatGptRequest("gpt-6.3-astra", {
      input,
      reasoning_effort: "medium",
      reasoning: { summary: "auto" },
    });
    expect(body.reasoning).toEqual({ summary: "auto", effort: "medium" });
  });

  it("maps max to xhigh and drops none", () => {
    expect(prepareChatGptRequest("m", { input, reasoning_effort: "max" }).reasoning).toEqual({ effort: "xhigh" });
    const none = prepareChatGptRequest("m", { input, reasoning_effort: "none" });
    expect(none).not.toHaveProperty("reasoning_effort");
    expect(none).not.toHaveProperty("reasoning");
  });

  it("leaves requests without reasoning_effort untouched", () => {
    const body = prepareChatGptRequest("m", { input });
    expect(body).not.toHaveProperty("reasoning");
  });
});
