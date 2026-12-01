import { describe, expect, it } from "vitest";
import "./registerAll.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const documentText = "# Hướng dẫn 🌿\nNội dung tiếng Việt";
const encodedDocument = Buffer.from(documentText, "utf8").toString("base64");

function translateInline(mimeType, data, target = FORMATS.OPENAI) {
  const body = {
    userAgent: "antigravity",
    request: {
      contents: [{
        role: "user",
        parts: [
          { text: "Read this file:" },
          { inlineData: { mimeType, data } },
          { text: "End of file." },
        ],
      }],
    },
  };
  return translateRequest(FORMATS.ANTIGRAVITY, target, "test-model", body, true, {}, "openai");
}

describe("Antigravity inline text attachments", () => {
  it.each([
    "text/markdown",
    "TEXT/PLAIN; charset=utf-8",
    "application/json",
    "application/ld+json",
    "application/xml",
    "application/soap+xml",
    "application/yaml",
    "application/x-yaml",
  ])("decodes %s as UTF-8 text while preserving adjacent parts", (mime) => {
    const out = translateInline(mime, encodedDocument);
    expect(out.messages[0].content).toEqual([
      { type: "text", text: "Read this file:" },
      { type: "text", text: documentText },
      { type: "text", text: "End of file." },
    ]);
  });

  it.each([
    [FORMATS.CLAUDE, "messages", "text"],
    [FORMATS.OPENAI_RESPONSES, "input", "input_text"],
  ])("keeps Markdown as text in the %s target format", (target, field, type) => {
    const out = translateInline("text/markdown", encodedDocument, target);
    expect(out[field][0].content).toContainEqual({ type, text: documentText });
    expect(JSON.stringify(out[field][0].content)).not.toContain("image_url");
  });

  it("preserves image attachments and their order", () => {
    const out = translateInline("image/png", "iVBORw0KGgo=");
    expect(out.messages[0].content).toEqual([
      { type: "text", text: "Read this file:" },
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
      { type: "text", text: "End of file." },
    ]);
  });

  it("normalizes image MIME parameters without changing the image data", () => {
    const out = translateInline("IMAGE/PNG; name=example.png", "iVBORw0KGgo=");
    expect(out.messages[0].content[1]).toEqual({
      type: "image_url",
      image_url: { url: "data:image/png;base64,iVBORw0KGgo=" },
    });
  });

  it("keeps SVG as an image even though its MIME type ends in +xml", () => {
    const data = Buffer.from("<svg></svg>").toString("base64");
    const out = translateInline("image/svg+xml", data);
    expect(out.messages[0].content[1]).toEqual({
      type: "image_url",
      image_url: { url: `data:image/svg+xml;base64,${data}` },
    });
  });

  it("honors a declared text charset", () => {
    const out = translateInline('text/plain; charset="iso-8859-1"', Buffer.from("café", "latin1").toString("base64"));
    expect(out.messages[0].content[1]).toEqual({ type: "text", text: "café" });
  });

  it("rejects unsupported binary attachments instead of mislabeling them or dropping them", () => {
    expect(() => translateInline("application/octet-stream", "AAEC")).toThrow(/unsupported.*inline/i);
  });

  it.each([
    ["invalid base64", "not base64!"],
    ["invalid UTF-8", "/w=="],
    ["missing data", undefined],
  ])("rejects %s rather than corrupting text", (_label, data) => {
    expect(() => translateInline("text/plain", data)).toThrow(/invalid.*inline/i);
  });

  it("rejects an unsupported charset rather than corrupting text", () => {
    expect(() => translateInline("text/plain; charset=not-a-charset", encodedDocument)).toThrow(/invalid.*inline/i);
  });
});
