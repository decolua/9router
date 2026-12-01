import { afterEach, describe, expect, it, vi } from "vitest";

const MODULE = new URL("../../open-sse/utils/doubaoDebug.js", import.meta.url).href;

afterEach(() => {
  delete process.env.DOUBAO_DEBUG;
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("doubaoDebug", () => {
  it("stays silent unless DOUBAO_DEBUG is enabled", async () => {
    vi.resetModules();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { doubaoDebug } = await import(MODULE);

    doubaoDebug("silent", { model: "dbw/auto" });

    expect(logSpy).not.toHaveBeenCalled();
  });

  it("prints identifiers but redacts cookies, tokens, and secret-shaped text", async () => {
    process.env.DOUBAO_DEBUG = "1";
    vi.resetModules();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { doubaoDebug } = await import(MODULE);

    doubaoDebug("probe", {
      session: "abc12345",
      cookie: "sessionid=top-secret",
      token: "bearer-token",
      nested: { authorization: "Bearer abc" },
      note: "upstream failed sessionid=top-secret",
    });

    const line = logSpy.mock.calls[0][0];
    expect(line).toContain("[doubao]");
    expect(line).toContain('session="abc12345"');
    expect(line).toContain('cookie="[REDACTED]"');
    expect(line).toContain('token="[REDACTED]"');
    expect(line).toContain('"authorization":"[REDACTED]"');
    expect(line).toContain('note="upstream failed sessionid=[REDACTED]"');
    expect(line).not.toContain("top-secret");
    expect(line).not.toContain("bearer-token");
    expect(line).not.toContain("Bearer abc");
  });

  it("keeps booleans and numbers under sensitive-looking keys as diagnostics", async () => {
    process.env.DOUBAO_DEBUG = "1";
    vi.resetModules();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { doubaoDebug } = await import(MODULE);

    doubaoDebug("probe", { hasToken: true, cookieCount: 3 });

    const line = logSpy.mock.calls[0][0];
    expect(line).toContain("hasToken=true");
    expect(line).toContain("cookieCount=3");
    expect(line).not.toContain("[REDACTED]");
  });
});
