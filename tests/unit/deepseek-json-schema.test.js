import { describe, expect, it } from "vitest";
import { DefaultExecutor } from "../../open-sse/executors/default.js";

const model = "deepseek-flash";
const schema = { type: "object", properties: { city: { type: "string" } }, required: ["city"] };
const format = { type: "json_schema", json_schema: { name: "place", schema } };
const question = { role: "user", content: "Where is the Louvre?" };

describe("DeepSeek chat response format (#5139)", () => {
  it.each([true, false])("asks for JSON with the supplied schema (stream=%s)", (stream) => {
    const body = { messages: [question], response_format: format };
    const result = new DefaultExecutor("deepseek").transformRequest(model, body, stream);
    expect(result.response_format).toEqual({ type: "json_object" });
    expect(result.messages).toEqual([
      { role: "system", content: expect.stringContaining(JSON.stringify(schema, null, 2)) },
      question,
    ]);
    expect(body.messages).toEqual([question]);
    expect(body.response_format.type).toBe("json_schema");
  });

  it("preserves multipart system instructions without accumulating hints on retry", () => {
    const part = { type: "text", text: "Use French." };
    const body = { messages: [{ role: "system", content: [part] }, question], response_format: format };
    const executor = new DefaultExecutor("deepseek");
    executor.transformRequest(model, body, false);
    const retry = executor.transformRequest(model, body, false);
    expect(retry.messages[0].content).toEqual([
      part, { type: "text", text: expect.stringContaining('"city"') },
    ]);
    expect(body.messages[0].content).toEqual([part]);
  });

  it.each([
    ["deepseek", { type: "json_object" }],
    ["deepseek", { type: "json_schema" }],
    ["openai", format],
  ])("leaves %s requests alone when no fallback applies", (provider, responseFormat) => {
    const body = { messages: [question], response_format: responseFormat };
    const result = new DefaultExecutor(provider).transformRequest(model, body, false);
    expect(result.response_format).toEqual(responseFormat);
    expect(result.messages).toEqual([question]);
  });
});
