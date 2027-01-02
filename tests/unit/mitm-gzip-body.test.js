import { describe, expect, it } from "vitest";
import { createRequire } from "module";
import zlib from "zlib";

const require = createRequire(import.meta.url);
const { decodeRequestBody, extractModel } = require("../../src/mitm/config.js");

const URL = "/v1internal:streamGenerateContent?alt=sse";
const json = Buffer.from(JSON.stringify({ model: "gemini-helium-high", request: { contents: [] } }));

describe("MITM compressed request bodies", () => {
  it.each([
    ["gzip", zlib.gzipSync],
    ["br", zlib.brotliCompressSync],
    ["deflate", zlib.deflateSync],
  ])("reads the model from a %s body", (encoding, compress) => {
    const body = decodeRequestBody({ "content-encoding": encoding }, compress(json));
    expect(extractModel(URL, body)).toBe("gemini-helium-high");
  });

  it("returns plain, unknown or corrupt bodies untouched", () => {
    expect(decodeRequestBody({}, json)).toBe(json);
    expect(decodeRequestBody({ "content-encoding": "constructor" }, json)).toBe(json);
    expect(decodeRequestBody({ "content-encoding": "gzip" }, json)).toBe(json);
  });
});
