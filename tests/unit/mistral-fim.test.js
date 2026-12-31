import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { settings, lookup, credentials, validate, fetchUpstream, save, clear, mark } = vi.hoisted(() => ({
  settings: vi.fn(), lookup: vi.fn(), credentials: vi.fn(), validate: vi.fn(), fetchUpstream: vi.fn(),
  save: vi.fn(), clear: vi.fn(), mark: vi.fn(),
}));
vi.mock("@/lib/localDb", () => ({ getSettings: settings }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: save }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({
  getApiKeyByKey: lookup, getApiKeyPeriodUsage: async () => ({ tokens: 10 }),
}));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [] }));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: async (id) => {
    const [provider, model] = id.split("/");
    return { provider, model };
  },
}));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: credentials, isValidApiKey: validate, markAccountUnavailable: mark, clearAccountError: clear,
}));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: fetchUpstream }));

import { POST, OPTIONS } from "@/app/api/v1/fim/completions/route.js";
import { FETCH_CONNECT_TIMEOUT_MS } from "open-sse/config/runtimeConfig.js";

const path = "/v1/fim/completions";
const model = "codestral-latest";
const account = { connectionId: "first", apiKey: "provider-key", providerSpecificData: { connectionProxyPoolId: "test-pool" } };
const input = { prompt: "const total = a ", suffix: " b;", max_tokens: 4, stop: [";"] };
const usage = { prompt_tokens: 6, completion_tokens: 1, total_tokens: 7 };
const json = { choices: [{ message: { content: "+" } }], usage };
function send(body, signal) {
  return POST(new Request("http://localhost" + path, {
    method: "POST", headers: { "x-api-key": "router-key", cookie: "private=local" }, signal,
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  settings.mockResolvedValue({ requireApiKey: true });
  validate.mockResolvedValue(true);
  credentials.mockResolvedValue(account);
  fetchUpstream.mockImplementation(async () => Response.json(json, { headers: { "x-request-id": "req-1" } }));
  save.mockResolvedValue(undefined);
  mark.mockResolvedValue({ shouldFallback: true });
});
afterEach(() => vi.useRealTimers());

describe("POST /v1/fim/completions", () => {
  it("uses the configured account and only forwards native completion fields", async () => {
    const res = await send({ ...input, model: "mistral/" + model, baseUrl: "https://example.invalid", metadata: { local: true } });
    expect(await res.json()).toEqual(json);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-request-id")).toBe("req-1");
    const [url, options, proxy] = fetchUpstream.mock.lastCall;
    expect(url).toBe("https://api.mistral.ai/v1/fim/completions");
    expect(options.headers).toEqual({ Authorization: "Bearer provider-key", "Content-Type": "application/json", Accept: "application/json" });
    expect(options.redirect).toBe("error");
    expect(proxy.proxyPoolId).toBe("test-pool");
    expect(JSON.parse(options.body)).toEqual({ ...input, model });
    expect(clear).toHaveBeenCalledWith("first", account, model);
    expect(save).toHaveBeenCalledWith({
      provider: "mistral", model, apiKey: "router-key", endpoint: path, connectionId: "first", tokens: usage, status: "success",
    });
  });

  it("streams immediately and tracks fragmented usage exactly once without changing UTF-8 bytes", async () => {
    let writer;
    const body = new ReadableStream({ start(controller) { writer = controller; } });
    fetchUpstream.mockResolvedValueOnce(new Response(body, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } }));
    const res = await send({ prompt: "def ", stream: true });
    const reader = res.body.getReader();
    const first = Buffer.from('data: {"choices":[{"delta":{"content":"آ"}}]}\r\n\r\n');
    const last = Buffer.from(`data: ${JSON.stringify({ usage })}\n\ndata: [DONE]\n\n`);
    const split = first.indexOf("آ") + 1;
    writer.enqueue(first.subarray(0, split));
    const chunks = [(await reader.read()).value];
    expect(save).not.toHaveBeenCalled();
    writer.enqueue(first.subarray(split));
    writer.enqueue(last.subarray(0, 12));
    writer.enqueue(last.subarray(12));
    writer.close();
    for (let part = await reader.read(); !part.done; part = await reader.read()) chunks.push(part.value);
    expect(Buffer.concat(chunks)).toEqual(Buffer.concat([first, last]));
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.lastCall[0].tokens).toEqual(usage);
  });

  it.each(["{", null, {}, { prompt: 3 }, { ...input, suffix: [] }, { ...input, stream: "true" },
    { ...input, model: "other/codestral-latest" }, { ...input, model: null }])("rejects malformed input %j", async (body) => {
    expect((await send(body)).status).toBe(400);
    expect(credentials).not.toHaveBeenCalled();
  });

  it("enforces authentication, model restrictions, expiry and quotas before account lookup", async () => {
    validate.mockResolvedValueOnce(false);
    expect((await send(input)).status).toBe(401);
    lookup.mockResolvedValueOnce({ access: { restricted: true, allow: [] } });
    expect((await send(input)).status).toBe(403);
    lookup.mockResolvedValueOnce({ expiresAt: new Date(0).toISOString() });
    expect((await send(input)).status).toBe(401);
    lookup.mockResolvedValueOnce({ key: "router-key", limit: { type: "tokens", value: 10, reset: "never" } });
    expect((await send(input)).status).toBe(429);
    expect(credentials).not.toHaveBeenCalled();
    lookup.mockResolvedValueOnce({ access: { restricted: true, allow: ["mistral/" + model] } });
    expect((await send({ prompt: "def", model })).status).toBe(200);
  });

  it("retries a throttled account and records only the successful completion", async () => {
    credentials.mockResolvedValueOnce(account).mockResolvedValueOnce({ connectionId: "second", apiKey: "another-key" });
    fetchUpstream.mockResolvedValueOnce(new Response("private diagnostics", { status: 429 }));
    expect((await send(input)).status).toBe(200);
    expect(credentials.mock.lastCall[1]).toEqual(new Set(["first"]));
    expect(mark).toHaveBeenCalledWith("first", 429, "Mistral FIM request failed", "mistral", model);
    expect(fetchUpstream.mock.lastCall[1].headers.Authorization).toBe("Bearer another-key");
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.lastCall[0].connectionId).toBe("second");
  });

  it("does not rotate on bad input or expose upstream diagnostics", async () => {
    fetchUpstream.mockResolvedValueOnce(new Response("private diagnostics", { status: 422 }));
    const response = await send(input);
    expect(response.status).toBe(422);
    expect(await response.text()).not.toContain("private");
    expect(mark).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("returns a sanitized error for missing credentials or an invalid success response", async () => {
    credentials.mockResolvedValueOnce(null);
    expect((await send(input)).status).toBe(503);
    fetchUpstream.mockResolvedValueOnce(new Response("private page")).mockResolvedValueOnce(Response.json({}));
    expect((await send(input)).status).toBe(502);
    expect((await send(input)).status).toBe(502);
    expect(save).not.toHaveBeenCalled();
  });

  it("cancels a stalled request before the first response headers", async () => {
    vi.useFakeTimers();
    fetchUpstream.mockImplementationOnce((_, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const response = send(input);
    await vi.advanceTimersByTimeAsync(FETCH_CONNECT_TIMEOUT_MS + 1);
    expect((await response).status).toBe(504);
    expect(save).not.toHaveBeenCalled();
  });

  it("forwards client cancellation and accepts preflight", async () => {
    const controller = new AbortController();
    await send(input, controller.signal);
    controller.abort();
    expect(fetchUpstream.mock.lastCall[1].signal.aborted).toBe(true);
    expect(OPTIONS().headers.get("access-control-allow-methods")).toBe("POST, OPTIONS");
  });
});
