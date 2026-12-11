import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "events";
import fs from "fs";

// Regression tests for issue #5994: startHeadroomProxy() closed the
// proxy.log fd after a successful startup but left its child "exit"
// listener registered, so stopping the proxy later closed the same fd a
// second time (EBADF, or silently closing a reused fd).

// dataDir must be computed inside the hoisted block: the vi.mock factories
// below read it when the module under test is imported, which happens
// before any top-level test-file code runs.
const mocks = vi.hoisted(() => ({
  holder: { child: null },
  dataDir: `${process.env.TMPDIR || "/tmp"}/headroom5994-test-${process.pid}`,
}));

vi.mock("child_process", () => ({
  spawn: vi.fn(() => mocks.holder.child),
}));

vi.mock("../../src/lib/headroom/detect.js", () => ({
  findHeadroomBinary: () => "/fake/headroom",
  findPython310: () => null,
  HEADROOM_COMPRESSION_EXTRAS: ["code", "ml"],
  EXTRA_MARKERS: { code: [], ml: [] },
  getInstalledHeadroomExtras: () => ({ installed: false, extras: {} }),
}));

vi.mock("@/lib/dataDir.js", () => ({ DATA_DIR: mocks.dataDir }));

import { startHeadroomProxy } from "../../src/lib/headroom/process.js";

function makeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.unref = vi.fn();
  mocks.holder.child = child;
  return child;
}

let closeCalls;
let openCalls;

beforeEach(() => {
  // Start every test with a clean managed-proxy state (no stale pid file).
  fs.rmSync(mocks.dataDir, { recursive: true, force: true });
  closeCalls = [];
  openCalls = [];
  const realClose = fs.closeSync.bind(fs);
  const realOpen = fs.openSync.bind(fs);
  vi.spyOn(fs, "closeSync").mockImplementation((fd) => {
    closeCalls.push(fd); // count the attempt even if the real close throws (EBADF)
    return realClose(fd);
  });
  vi.spyOn(fs, "openSync").mockImplementation((...args) => {
    const fd = realOpen(...args);
    openCalls.push(fd);
    return fd;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  fs.rmSync(mocks.dataDir, { recursive: true, force: true });
});

describe("startHeadroomProxy proxy.log fd lifecycle (#5994)", () => {
  it("closes the log fd exactly once when a successfully started proxy later exits", async () => {
    vi.useFakeTimers();
    const child = makeChild(process.pid); // pid of a live process → startup check passes

    const started = startHeadroomProxy();
    await vi.advanceTimersByTimeAsync(8000); // startup timer fires → success path
    await expect(started).resolves.toMatchObject({ pid: process.pid, alreadyRunning: false });

    expect(openCalls).toHaveLength(1);
    const [outFd] = openCalls;
    // Parent's copy is closed once after successful startup.
    expect(closeCalls.filter((fd) => fd === outFd)).toHaveLength(1);

    // Later the proxy is stopped → the child exits. The stale "exit"
    // listener must not close the fd again (EBADF / reused-fd close).
    expect(() => child.emit("exit", 0)).not.toThrow();
    expect(closeCalls.filter((fd) => fd === outFd)).toHaveLength(1);
  });

  it("closes the log fd exactly once when the proxy exits early during startup", async () => {
    vi.useFakeTimers();
    const child = makeChild(process.pid);

    const started = startHeadroomProxy();
    const rejection = expect(started).rejects.toMatchObject({ code: "EARLY_EXIT" });
    child.emit("exit", 1);
    await rejection;

    expect(openCalls).toHaveLength(1);
    expect(closeCalls.filter((fd) => fd === openCalls[0])).toHaveLength(1);
  });

  it("closes the log fd exactly once when spawn fails (no pid)", async () => {
    makeChild(null);

    await expect(startHeadroomProxy()).rejects.toMatchObject({ code: "SPAWN_FAILED" });

    expect(openCalls).toHaveLength(1);
    expect(closeCalls.filter((fd) => fd === openCalls[0])).toHaveLength(1);
  });
});
