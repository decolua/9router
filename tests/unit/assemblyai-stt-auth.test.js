// AssemblyAI STT transport contract.
//
// Black-box tests against open-sse/handlers/sttCore.js. Wire observables only:
//   - dispatch on sttConfig.format "assemblyai" (upload → submit → poll);
//   - AssemblyAI authenticates with the RAW key in the Authorization header
//     (sttConfig.authHeader "authorization") — never "Bearer <key>", which the
//     upstream rejects with 401;
//   - every leg of the flow (upload, submit, poll) carries the same raw key.
//
// NOT pinned: exact upload hosts beyond the registry baseUrl, polling cadence.
import { describe, it, expect, vi, afterEach } from "vitest";

import { handleSttCore } from "open-sse/handlers/sttCore.js";

// Mirrors open-sse/providers/registry/assemblyai.js sttConfig
const STTCFG = {
  baseUrl: "https://api.assemblyai.com/v2/transcript",
  authType: "apikey",
  authHeader: "authorization",
  format: "assemblyai",
};
const CRED = { apiKey: "aai-raw-key-123" };

function mkFile() {
  return new File([new Uint8Array([1, 2, 3, 4])], "a.mp3", { type: "audio/mpeg" });
}

function mkFormData() {
  const fd = new FormData();
  fd.set("file", mkFile());
  return fd;
}

// Stub the three-leg flow: upload → {upload_url}, submit → {id}, poll → completed.
function stubFetch(calls) {
  vi.stubGlobal("fetch", async (url, opts = {}) => {
    const u = String(url && url.url ? url.url : url);
    calls.push({ url: u, headers: opts.headers || {} });
    if (u.endsWith("/v2/upload")) {
      return new Response(JSON.stringify({ upload_url: "https://example.aws/upload/1" }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    if (u === STTCFG.baseUrl) {
      return new Response(JSON.stringify({ id: "tr-1" }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ status: "completed", text: "hello from assemblyai" }), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AssemblyAI STT auth (raw authorization header)", () => {
  it("sends the raw API key with no Bearer prefix on upload, submit and poll", async () => {
    const calls = [];
    stubFetch(calls);

    const res = await handleSttCore({
      provider: "assemblyai",
      model: "universal-2",
      formData: mkFormData(),
      credentials: CRED,
      sttConfig: STTCFG,
    });

    expect(res.success).toBe(true);
    const body = await res.response.json();
    expect(body.text).toBe("hello from assemblyai");

    expect(calls.length).toBe(3);
    for (const call of calls) {
      expect(call.headers["Authorization"], `Authorization on ${call.url}`).toBe("aai-raw-key-123");
      expect(String(call.headers["Authorization"]).startsWith("Bearer "), `no Bearer on ${call.url}`).toBe(false);
    }
    expect(calls[0].url).toBe("https://api.assemblyai.com/v2/upload");
    expect(calls[1].url).toBe("https://api.assemblyai.com/v2/transcript");
    expect(calls[2].url).toBe("https://api.assemblyai.com/v2/transcript/tr-1");
  });

  it("keeps Bearer for providers whose authHeader says bearer", async () => {
    const calls = [];
    vi.stubGlobal("fetch", async (url, opts = {}) => {
      calls.push({ url: String(url && url.url ? url.url : url), headers: opts.headers || {} });
      return new Response(JSON.stringify({ text: "ok" }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    });

    await handleSttCore({
      provider: "custom-openai-stt",
      model: "whisper-1",
      formData: mkFormData(),
      credentials: { apiKey: "sk-test" },
      sttConfig: { baseUrl: "https://gw.example/v1/audio/transcriptions", authType: "apikey", format: "openai" },
    });

    expect(calls.length).toBe(1);
    expect(calls[0].headers["Authorization"]).toBe("Bearer sk-test");
  });
});
