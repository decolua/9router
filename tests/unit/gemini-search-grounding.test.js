import { describe, expect, it } from "vitest";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const fn = { type: "function", function: { name: "lookup_weather", parameters: { type: "object", properties: {} } } };

function translate(body, model = "gemini-3.8-flash", target = FORMATS.GEMINI) {
  return translateRequest(FORMATS.OPENAI, target, model, {
    messages: [{ role: "user", content: "Check the latest forecast" }], ...body,
  }, false, null, "gemini");
}

describe("OpenAI search grounding on the Gemini GenerateContent route", () => {
  it.each(["web_search", "web_search_preview"])("preserves the Responses API %s tool through the OpenAI pivot", (type) => {
    const request = translateRequest(FORMATS.OPENAI_RESPONSES, FORMATS.GEMINI, "gemini-3.8-flash", {
      input: "Check the latest forecast",
      tools: [{ type }, { type: "function", ...fn.function }],
    }, false, null, "gemini");

    expect(request.tools).toEqual([
      { functionDeclarations: [expect.objectContaining({ name: "lookup_weather" })] },
      { googleSearch: {} },
    ]);
  });

  it.each([
    { tools: [{ type: "web_search" }, { type: "web_search_preview" }] },
    { web_search_options: {} },
  ])("enables Google Search once for an explicit search request", (body) => {
    const request = translate(body, "gemini-2.5-flash");
    expect(request.tools).toEqual([{ googleSearch: {} }]);
    expect(request).not.toHaveProperty("toolConfig");
  });

  it.each(["gemini-3.8-flash", "gemini-4-hydrogen"])("keeps the function declaration alongside search on %s", (model) => {
    const request = translate({ tools: [{ type: "web_search" }, fn] }, model);
    expect(request.tools).toEqual([
      { functionDeclarations: [expect.objectContaining({ name: "lookup_weather" })] },
      { googleSearch: {} },
    ]);
    expect(request.toolConfig).toEqual({ includeServerSideToolInvocations: true });
  });

  it("keeps functions available on Gemini 2.5 when the tools cannot be combined", () => {
    const request = translate({ tools: [fn, { type: "web_search" }] }, "gemini-2.5-flash");
    expect(request.tools).toEqual([{ functionDeclarations: [expect.objectContaining({ name: "lookup_weather" })] }]);
    expect(request).not.toHaveProperty("toolConfig");
  });

  it("supports search-only requests and preserves functions in mixed requests on Vertex", () => {
    const search = { type: "web_search" };
    expect(translate({ tools: [search] }, "gemini-3.8-flash", FORMATS.VERTEX).tools)
      .toEqual([{ googleSearch: {} }]);

    const request = translate({ tools: [search, fn] }, "gemini-3.8-flash", FORMATS.VERTEX);
    expect(request.tools).toEqual([{ functionDeclarations: [expect.objectContaining({ name: "lookup_weather" })] }]);
    expect(request).not.toHaveProperty("toolConfig");
  });

  it("leaves function-only requests unchanged and respects search being disabled", () => {
    const request = translate({ tools: [fn] });
    expect(request.tools).toEqual([{ functionDeclarations: [expect.objectContaining({ name: "lookup_weather" })] }]);
    expect(request).not.toHaveProperty("toolConfig");
    expect(translate({ tools: [{ type: "web_search" }], tool_choice: "none" })).not.toHaveProperty("tools");
  });

  it("does not add a native Gemini tool to the Cloud Code envelope", () => {
    const request = translate({ tools: [{ type: "web_search" }] }, "gemini-3.8-flash", FORMATS.GEMINI_CLI);
    expect(request.request.tools).toBeUndefined();
    expect(request.request).not.toHaveProperty("toolConfig");
  });
});
