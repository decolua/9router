import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Regression tests for #5988: isDaemonTunMode() probed for the daemon with
// execSync(`pgrep -af "tailscaled.*${TAILSCALE_SOCKET}"`). execSync with a
// string goes through /bin/sh -c, and the wrapper shell's own command line
// contains the pattern, so pgrep always matched the wrapper itself and the
// probe never came back empty on dash systems (/bin/sh = dash on
// Debian/Ubuntu) — a dead daemon looked alive and TUN-mode.
//
// These tests run the real module against real processes: a stand-in
// "tailscaled" script started with the same flags 9Router passes. Linux
// only: the probe is pgrep-based and the bug is a /bin/sh wrapper effect.
const isLinux = os.platform() === "linux";

describe.skipIf(!isLinux)("tailscale daemon detection (#5988)", () => {
  let dataDir;
  let fakeBinDir;
  let daemon;
  let tailscale;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-ts-detect-"));
    fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-ts-fakebin-"));
    process.env.DATA_DIR = dataDir;
    vi.resetModules();
    daemon = null;
  });

  afterEach(() => {
    if (daemon) {
      try { process.kill(-daemon.pid, "SIGKILL"); } catch { /* already gone */ }
      daemon = null;
    }
    delete process.env.DATA_DIR;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
  });

  async function loadModule() {
    tailscale = await import("../../src/lib/tunnel/tailscale/tailscale.js");
    return tailscale;
  }

  // Stand-in daemon: a script named tailscaled whose command line carries
  // the same --socket/--tun flags the real daemon is started with.
  function startFakeDaemon(extraArgs) {
    const script = path.join(fakeBinDir, "tailscaled");
    fs.writeFileSync(script, "#!/bin/sh\nsleep 60\n", { mode: 0o755 });
    daemon = spawn(script, [`--socket=${tailscale.TAILSCALE_SOCKET}`, ...extraArgs], {
      detached: true,
      stdio: "ignore",
    });
    daemon.unref();
  }

  async function waitAlive(expected, timeoutMs = 3000) {
    const start = Date.now();
    for (;;) {
      if (tailscale.isDaemonAlive() === expected) return;
      if (Date.now() - start > timeoutMs) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  it("reports no daemon when nothing runs on the custom socket", async () => {
    await loadModule();
    expect(tailscale.isDaemonAlive()).toBe(false);
  });

  it("detects a running userspace-networking daemon", async () => {
    await loadModule();
    startFakeDaemon(["--tun=userspace-networking"]);
    await waitAlive(true);
    expect(tailscale.isDaemonAlive()).toBe(true);
  });

  it("detects a running TUN daemon", async () => {
    await loadModule();
    startFakeDaemon([]);
    await waitAlive(true);
    expect(tailscale.isDaemonAlive()).toBe(true);
  });
});
