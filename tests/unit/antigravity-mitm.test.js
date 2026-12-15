import { describe, expect, it, vi } from "vitest";
import { createRequire } from "module";
import zlib from "zlib";
import { MITM_TOOLS } from "../../src/shared/constants/cliTools.js";

// config.js is the CJS MITM bundle module (dependency-isolated for the runtime copy).
const require = createRequire(import.meta.url);
const { MODEL_NO_MAP, decodeRequestBody, extractModel } = require("../../src/mitm/config.js");
const { fetchRouter } = require("../../src/mitm/handlers/base.js");

// All assertions below are grounded in a live MITM dump capture of Antigravity's
// streamGenerateContent requests (see AI_JOURNAL): the agent loop sends
// `gemini-3.5-flash-low`, tab-autocomplete sends `tab_jump_flash_lite_preview` /
// `tab_flash_lite_preview`.
describe("Antigravity MITM model handling", () => {
  const ag = MITM_TOOLS.antigravity;

  it("flags the out-of-box agent/Default model mandatory", () => {
    expect(ag.defaultModels.find((m) => m.id === "gemini-3.8-flash-medium")?.mandatory).toBe(true);
  });

  it("leaves models not proven auto-sent optional", () => {
    for (const id of ["gemini-3.1-pro-low", "claude-sonnet-4-6", "gpt-oss-120b-medium"]) {
      expect(ag.defaultModels.find((m) => m.id === id)?.mandatory).toBeFalsy();
    }
  });

  // Tab-autocomplete is latency-critical inline completion — it must passthrough natively,
  // never get re-routed onto a chat-model mapping by the broad `flash` pattern.
  it.each(["tab_jump_flash_lite_preview", "tab_flash_lite_preview"])(
    "excludes tab-autocomplete model '%s' from re-routing",
    (id) => {
      expect((MODEL_NO_MAP.antigravity || []).some((re) => re.test(id))).toBe(true);
    }
  );

  it("does not exclude real agent models from re-routing", () => {
    for (const id of ["gemini-3.8-flash-medium", "gemini-3.8-flash-high", "claude-sonnet-4-6"]) {
      expect((MODEL_NO_MAP.antigravity || []).some((re) => re.test(id))).toBe(false);
    }
  });
});

describe("Antigravity MITM compressed request body handling", () => {
  const streamUrl = "/v1internal:streamGenerateContent?alt=sse";
  const samplePayload = {
    project: "test-project",
    model: "gemini-4-neon-xhigh",
    userAgent: "antigravity",
    request: { contents: [{ role: "user", parts: [{ text: "x".repeat(2048) }] }] },
  };
  const plainBuf = Buffer.from(JSON.stringify(samplePayload));

  it("extracts model from gzip-compressed request bodies (with or without content-encoding header)", () => {
    const gzipBuf = zlib.gzipSync(plainBuf);
    expect(extractModel(streamUrl, gzipBuf, "gzip")).toBe("gemini-4-neon-xhigh");
    expect(extractModel(streamUrl, gzipBuf)).toBe("gemini-4-neon-xhigh");
    expect(JSON.parse(decodeRequestBody(gzipBuf, "gzip").toString())).toEqual(samplePayload);
  });

  it("extracts model from brotli and deflate compressed request bodies", () => {
    const brBuf = zlib.brotliCompressSync(plainBuf);
    const deflateBuf = zlib.deflateSync(plainBuf);
    expect(extractModel(streamUrl, brBuf, "br")).toBe("gemini-4-neon-xhigh");
    expect(extractModel(streamUrl, deflateBuf, "deflate")).toBe("gemini-4-neon-xhigh");
  });

  it("resolves tiered flash thinking level from gzip-compressed request bodies", () => {
    const tieredBuf = zlib.gzipSync(Buffer.from(JSON.stringify({
      model: "gemini-3.8-flash-tiered",
      request: { generationConfig: { thinkingConfig: { thinkingLevel: "high" } } },
    })));
    expect(extractModel(streamUrl, tieredBuf, "gzip")).toBe("gemini-3.8-flash-high");
  });

  it("falls back safely without throwing on corrupt gzip input", () => {
    const corruptBuf = Buffer.from([0x1f, 0x8b, 0x00, 0xff, 0xfe]);
    expect(decodeRequestBody(corruptBuf, "gzip")).toEqual(corruptBuf);
    expect(extractModel(streamUrl, corruptBuf, "gzip")).toBeNull();
  });

  it("strips content-encoding header when fetchRouter sends uncompressed JSON", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 })
    );
    try {
      await fetchRouter(samplePayload, "/v1/chat/completions", {
        host: "daily-cloudcode-pa.googleapis.com",
        "content-encoding": "gzip",
        "content-length": "512",
        "user-agent": "antigravity/1.5.30",
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0];
      expect(init.headers["content-encoding"]).toBeUndefined();
      expect(init.headers["Content-Encoding"]).toBeUndefined();
      expect(init.headers["Content-Type"]).toBe("application/json");
      expect(init.headers["user-agent"]).toBe("antigravity/1.5.30");
      expect(JSON.parse(init.body)).toEqual(samplePayload);
    } finally {
      fetchMock.mockRestore();
    }
  });
});
