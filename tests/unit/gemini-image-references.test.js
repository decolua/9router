import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleImageGenerationCore } from "open-sse/handlers/imageGenerationCore.js";
import { getExecutor } from "open-sse/executors/index.js";

const one = "data:image/jpeg;base64,AQID";
const two = "data:image/png;base64,BAUG";
const output = { candidates: [{ content: { parts: [{ inlineData: { data: "ok" } }] } }] };
let execute;
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(output)));
  execute = vi.spyOn(getExecutor("antigravity"), "execute").mockImplementation(async () => ({
    response: Response.json(output),
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function generate(provider, body) {
  return handleImageGenerationCore({
    modelInfo: { provider, model: "gemini-3.1-flash-image" },
    credentials: { apiKey: "fixture" }, body: { prompt: "edit", ...body },
  });
}

for (const provider of ["gemini", "antigravity"]) {
  const request = () => provider === "gemini" ? JSON.parse(fetch.mock.calls[0][1].body) : execute.mock.calls[0][0].body;
  it(provider + " preserves reference arrays in order before the prompt", async () => {
    const result = await generate(provider, {
      images: [one, { image_url: { url: two } }], image: [{ b64_json: "BwgJ" }],
    });
    expect(result.success).toBe(true);
    expect(request().contents[0].parts).toEqual([
      { inlineData: { mimeType: "image/jpeg", data: "AQID" } },
      { inlineData: { mimeType: "image/png", data: "BAUG" } },
      { inlineData: { mimeType: "image/png", data: "BwgJ" } },
      { text: "edit" },
    ]);
  });

  it.each([
    { image: "https://example.test/a?token=private" },
    { image_url: { url: "http://example.test/private" } },
    { reference_images: [one, { url: "https://example.test/private" }] },
    { images: [one, "data:image/png;base64,%%%"] },
    { image: { url: "file:///private" } },
  ])(provider + " rejects an unreadable reference without sending a partial edit", async body => {
    const result = await generate(provider, body);
    expect(result.status).toBe(400);
    expect(result.error).toMatch(/base64/i);
    expect(result.error).not.toContain("private");
    expect(fetch).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it(provider + " keeps text-only requests intact", async () => {
    expect((await generate(provider, {})).success).toBe(true);
    expect(request().contents[0].parts).toEqual([{ text: "edit" }]);
  });
}

it("returns a validation error instead of truncating the Antigravity list", async () => {
  expect((await generate("antigravity", { images: Array(11).fill(one) })).status).toBe(400);
  expect(execute).not.toHaveBeenCalled();
});
