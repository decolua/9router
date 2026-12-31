import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleImageGeneration } from "@/sse/handlers/imageGeneration.js";
import { getProviderCredentials, markAccountUnavailable } from "@/sse/services/auth.js";
import { checkAndRefreshToken } from "@/sse/services/tokenRefresh.js";
import { saveRequestUsage } from "@/lib/usageDb.js";

vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({}) }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn(async () => {}) }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: vi.fn(), markAccountUnavailable: vi.fn(), clearAccountError: vi.fn(),
  extractApiKey: () => "client-key", isValidApiKey: vi.fn(),
}));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: async model => ({ provider: "codex", model: model.split("/")[1] }),
  getComboModels: async () => null,
}));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: async () => null, enforceKeyAccess: async () => null,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: vi.fn(), updateProviderCredentials: vi.fn(),
}));

let timer;
let client;
const credentials = { accessToken: "fixture", connectionId: "one" };
const success = () => Response.json({ created: 1, data: [{ b64_json: "AQID" }] });
beforeEach(() => {
  timer = new AbortController();
  client = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(timer.signal);
  getProviderCredentials.mockResolvedValue(credentials);
  checkAndRefreshToken.mockImplementation(async (_, account) => account);
  markAccountUnavailable.mockResolvedValue({ shouldFallback: false });
  vi.stubGlobal("fetch", vi.fn());
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function generate(model = "gpt-image-2.5", stream = false) {
  return handleImageGeneration(new Request("http://localhost/v1/images/generations", {
    method: "POST", signal: client.signal,
    headers: { Accept: stream ? "text/event-stream" : "application/json" },
    body: JSON.stringify({ model: "cx/" + model, prompt: "a tree" }),
  }));
}

it.each([true, false])("distinguishes timeout from caller cancellation (timeout=%s)", async expired => {
  fetch.mockImplementation(async () => {
    if (expired) timer.abort(new DOMException("deadline", "TimeoutError"));
    else client.abort();
    throw new Error("private diagnostic");
  });
  const result = await generate();
  expect(result.status).toBe(expired ? 504 : 499);
  expect((await result.json()).error.code).toBe(expired ? "upstream_timeout" : "request_cancelled");
  expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
  expect(markAccountUnavailable).not.toHaveBeenCalled();
  expect(saveRequestUsage).not.toHaveBeenCalled();
});

it("shares one budget across accounts and stops on expiry", async () => {
  getProviderCredentials.mockResolvedValueOnce(credentials).mockResolvedValueOnce({ ...credentials, connectionId: "two" });
  markAccountUnavailable.mockResolvedValueOnce({ shouldFallback: true });
  fetch.mockResolvedValueOnce(new Response(null, { status: 503 })).mockImplementationOnce(async () => {
    timer.abort(new DOMException("deadline", "TimeoutError"));
    throw new Error("expired");
  });
  expect((await generate()).status).toBe(504);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[1][1].signal).toBe(fetch.mock.calls[0][1].signal);
  expect(markAccountUnavailable).toHaveBeenCalledOnce();
});

it("stops work if the budget expires during credential refresh", async () => {
  checkAndRefreshToken.mockImplementationOnce(async () => {
    timer.abort(new DOMException("deadline", "TimeoutError"));
    return credentials;
  });
  expect((await generate()).status).toBe(504);
  expect(fetch).not.toHaveBeenCalled();
  expect(markAccountUnavailable).not.toHaveBeenCalled();
});

it("does not begin a cancelled request", async () => {
  client.abort();
  expect((await generate()).status).toBe(499);
  expect(getProviderCredentials).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it("preserves successful image delivery and usage", async () => {
  fetch.mockResolvedValueOnce(success());
  const result = await generate();
  expect(result.status).toBe(200);
  expect((await result.json()).data[0].b64_json).toBe("AQID");
  expect(saveRequestUsage).toHaveBeenCalledOnce();
});

it("sends a stable error event when a Responses stream expires after headers", async () => {
  let stream;
  fetch.mockResolvedValueOnce(new Response(new ReadableStream({ start(c) { stream = c; } }),
    { headers: { "content-type": "text/event-stream" } }));
  const result = await generate("gpt-6-sol-image", true);
  timer.abort(new DOMException("deadline", "TimeoutError"));
  stream.error(new Error("provider diagnostic"));
  const text = await result.text();
  expect(text).toContain("upstream_timeout");
  expect(text).not.toContain("provider diagnostic");
  expect(saveRequestUsage).not.toHaveBeenCalled();
});
