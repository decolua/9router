// logger must only emit ANSI colors when the stream it writes to is a terminal.
// A piped stream reports isTTY as undefined, not false.
import { afterEach, describe, expect, it, vi } from "vitest";

const original = { stdout: process.stdout.isTTY, stderr: process.stderr.isTTY };

async function capture({ stdout, stderr, noColor = "" }) {
  process.stdout.isTTY = stdout;
  process.stderr.isTTY = stderr;
  vi.stubEnv("NO_COLOR", noColor);
  vi.resetModules();
  const spies = ["log", "warn", "error"].map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
  const logger = await import("@/sse/utils/logger.js");
  logger.request("POST", "/v1/audio/speech");
  logger.warn("TOKEN", "refresh failed");
  logger.error("AUTH", "all accounts locked");
  const [request, warn, error] = spies.map((s) => s.mock.calls[0][0]);
  return { request, warn, error };
}

afterEach(() => {
  process.stdout.isTTY = original.stdout;
  process.stderr.isTTY = original.stderr;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("logger ANSI colors", () => {
  it("colors each line on a terminal", async () => {
    const out = await capture({ stdout: true, stderr: true });
    expect(out.request).toMatch(/^\x1b\[36m.*\x1b\[0m$/);
    expect(out.warn).toMatch(/^\x1b\[33m.*\x1b\[0m$/);
    expect(out.error).toMatch(/^\x1b\[31m.*\x1b\[0m$/);
  });

  it("emits plain text when output is piped", async () => {
    const out = await capture({ stdout: undefined, stderr: undefined });
    for (const text of Object.values(out)) expect(text).not.toContain("\x1b");
  });

  it("checks the stream each line is written to", async () => {
    const out = await capture({ stdout: true, stderr: undefined });
    expect(out.request).toContain("\x1b[36m");
    expect(out.warn).not.toContain("\x1b");
    expect(out.error).not.toContain("\x1b");
  });

  it("respects NO_COLOR on a terminal", async () => {
    const out = await capture({ stdout: true, stderr: true, noColor: "1" });
    for (const text of Object.values(out)) expect(text).not.toContain("\x1b");
  });
});
