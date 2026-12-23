import { describe, expect, it } from "vitest";
import { translateRequest } from "../../open-sse/translator/index.js";
import { CodexExecutor } from "../../open-sse/executors/codex.js";

const model = "gpt-6.3-astra";
function convert(options = {}) {
  const body = {
    messages: [{ role: "user", content: "Check the weather" }],
    tools: [{ type: "function", function: { name: "weather", parameters: { type: "object" } } }],
    ...options,
  };
  return translateRequest("openai", "openai-responses", model, body, true, {}, "codex");
}

describe("Chat controls on Responses requests", () => {
  it.each([
    ["none", "none"], ["auto", "auto"], ["required", "required"],
    [{ type: "function", function: { name: "weather" } }, { type: "function", name: "weather" }],
  ])("keeps %j through Codex Lite", (choice, expected) => {
    const request = convert({ tool_choice: choice, parallel_tool_calls: true });
    expect(request.tool_choice).toEqual(expected);
    expect(request.parallel_tool_calls).toBe(true);
    const wire = new CodexExecutor().transformRequest(model, request, true, {});
    expect(wire.tool_choice).toEqual(expected);
    expect(wire.parallel_tool_calls).toBe(false);
  });

  it("keeps an explicit false and leaves omitted controls unset", () => {
    expect(convert({ parallel_tool_calls: false }).parallel_tool_calls).toBe(false);
    const request = convert();
    for (const field of ["parallel_tool_calls", "tool_choice", "text"]) {
      expect(request).not.toHaveProperty(field);
    }
  });

  it.each(["text", "json_object"])("maps %s to text.format", (type) => {
    expect(convert({ response_format: { type } }).text).toEqual({ format: { type } });
  });

  it("flattens json_schema and preserves explicit strict=false", () => {
    const json_schema = { name: "report", description: "Weather", strict: false, schema: { type: "object" } };
    const request = convert({ response_format: { type: "json_schema", json_schema } });
    const wire = new CodexExecutor().transformRequest(model, request, true, {});
    expect(wire.text).toEqual({ format: { type: "json_schema", ...json_schema } });
    expect(wire).not.toHaveProperty("response_format");
  });
});
