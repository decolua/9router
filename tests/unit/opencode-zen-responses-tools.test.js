import { describe, expect, it } from "vitest";
import { OpenCodeZenExecutor } from "../../open-sse/executors/opencode-zen.js";

// Registry Responses models (muse-ember, gpt-5.x, grok, muse-spark…) must get the
// flat /responses fingerprint tools; nested Chat-Completions tool shape 400s
// upstream with "Missing required parameter: tools[N].name".
describe("OpenCodeZenExecutor responses-format tools", () => {
  for (const model of ["muse-ember-1.1", "gpt-5.6-terra", "grok-4.7", "muse-spark-1.3"]) {
    it(`emits flat named fingerprint tools for ${model}`, () => {
      const executor = new OpenCodeZenExecutor();
      const body = {
        model,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
        stream: true,
        store: false,
      };
      const out = executor.transformRequest(model, body, true, {});
      expect(Array.isArray(out.tools)).toBe(true);
      for (const tool of out.tools) {
        expect(tool.type).toBe("function");
        expect(typeof tool.name).toBe("string");
        expect(tool.function).toBeUndefined();
      }
      expect(out.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["bash", "glob", "grep", "read"]));
    });
  }

  it("keeps chat-format fingerprint tools for chat models", () => {
    const executor = new OpenCodeZenExecutor();
    const body = { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], stream: true };
    const out = executor.transformRequest("deepseek-v4.1-flash", body, true, {});
    expect(out.tools.length).toBeGreaterThan(0);
    expect(out.tools.every((t) => t.function?.name)).toBe(true);
  });
});
