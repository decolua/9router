// Structured output through the gemini translation boundary.
// Native gemini callers send generationConfig.responseJsonSchema /
// responseMimeType, but neither translator mapped the pair — the contract
// silently vanished whenever routing crossed a non-gemini upstream, and
// OpenAI-shaped callers never got server-side enforcement back on gemini.
import { describe, it, expect } from "vitest";
import "./registerAll.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const T = (src, tgt, body) => translateRequest(src, tgt, "m", body, true, null, null);

const SCHEMA = {
  type: "object",
  required: ["not_found"],
  properties: { not_found: { type: "array", items: { type: "string" } } },
};

describe("gemini structured-output passthrough", () => {
  it("gemini responseJsonSchema maps to openai response_format json_schema", () => {
    const out = T(FORMATS.GEMINI, FORMATS.OPENAI, {
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      generationConfig: {
        responseMimeType: "application/json",
        responseJsonSchema: SCHEMA,
      },
    });
    expect(out.response_format?.type).toBe("json_schema");
    expect(out.response_format?.json_schema?.schema).toEqual(SCHEMA);
  });

  it("gemini responseMimeType alone maps to json_object", () => {
    const out = T(FORMATS.GEMINI, FORMATS.OPENAI, {
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      generationConfig: { responseMimeType: "application/json" },
    });
    expect(out.response_format?.type).toBe("json_object");
  });

  it("openai response_format json_schema maps back to gemini responseJsonSchema", () => {
    const out = T(FORMATS.OPENAI, FORMATS.GEMINI, {
      messages: [{ role: "user", content: "hi" }],
      response_format: { type: "json_schema", json_schema: { schema: SCHEMA } },
    });
    const gc = out.generationConfig || out.request?.generationConfig || {};
    expect(gc.responseMimeType).toBe("application/json");
    expect(gc.responseJsonSchema).toEqual(SCHEMA);
  });

  it("gemini schema survives the openai bridge round-trip", () => {
    // gemini inbound -> non-gemini upstream: the schema must still be
    // present in the intermediate openai shape.
    const bridged = T(FORMATS.GEMINI, FORMATS.OPENAI, {
      contents: [{ role: "user", parts: [{ text: "extract" }] }],
      generationConfig: { responseJsonSchema: SCHEMA },
    });
    expect(JSON.stringify(bridged)).toContain("not_found");
  });
});
