import { describe, expect, it } from "vitest";
import { DefaultExecutor } from "../../open-sse/executors/default.js";

describe("DefaultExecutor stream flag alignment", () => {
  it("sets stream=true when the gateway is streaming and the client omitted the flag", () => {
    const input = {
      model: "claude-sonnet-5-5",
      messages: [{ role: "user", content: "hi" }],
    };
    const out = new DefaultExecutor("openai").transformRequest("claude-sonnet-5-5", input, true, {});
    expect(out.stream).toBe(true);
    expect(input.stream).toBeUndefined();
  });

  it("sets stream=false when the gateway is not streaming", () => {
    const input = {
      model: "claude-sonnet-5-5",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    };
    const out = new DefaultExecutor("openai").transformRequest("claude-sonnet-5-5", input, false, {});
    expect(out.stream).toBe(false);
    expect(input.stream).toBe(true);
  });
});
