import { afterEach, expect, it, vi } from "vitest";
import http from "node:http";
import { once } from "node:events";

const retry = { 502: { attempts: 1, delayMs: 0 } };
const credentials = { projectId: "test-project" };

async function load(limit = "100") {
  vi.stubEnv("NO_PROXY", "*");
  vi.stubEnv("FETCH_CONNECT_TIMEOUT_MS", "2000");
  vi.stubEnv("STREAM_HEADERS_TIMEOUT_MS", limit);
  vi.resetModules();
  return import("open-sse/executors/base.js");
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it.each([true, false])("retries only the silent stream and closes its socket (stream=%s)", async (stream) => {
  const { BaseExecutor } = await load("300");
  await import("undici");
  let attempts = 0;
  let firstClosed = false;
  let started;
  const server = http.createServer((req, res) => {
    req.resume();
    if (++attempts === 1) {
      started = performance.now();
      req.socket.once("close", () => { firstClosed = true; });
      if (!stream) setTimeout(() => res.end("slow"), 650);
    } else res.end("retry");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}/chat`;
    const executor = new BaseExecutor("test", { baseUrl, format: "openai", retry });
    const { response } = await executor.execute({ body: { stream }, stream: true, credentials, signal: AbortSignal.timeout(3500) });
    expect(await response.text()).toBe(stream ? "retry" : "slow");
    expect(attempts).toBe(stream ? 2 : 1);
    if (stream) {
      expect(performance.now() - started).toBeLessThan(1500);
      await vi.waitFor(() => expect(firstClosed).toBe(true));
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
}, 12000);

it("does not send another request if the caller aborts during retry backoff with the limit unset", async () => {
  const { BaseExecutor } = await load("");
  const executor = new BaseExecutor("test", { baseUrl: "https://example.test", retry: { 502: { attempts: 1, delayMs: 50 } } });
  const controller = new AbortController();
  const directFetch = vi.fn().mockRejectedValue(new Error("failed"));
  const reason = new Error("cancelled");
  const log = { debug: () => controller.abort(reason) };
  await expect(executor.execute({ body: { stream: true }, credentials, directFetch, log, signal: controller.signal }))
    .rejects.toBe(reason);
  expect(directFetch).toHaveBeenCalledOnce();
});

it.each([
  ["forced stream", { stream: true }, false, 100],
  ["omitted stream", {}, true, 2000],
  ["invalid limit", { stream: true }, true, 2000, undefined, "0"],
  ["nested stream", { params: { stream: true } }, false, 100, undefined, "100", undefined, "commandcode"],
  ["compact JSON", { stream: true }, true, 2000, undefined, "100", undefined, "openai-responses", "/responses/compact"],
  ["provider override", { stream: true }, true, 500, 500],
  ["unset limit", { stream: true }, true, 2000, undefined, ""],
  ["Antigravity text", {}, true, 100, undefined, "100", "text"],
  ["Antigravity image", { stream: true }, true, 2000, undefined, "100", "image"],
])("uses the outgoing request for %s", async (_, body, stream, deadline, timeoutMs, limit, model, format = "claude", path = "") => {
  const { BaseExecutor } = await load(limit);
  const { AntigravityExecutor } = await import("open-sse/executors/antigravity.js");
  const executor = model ? new AntigravityExecutor() : new BaseExecutor("test", { format });
  executor.config = { ...executor.config, baseUrls: [`https://example.test${path}`], timeoutMs, retry };
  vi.useFakeTimers();
  const directFetch = vi.fn().mockImplementationOnce((_url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  })).mockResolvedValueOnce(new Response("ok"));
  const pending = BaseExecutor.prototype.execute.call(executor, { model, body, stream, credentials, directFetch });
  await vi.advanceTimersByTimeAsync(0);
  expect(directFetch).toHaveBeenCalledOnce();
  const { signal, bypassSignal } = directFetch.mock.calls[0][1];
  expect(bypassSignal).toBe(deadline === 100 ? signal : null);
  await vi.advanceTimersByTimeAsync(deadline - 1);
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(vi.getTimerCount()).toBe(0);
});
