// Antigravity → OpenAI: inlineData must be translated by MIME type, not always
// emitted as an OpenAI `image_url`. A text attachment (e.g. text/markdown) sent
// as base64 inlineData becomes a `data:text/markdown;base64,...` image, which
// Claude/Codex reject with HTTP 400. Non-image MIME types must never be emitted
// as `image_url`. (#5907)
import { describe, it, expect } from "vitest";
import "./registerAll.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const AG2O = (req) =>
  translateRequest(FORMATS.ANTIGRAVITY, FORMATS.OPENAI, "m", { request: req }, true, null, null);

const b64 = (s) => Buffer.from(s, "utf8").toString("base64");

function userContent(out) {
  const msg = out.messages.find((m) => m.role === "user");
  const content = msg?.content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content : [];
}

describe("Antigravity → OpenAI inlineData MIME handling (#5907)", () => {
  it("text/markdown inlineData becomes decoded text, not image_url", () => {
    const markdown = "# Title\n\nHello **world**.\n";
    const out = AG2O({
      contents: [{ role: "user", parts: [{ inlineData: { mimeType: "text/markdown", data: b64(markdown) } }] }],
    });

    const parts = userContent(out);
    expect(parts.some((p) => p.type === "image_url")).toBe(false);
    const text = parts.filter((p) => p.type === "text").map((p) => p.text).join("");
    expect(text).toContain("# Title");
    expect(text).toContain("Hello **world**.");
  });

  it("text/plain and application/json inlineData become decoded text", () => {
    const json = JSON.stringify({ hello: "world" });
    const out = AG2O({
      contents: [
        { role: "user", parts: [{ inlineData: { mimeType: "text/plain", data: b64("plain text") } }] },
        { role: "user", parts: [{ inlineData: { mimeType: "application/json", data: b64(json) } }] },
      ],
    });

    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain("image_url");
    expect(serialized).toContain("plain text");
    expect(serialized).toContain("hello");
  });

  it("image inlineData is still emitted as image_url", () => {
    const out = AG2O({
      contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: b64("PNGDATA") } }] }],
    });

    const parts = userContent(out);
    const img = parts.find((p) => p.type === "image_url");
    expect(img).toBeTruthy();
    expect(img.image_url.url).toMatch(/^data:image\/png;base64,/);
  });

  it("a non-image, non-text MIME type is never emitted as image_url", () => {
    const out = AG2O({
      contents: [{ role: "user", parts: [{ inlineData: { mimeType: "application/octet-stream", data: b64("\x00\x01\x02") } }] }],
    });

    expect(JSON.stringify(out)).not.toContain("image_url");
  });
});
