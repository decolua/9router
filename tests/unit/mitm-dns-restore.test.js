import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import { createRequire } from "module";

// Regression for #6132: restoreToolDNS swallowed per-tool addDNSEntry failures
// and resolved normally, so autoStartMitm logged "DNS restored from saved state"
// even when a restore had failed (e.g. EPERM).
//
// manager.js is CJS and pulls addDNSEntry from ./dns/dnsConfig at require time.
// Patch that module's exports BEFORE loading manager.js, and use fresh module
// instances per state via require-cache busting (same pattern as mitm-root-ca).

const require = createRequire(import.meta.url);
const dnsConfigPath = require.resolve("../../src/mitm/dns/dnsConfig.js");
const managerPath = require.resolve("../../src/mitm/manager.js");
const realDnsConfig = require(dnsConfigPath);
const realAddDNSEntry = realDnsConfig.addDNSEntry;

let attempted = [];
let failTools = new Set();
let dnsToolState = {};

async function fakeAddDNSEntry(tool) {
  attempted.push(tool);
  if (failTools.has(tool)) {
    const e = new Error("EPERM (injected)");
    e.code = "EPERM";
    throw e;
  }
}

function loadManager(state, failing) {
  attempted = [];
  failTools = new Set(failing);
  dnsToolState = state;
  realDnsConfig.addDNSEntry = fakeAddDNSEntry;
  delete require.cache[managerPath];
  try {
    const manager = require(managerPath);
    manager.initDbHooks(
      async () => ({ dnsToolEnabled: dnsToolState }),
      async () => {},
    );
    manager.setCachedPassword("test-password");
    return manager;
  } finally {
    realDnsConfig.addDNSEntry = realAddDNSEntry;
  }
}

describe("restoreToolDNS aggregate result (#6132)", () => {
  afterAll(() => {
    delete require.cache[managerPath];
  });

  it("reports all-success when every enabled tool restores", async () => {
    const manager = loadManager({ cursor: true, kiro: true, copilot: false }, []);
    const result = await manager.restoreToolDNS();
    expect(result).toMatchObject({ attempted: 2, restored: 2, failed: [] });
    expect(attempted).toEqual(expect.arrayContaining(["cursor", "kiro"]));
    expect(attempted).not.toContain("copilot");
  });

  it("reports failure for a failed entry and still attempts later entries", async () => {
    const manager = loadManager({ antigravity: true, cursor: true }, ["antigravity"]);
    const result = await manager.restoreToolDNS();
    expect(result.attempted).toBe(2);
    expect(result.restored).toBe(1);
    expect(result.failed).toEqual(["antigravity"]);
    // Per-tool isolation: the failure must not abort the loop.
    expect(attempted).toContain("cursor");
  });

  it("reports all-failed when every entry fails", async () => {
    const manager = loadManager({ cursor: true }, ["cursor"]);
    const result = await manager.restoreToolDNS();
    expect(result).toMatchObject({ attempted: 1, restored: 0, failed: ["cursor"] });
  });

  it("skips disabled and unknown tools", async () => {
    const manager = loadManager({ cursor: false, unknownTool: true }, ["cursor", "unknownTool"]);
    const result = await manager.restoreToolDNS();
    expect(result).toMatchObject({ attempted: 0, restored: 0, failed: [] });
    expect(attempted).toEqual([]);
  });
});

// autoStartMitm is not exported; its log line is the user-visible symptom.
// Cover it behaviourally: mock manager + db/tunnel deps, drive initializeApp's
// deferred startup with fake timers, and assert no blanket success line.
describe("autoStartMitm DNS restore logging (#6132)", () => {
  let logs;
  let restoreResult;

  beforeAll(() => {
    vi.resetModules();
  });

  afterAll(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function runAutoStart(result) {
    restoreResult = result;
    logs = [];
    vi.resetModules();
    vi.useFakeTimers();
    const restoreToolDNS = vi.fn(async () => restoreResult);
    vi.doMock("@/mitm/manager", () => ({
      getMitmStatus: async () => ({ running: false }),
      startMitm: async () => ({ running: true }),
      loadEncryptedPassword: async () => "pw",
      initDbHooks: () => {},
      restoreToolDNS,
      removeAllDNSEntriesSync: () => {},
    }));
    vi.doMock("@/lib/localDb", () => ({
      cleanupProviderConnections: async () => {},
      getSettings: async () => ({ mitmEnabled: true }),
      updateSettings: async () => {},
      getApiKeys: async () => [{ key: "sk_test", isActive: true }],
    }));
    vi.doMock("@/lib/tunnel", () => ({
      enableTunnel: async () => {},
      enableTailscale: async () => {},
      isTunnelManuallyDisabled: () => false,
      isTunnelReconnecting: () => false,
      isTailscaleReconnecting: () => false,
      getTunnelService: () => ({ cancelToken: {}, spawnInProgress: false }),
      getTailscaleService: () => ({ cancelToken: {}, spawnInProgress: false }),
      setTunnelUnexpectedExitCallback: () => {},
      killCloudflared: () => {},
      isCloudflaredRunning: () => false,
      ensureCloudflared: async () => {},
      isTailscaleRunning: () => false,
      isTailscaleRunningStrict: async () => false,
      isDaemonAlive: () => false,
      startFunnel: async () => {},
      checkInternet: async () => true,
      RESTART_COOLDOWN_MS: 0,
      NETWORK_SETTLE_MS: 0,
      WATCHDOG_INTERVAL_MS: 60000,
      NETWORK_CHECK_INTERVAL_MS: 60000,
      VIRTUAL_IFACE_REGEX: /$^/,
    }));
    vi.doMock("@/lib/mitmAliasCache", () => ({ syncToJson: async () => {} }));
    vi.doMock("@/lib/mcp/stdioSseBridge", () => ({ killAllBridges: () => {} }));

    const logSpy = vi.spyOn(console, "log").mockImplementation((...a) => logs.push(a.join(" ")));
    const { initializeApp } = await import("@/shared/services/initializeApp.js");
    await initializeApp();
    await vi.advanceTimersByTimeAsync(3000);
    // Flush pending microtasks from the deferred startup chain.
    await vi.advanceTimersByTimeAsync(0);
    logSpy.mockRestore();
    return restoreToolDNS;
  }

  it("logs blanket success only when all entries restored", async () => {
    await runAutoStart({ attempted: 2, restored: 2, failed: [] });
    expect(logs.some((l) => l.includes("DNS restored from saved state"))).toBe(true);
    expect(logs.some((l) => /partial|failed/i.test(l) && l.includes("DNS"))).toBe(false);
  });

  it("logs partial failure instead of blanket success on mixed results", async () => {
    await runAutoStart({ attempted: 2, restored: 1, failed: ["antigravity"] });
    expect(logs.some((l) => l.includes("DNS restored from saved state"))).toBe(false);
    expect(logs.some((l) => l.includes("DNS") && l.includes("antigravity"))).toBe(true);
  });

  it("logs failure instead of blanket success when every entry fails", async () => {
    await runAutoStart({ attempted: 1, restored: 0, failed: ["cursor"] });
    expect(logs.some((l) => l.includes("DNS restored from saved state"))).toBe(false);
    expect(logs.some((l) => l.includes("DNS") && l.includes("cursor"))).toBe(true);
  });
});
