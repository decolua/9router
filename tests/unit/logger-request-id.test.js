// Per-request correlation ID (#6305): every console line emitted while a request
// runs must carry the same [id] prefix, so interleaved output of concurrent
// requests can be separated by grep. A client-supplied x-request-id survives and
// unknown/non-ASCII values are replaced by a generated short UUID.
import { afterEach, describe, expect, it, vi } from "vitest";

const spies = {};
async function capture() {
  vi.resetModules();
  for (const m of ["log", "warn", "error", "debug"]) {
    spies[m] = vi.spyOn(console, m).mockImplementation(() => {});
  }
  return await import("@/sse/utils/logger.js");
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("logger request-id context", () => {
  it("prefixes every emitted line with the active request id", async () => {
    const logger = await capture();
    logger.info("CHAT", "before context");
    await logger.withRequestId("a1b2c3d4", async () => {
      logger.info("CHAT", "inside sync part");
      await new Promise((r) => setTimeout(r, 0));
      logger.warn("FALLBACK", "after await");
      logger.line("🟢", "▶", "POST model → provider/model");
      logger.errorLine("🟢", "✗", "ERROR 403 · provider/model");
      logger.request("POST", "/v1/messages");
      logger.response(200, 1234);
      logger.stream("delta", { ok: true });
    });
    logger.info("CHAT", "after context");

    const prefixed = ["log", "warn", "error", "debug"]
      .flatMap((m) => spies[m].mock.calls.map((c) => c[0]))
      .filter((line) => line.includes("[a1b2c3d4]"));
    // info/line/request/response/stream log, warn warns, errorLine errors: 7 prefixed lines
    expect(prefixed).toHaveLength(7);

    const outside = spies.log.mock.calls[0][0];
    expect(outside).not.toContain("[a1b2c3d4]");
  });

  it("returns the async result of the wrapped function", async () => {
    const logger = await capture();
    const out = await logger.withRequestId("abcd1234", async () => {
      await new Promise((r) => setTimeout(r, 0));
      return "done";
    });
    expect(out).toBe("done");
  });

  it("exposes null outside a context and the id inside", async () => {
    const logger = await capture();
    expect(logger.getRequestId()).toBeNull();
    await logger.withRequestId("abcd1234", async () => {
      await new Promise((r) => setTimeout(r, 0));
      expect(logger.getRequestId()).toBe("abcd1234");
    });
    expect(logger.getRequestId()).toBeNull();
  });
});
