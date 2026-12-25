import { afterEach, expect, it, vi } from "vitest";
import dns from "node:dns";
import net from "node:net";
import https from "node:https";

const bypass = "https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse";
const ordinary = "https://example.test/chat";
const proxy = { enabled: true, url: "http://127.0.0.1:8888" };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.doUnmock("undici");
});

it.each([
  ["after bypass error", bypass, null],
  ["after ordinary proxy error", ordinary, proxy],
  ["after TLS error", ordinary, null],
])("preserves the ordinary header timeout fallback %s", async (scenario, baseUrl, proxyOptions) => {
  vi.stubEnv("NO_PROXY", "*");
  vi.stubEnv("FETCH_CONNECT_TIMEOUT_MS", "50");
  vi.stubEnv("STREAM_HEADERS_TIMEOUT_MS", "");
  vi.stubEnv("STRICT_SSL", "false");
  vi.resetModules();
  const fetch = vi.fn().mockImplementation((_, { signal }) => {
    signal.throwIfAborted();
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  vi.doMock("undici", async () => ({ ...await vi.importActual("undici"), fetch }));
  const { BaseExecutor } = await import("open-sse/executors/base.js");
  const executor = new BaseExecutor("test", { baseUrl, retry: { 502: { attempts: 0 } } });
  const directFetch = vi.fn().mockResolvedValue(new Response("fallback"));
  if (scenario === "after bypass error") {
    vi.spyOn(dns.Resolver.prototype, "resolve4").mockImplementation((_, cb) => cb(null, ["127.0.0.1"]));
    vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function () {
      setTimeout(() => this.emit("error", new Error("bypass failed")), 100);
      return this;
    });
    vi.spyOn(https, "request").mockImplementation(() => { throw new Error("Unexpected HTTPS request"); });
  }
  if (scenario === "after TLS error") {
    directFetch.mockImplementationOnce((_, { signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(Object.assign(new Error("certificate"), { code: "CERT_HAS_EXPIRED" })), { once: true });
    }));
  }
  const pending = executor.execute({ body: {}, credentials: {}, proxyOptions, directFetch });
  if (scenario === "after TLS error") {
    await expect(pending).rejects.toThrow("Upstream did not send response headers");
    expect(fetch).toHaveBeenCalledOnce();
  } else {
    const { response } = await pending;
    expect(await response.text()).toBe("fallback");
  }
  expect(directFetch).toHaveBeenCalledOnce();
}, 12000);
