import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ connection: null }));
vi.mock("@/models", () => ({
  getProviderConnectionById: async (id) => id === db.connection.id ? db.connection : null,
}));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: vi.fn() }));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));

const { GET, POST } = await import("../../src/app/api/providers/[id]/models/route.js");
const { resolveConnectionProxyConfig } = await import("@/lib/network/connectionProxy");
const { proxyAwareFetch } = await import("open-sse/utils/proxyFetch.js");

function list(handler = GET) {
  const id = db.connection.id;
  const request = new Request("http://localhost/api/providers/stt/models?baseUrl=https://ignored.example");
  return handler(request, { params: Promise.resolve({ id }) });
}

beforeEach(() => {
  db.connection = {
    id: "stt", provider: "selfhosted-stt", apiKey: "test-key",
    providerSpecificData: { baseUrl: "https://speech.example:8443/prefix/v1/audio/transcriptions/" },
  };
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("self-hosted STT model listing", () => {
  it("uses only the saved endpoint, preserving the path prefix and model order", async () => {
    const ids = ["sensevoice", "fun-asr-nano", "paraformer"];
    fetch.mockResolvedValue(Response.json({ data: [...ids, ids[0]].map((id) => ({ id })) }));
    const res = await list();
    expect(res.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith("https://speech.example:8443/prefix/v1/models", expect.objectContaining({
      method: "GET", redirect: "error", cache: "no-store", signal: expect.any(AbortSignal),
      headers: expect.objectContaining({ Authorization: "Bearer test-key" }),
    }));
    expect((await res.json()).models).toMatchObject(ids.map((id) => ({ id, kind: "stt" })));
  });

  it("does not relabel other services in a mixed model list", async () => {
    fetch.mockResolvedValue(Response.json({ data: [
      { id: "speaker", kind: "tts" }, { id: "sensevoice", object: "model" },
      { id: "draw", kind: "image" }, { id: "vector", kind: "embedding" },
      { id: "fun-asr-nano", kind: "stt" }, { id: "chatbot", kind: "chat" },
      { id: "writer", type: "llm" }, { id: "reader", type: "tts" },
      { id: "tts-1" }, { id: "paraformer", type: "asr" },
    ] }));
    const res = await list();
    expect(res.status).toBe(200);
    expect((await res.json()).models).toMatchObject([
      { id: "sensevoice", kind: "stt" }, { id: "fun-asr-nano", kind: "stt" }, { id: "paraformer", kind: "stt" },
    ]);
  });

  it("uses the registry default without sending a credential to implicit localhost", async () => {
    db.connection.providerSpecificData = {};
    fetch.mockResolvedValue(Response.json({ data: [] }));
    expect((await list()).status).toBe(200);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("http://localhost:8080/v1/models");
    expect(new Headers(init.headers).has("authorization")).toBe(false);
  });

  it("honors the connection proxy and never falls back to direct fetch on a strict proxy error", async () => {
    const proxy = { connectionProxyEnabled: true, strictProxy: true };
    resolveConnectionProxyConfig.mockResolvedValue(proxy);
    proxyAwareFetch.mockRejectedValue(new Error("private proxy detail"));
    const res = await list();
    expect(res.ok).toBe(false);
    expect(await res.text()).not.toContain("private proxy detail");
    expect(proxyAwareFetch).toHaveBeenCalledWith(
      "https://speech.example:8443/prefix/v1/models", expect.objectContaining({ redirect: "error" }), proxy
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    "not a URL", "file:///v1/audio/transcriptions", "https://host/custom",
    "https://user:pass@host/v1/audio/transcriptions",
    "https://host/v1/audio/transcriptions?key=secret", "https://host/v1/audio/transcriptions#x",
  ])("does not guess a catalog for %s", async (endpoint) => {
    db.connection.providerSpecificData.baseUrl = endpoint;
    expect((await list()).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns the upstream status without exposing its body when listing is unsupported", async () => {
    fetch.mockResolvedValue(new Response("private upstream detail", { status: 404 }));
    const res = await list();
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("private upstream detail");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not enable provider-wide sync or query a disabled connection", async () => {
    expect((await list(POST)).status).toBe(400);
    db.connection.isActive = false;
    expect((await list()).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });
});

