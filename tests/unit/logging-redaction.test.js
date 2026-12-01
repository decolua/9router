import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SENSITIVE_URL = "https://www.doubao.com/chat/completion?aid=582478&device_id=7000000000000001&tea_uuid=7000000000000001&fp=verify_abcdefgh_abcd_abcd_abcd_abcdefghijkl&web_id=7600000000000000001&web_tab_id=test-tab";

function expectRedactedUrl(url) {
  const parsed = new URL(url);
  for (const name of ["device_id", "tea_uuid", "fp", "web_id"]) {
    expect(parsed.searchParams.get(name)).toBe("[REDACTED]");
  }
  expect(parsed.searchParams.get("aid")).toBe("582478");
  expect(parsed.searchParams.get("web_tab_id")).toBe("test-tab");
}

function withoutProxyEnv() {
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "STRICT_SSL", "NINEROUTER_TLS_ECDH_CURVE"]) {
    vi.stubEnv(name, "");
  }
  vi.stubEnv("FETCH_FRESH_RETRY", "on");
}

beforeEach(() => {
  vi.resetModules();
  withoutProxyEnv();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.doUnmock("fs");
  vi.doUnmock("undici");
  vi.doUnmock("../../open-sse/utils/proxyFetch.js");
});

describe("request log persistence redaction", () => {
  it("redacts sensitive query values and Cookie/Set-Cookie headers without mutating inputs", async () => {
    vi.stubEnv("ENABLE_REQUEST_LOGS", "true");
    const writeFileSync = vi.fn();
    const appendFileSync = vi.fn();
    vi.doMock("fs", () => ({
      existsSync: vi.fn(() => true),
      mkdirSync: vi.fn(),
      writeFileSync,
      appendFileSync,
    }));

    const { createRequestLogger, logError } = await import("../../open-sse/utils/requestLogger.js");
    const logger = await createRequestLogger("openai", "openai", "test-model");
    const headers = { Cookie: "sessionid=test-session", "Set-Cookie": "sessionid=test-session", Accept: "text/event-stream", "x-request-id": "test-request" };
    const originalHeaders = { ...headers };
    logger.logTargetRequest(SENSITIVE_URL, headers, { model: "test-model" });
    logger.logProviderResponse(200, "OK", headers, {});

    const target = JSON.parse(writeFileSync.mock.calls.find(([filePath]) => filePath.endsWith("4_req_target.json"))[1]);
    expectRedactedUrl(target.url);
    expect(target.headers.Cookie).toBe("[REDACTED]");
    expect(target.headers["Set-Cookie"]).toBe("[REDACTED]");
    expect(target.headers.Accept).toBe("text/event-stream");
    expect(target.headers["x-request-id"]).toBe("test-request");

    const provider = JSON.parse(writeFileSync.mock.calls.find(([filePath]) => filePath.endsWith("5_res_provider.json"))[1]);
    expect(provider.headers.Cookie).toBe("[REDACTED]");
    expect(provider.headers["Set-Cookie"]).toBe("[REDACTED]");
    expect(provider.headers.Accept).toBe("text/event-stream");

    logError("dbw", { error: new Error("test failure"), url: SENSITIVE_URL, model: "test-model" });
    const legacyEntry = JSON.parse(appendFileSync.mock.calls.at(-1)[1]);
    expect(legacyEntry.url).toMatch(/^https:\/\/www\.doubao\.com\//);
    expectRedactedUrl(legacyEntry.url);
    expect(headers).toEqual(originalHeaders);
    expect(SENSITIVE_URL).toContain("device_id=7000000000000001");
  });
});

describe("base executor fallback log redaction", () => {
  it("redacts every fallback URL while fetching the original URLs", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ status: 429, headers: { get: () => "text/plain" } })
      .mockResolvedValueOnce({ status: 200, headers: { get: () => "application/json" } });
    vi.doMock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: fetchMock }));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { BaseExecutor } = await import("../../open-sse/executors/base.js");
    const urls = [SENSITIVE_URL, SENSITIVE_URL.replace("test-tab", "fallback-tab")];
    const executor = new BaseExecutor("dbw", { baseUrls: urls, retry: { 429: { attempts: 0, delayMs: 0 } } });

    const result = await executor.execute({
      model: "test-model",
      body: { messages: [] },
      stream: true,
      credentials: {},
      log: { debug: (...args) => logSpy(...args) },
    });

    expect(result.url).toBe(urls[1]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(urls);
    const output = logSpy.mock.calls.map((args) => args.join(" ")).join("\n");
    for (const value of ["7000000000000001", "verify_abcdefgh_abcd_abcd_abcd_abcdefghijkl", "7600000000000000001"]) {
      expect(output).not.toContain(value);
    }
    expect(output.match(/device_id=/g)).toHaveLength(3);
    expect(output.match(/device_id=(?:\[REDACTED\]|%5BREDACTED%5D)/g)).toHaveLength(3);
  });
});

describe("proxy transport log redaction", () => {
  it.each([
    ["TLS fallback warning", "SELF_SIGNED_CERT_IN_CHAIN", "warn"],
    ["stale-socket retry", "ECONNRESET", "log"],
  ])("redacts sensitive query values in the %s while preserving the fetched URL", async (_label, code, method) => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("fetch failed"), { cause: { code } }))
      .mockResolvedValueOnce({ status: 200, ok: true });
    vi.doMock("undici", async () => {
      const actual = await vi.importActual("undici");
      return { ...actual, fetch: fetchMock };
    });
    const logSpy = vi.spyOn(console, method).mockImplementation(() => {});

    const { proxyAwareFetch, resetDirectDispatchersForTests } = await import("../../open-sse/utils/proxyFetch.js");
    resetDirectDispatchersForTests();
    const headers = { Cookie: "sessionid=test-session" };
    const response = await proxyAwareFetch(SENSITIVE_URL, { method: "POST", headers, body: "{}" });

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [url, options] of fetchMock.mock.calls) {
      expect(url).toBe(SENSITIVE_URL);
      expect(options.headers).toEqual(headers);
    }
    expect(logSpy).toHaveBeenCalled();
    const output = logSpy.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(output).toContain("www.doubao.com");
    for (const value of ["7000000000000001", "verify_abcdefgh_abcd_abcd_abcd_abcdefghijkl", "7600000000000000001"]) {
      expect(output).not.toContain(value);
    }
    for (const name of ["device_id", "tea_uuid", "fp", "web_id"]) {
      expect(output).toMatch(new RegExp(`${name}=(?:\\[REDACTED\\]|%5BREDACTED%5D)`));
    }
  });
});
