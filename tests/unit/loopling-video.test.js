import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { getVideoConfig, handleVideoProxyCore } from "../../open-sse/handlers/videoCore.js";
import { PROVIDER_MODELS } from "../../open-sse/providers/index.js";
import { getProvidersByKind } from "@/shared/constants/providers.js";

const mocks = vi.hoisted(() => ({
  getConnection: vi.fn(),
  updateConnection: vi.fn(),
}));

vi.mock("@/models", () => ({ getProviderNodeById: vi.fn() }));
vi.mock("next/server", () => ({ NextResponse: { json: Response.json } }));
vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: mocks.getConnection,
  updateProviderConnection: mocks.updateConnection,
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
}));

const { POST: validate } = await import("../../src/app/api/providers/validate/route.js");
const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/testUtils.js");

const VIDEOS_URL = "https://loopling.ai/v1/videos";
const KEY_URL = "https://loopling.ai/v1/key";
const apiKey = crypto.randomUUID();

// The API's own shapes, 2026-12-24.
const ID = "vgen_3f6c1a52-9b0e-4d7c-8a41-5e2f7c9d0b16";
const job = {
  id: ID,
  object: "video",
  model: "happywan",
  status: "in_progress",
  progress: 0,
  created_at: 1798156800,
  prompt: "a paper boat",
  seconds: "2",
  resolution: "480p",
  aspect_ratio: "16:9",
  polling_url: `${VIDEOS_URL}/${ID}`,
  ignored_parameters: ["metadata.client"],
};
const finished = {
  ...job,
  status: "completed",
  progress: 100,
  completed_at: 1798156860,
  unsigned_urls: [`${VIDEOS_URL}/${ID}/content?index=0&expires=1798761660&signature=x`],
  expires_at: 1798761660,
  usage: { cost: 0.08, is_byok: false },
};

const request = { model: "happywan", prompt: "a paper boat", duration: 2, resolution: "480p" };
const create = (body = request, options = {}) => handleVideoProxyCore({
  provider: "loopling",
  action: "generations",
  rawBody: JSON.stringify(body),
  contentType: "application/json",
  credentials: { apiKey },
  ...options,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn());
});
afterEach(() => vi.unstubAllGlobals());

describe("loopling video provider", () => {
  it("registers as an API-key provider with video models only", () => {
    expect(getProvidersByKind("video").find(({ id }) => id === "loopling")).toMatchObject({
      authType: "apikey",
      serviceKinds: ["video"],
    });
    expect(new Set(PROVIDER_MODELS.loopling.map(({ kind }) => kind))).toEqual(new Set(["video"]));
  });

  it("creates a job at the collection root and passes the answer through", async () => {
    fetch.mockResolvedValueOnce(Response.json(job, { status: 202 }));
    const { response } = await create();

    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(VIDEOS_URL);
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe(`Bearer ${apiKey}`);
    expect(JSON.parse(init.body)).toEqual({ ...request, metadata: { client: "9router" } });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual(job);
  });

  it("sends a new Idempotency-Key with each call, or the client's own", async () => {
    fetch.mockImplementation(async () => Response.json(job, { status: 202 }));
    await create();
    await create();
    await create(request, { idempotencyKey: "from-the-client" });

    const [first, second, third] = fetch.mock.calls.map(([, init]) => init.headers["Idempotency-Key"]);
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).not.toBe(first);
    expect(third).toBe("from-the-client");
  });

  it("keeps one Idempotency-Key when the transport sends a creation again", async () => {
    vi.unstubAllGlobals(); // the patched fetch: it may replay a request whose socket died
    const keys = [];
    const server = http.createServer((req) => {
      req.resume();
      req.on("end", () => {
        keys.push(req.headers["idempotency-key"]);
        req.socket.destroy();
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const config = getVideoConfig("loopling");
    config.baseUrl = `http://127.0.0.1:${server.address().port}/v1/videos`;
    try {
      expect((await create()).status).toBe(502);
    } finally {
      config.baseUrl = VIDEOS_URL;
      server.close();
    }
    expect(keys[0]).toBeTruthy();
    expect(new Set(keys).size).toBe(1);
  });

  it("keeps the caller's own metadata", async () => {
    fetch.mockResolvedValueOnce(Response.json(job, { status: 202 }));
    await create({ ...request, metadata: { scene: "4" } });
    expect(JSON.parse(fetch.mock.calls[0][1].body).metadata).toEqual({ client: "9router", scene: "4" });
  });

  it.each([
    ["an edit", { action: "edits" }],
    ["an extension", { action: "extensions" }],
    ["a body that is not JSON", { rawBody: "--form" }],
  ])("refuses %s before calling upstream", async (_what, options) => {
    expect((await create(request, options)).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("polls the job and passes the finished clip through", async () => {
    fetch.mockResolvedValueOnce(Response.json(finished));
    const { response } = await handleVideoProxyCore({ provider: "loopling", requestId: ID, credentials: { apiKey } });
    expect(fetch.mock.calls[0][0]).toBe(`${VIDEOS_URL}/${ID}`);
    expect(fetch.mock.calls[0][1].method).toBe("GET");
    expect(await response.json()).toEqual(finished);
  });

  it("returns loopling's status and sentence when a request is refused", async () => {
    const message = "happywan needs duration: a whole number of seconds from 2 to 45";
    const error = { type: "invalid_request_error", code: "invalid_duration", message, param: "duration", request_id: null };
    fetch.mockResolvedValueOnce(Response.json({ error }, { status: 400 }));
    const outcome = await create({ ...request, duration: undefined });
    expect(outcome.status).toBe(400);
    expect(outcome.error).toContain(message);
  });

  it.each([[200, true], [401, false]])("checks a new key without ordering a clip (HTTP %s)", async (status, valid) => {
    fetch.mockResolvedValueOnce(new Response(null, { status }));
    const response = await validate(new Request("http://localhost/api/providers/validate", {
      method: "POST",
      body: JSON.stringify({ provider: "loopling", apiKey }),
    }));
    expect((await response.json()).valid).toBe(valid);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(KEY_URL, expect.objectContaining({
      headers: { Authorization: `Bearer ${apiKey}` },
    }));
    expect(fetch.mock.calls[0][1].method ?? "GET").toBe("GET");
  });

  it("tests a saved connection the same way", async () => {
    mocks.getConnection.mockResolvedValue({ provider: "loopling", authType: "apikey", apiKey });
    fetch.mockResolvedValueOnce(Response.json({}));
    expect((await testSingleConnection("connection-id")).valid).toBe(true);
    expect(fetch.mock.calls[0][0]).toBe(KEY_URL);
    expect(fetch.mock.calls[0][1].method ?? "GET").toBe("GET");
  });
});
