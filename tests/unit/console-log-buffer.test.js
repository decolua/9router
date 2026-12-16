// consoleLogBuffer keeps the console method level next to each line so the
// dashboard's console-log page can color warn (yellow) and error (red) lines
// instead of rendering everything with the default green.
import { describe, expect, it, vi } from "vitest";

describe("consoleLogBuffer keeps the level of each line", () => {
  it("stores { line, level } for warn and error", async () => {
    vi.resetModules();
    delete global._consoleLogBufferState;
    const buffer = await import("@/lib/consoleLogBuffer.js");
    buffer.initConsoleLogCapture();

    console.warn("⚠️  [TOKEN] refresh failed");
    console.error("❌ [AUTH] all accounts locked");

    const logs = buffer.getConsoleLogs();
    const warn = logs.find((e) => e.line.includes("refresh failed"));
    const err = logs.find((e) => e.line.includes("all accounts locked"));
    expect(warn).toMatchObject({ level: "warn" });
    expect(err).toMatchObject({ level: "error" });
  });

  it("emits the level on the batched lines event", async () => {
    vi.resetModules();
    delete global._consoleLogBufferState;
    const buffer = await import("@/lib/consoleLogBuffer.js");
    buffer.initConsoleLogCapture();

    const received = [];
    const emitter = buffer.getConsoleEmitter();
    const onLines = (lines) => received.push(...lines);
    emitter.on("lines", onLines);

    console.warn("warned");
    await new Promise((r) => setTimeout(r, 150));
    emitter.off("lines", onLines);

    expect(received.find((e) => e.line === "warned")).toMatchObject({ level: "warn" });
  });
});
