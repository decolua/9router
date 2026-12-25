// Meta AI (WhatsApp) sidecar manager — spawns and health-checks the
// wa-metaai Go binary (whatsmeow bridge with native bot-JID support).
// The sidecar is NOT part of the git repo: set WAMETAI_BIN or drop the
// binary at <dataDir>/bin/wametaai (build recipe in the provider docs).
import { spawn } from "child_process";
import fs from "fs";
import net from "net";
import path from "path";
import os from "os";
import { getDataDir } from "@/lib/dataDir.js";

const PORT = Number(process.env.WAMETAI_PORT || 8790);
const BASE = `http://127.0.0.1:${PORT}`;
const BIN_NAMES = ["wametaai", "wametaai-linux-amd64"];
const SKIP_DIRS = new Set(["node_modules", ".next", ".next-dev", ".git", "public", "images"]);

const g = globalThis;

function dataDirSafe() {
  try { return getDataDir(); } catch { return null; }
}

function collectNamed(dir, name, depth, maxDepth, push) {
  if (depth > maxDepth) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name === name) push(p);
    else if (e.isDirectory()) collectNamed(p, name, depth + 1, maxDepth, push);
  }
}

function binCandidates() {
  const list = [];
  const seen = new Set();
  const push = (p) => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    list.push(p);
  };

  // Explicit override first.
  if (process.env.WAMETAI_BIN) push(process.env.WAMETAI_BIN);

  // The runtime installer writes here (src/lib/cliTools/installCli.js).
  const dataDir = dataDirSafe();
  if (dataDir) {
    push(path.join(dataDir, "bin", "wametaai"));
    push(path.join(dataDir, "wametaai"));
    push(path.join(dataDir, "vendor", "wametaai", "wametaai"));
  }
  try { push(path.join(os.homedir(), ".9router", "bin", "wametaai")); } catch {}

  // Image / bare-metal / dev locations, including the old baked-in Docker path.
  const cwd = process.cwd();
  for (const base of [cwd, "/app", "/data/workspace/9router"]) {
    push(path.join(base, "vendor", "wametaai", "wametaai"));
    push(path.join(base, "bin", "wametaai"));
    push(path.join(base, "data", "bin", "wametaai"));
    push(path.join(base, "tools", "wametaai", "wametaai"));
  }
  push("/data/workspace/tools/wametaai/wametaai"); // sandbox/dev location
  for (const dir of ["/usr/local/bin", "/usr/bin", "/opt/wametaai", "/opt/bin", "/data/bin"]) {
    push(path.join(dir, "wametaai"));
  }

  // PATH covers `go install` and custom prefixes.
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const name of BIN_NAMES) push(path.join(dir, name));
  }

  // Last resort: a bounded scan of the data dir and cwd finds binaries placed
  // in a nested install directory without a WAMETAI_BIN override.
  for (const name of BIN_NAMES) {
    if (dataDir) collectNamed(dataDir, name, 0, 4, push);
    collectNamed(cwd, name, 0, 3, push);
  }
  return list;
}

function usableBinary(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size < 1024) return false;
    try {
      fs.accessSync(p, fs.constants.X_OK);
    } catch {
      // A downloaded binary that lost its executable bit can be repaired here.
      try { fs.chmodSync(p, 0o755); } catch { return false; }
    }
    return true;
  } catch {
    return false;
  }
}

export function findBinary() {
  // Cache briefly: the pairing modal polls status every few seconds and the
  // recursive fallback should not re-walk directories on every poll.
  const now = Date.now();
  if (g.__wametaBin && now - g.__wametaBin.at < 5000) return g.__wametaBin.path;
  let found = null;
  for (const p of binCandidates()) {
    if (usableBinary(p)) { found = p; break; }
  }
  g.__wametaBin = { path: found, at: now };
  return found;
}

export function clearBinaryCache() {
  g.__wametaBin = null;
}

function portOpen() {
  return new Promise((resolve) => {
    const s = net.connect(PORT, "127.0.0.1");
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("error", () => resolve(false));
    s.setTimeout(1500, () => { s.destroy(); resolve(false); });
  });
}

export async function ensureSidecar({ log } = {}) {
  if (await portOpen()) return { running: true, spawned: false, base: BASE };
  // Dead or never started: drop any cached spawn and (re)spawn. Concurrent
  // callers share one spawn via the in-flight promise.
  g.__wametaEnsure = null;
  if (!g.__wametaSpawning) {
    g.__wametaSpawning = spawnSidecar({ log });
  }
  const result = await g.__wametaSpawning;
  g.__wametaSpawning = null;
  return result;
}

async function spawnSidecar({ log } = {}) {
  const bin = findBinary();
  if (!bin) {
    const expected = dataDirSafe();
    return {
      running: false,
      spawned: false,
      base: BASE,
      error: `wametaai binary not found (set WAMETAI_BIN${expected ? ` or place it at ${path.join(expected, "bin", "wametaai")}` : ""})`,
    };
  }
  const cwd = process.env.WAMETAI_HOME || path.dirname(bin);
  try {
    const child = spawn(bin, [], {
      env: { ...process.env, WA_PORT: String(PORT) },
      cwd,
      // Sidecar logs must survive: the Go process logs pairing, ask/reply
      // matching and supervisor decisions — without this they vanish.
      stdio: ["ignore", fs.openSync(path.join(cwd, "wametaai.log"), "a"), fs.openSync(path.join(cwd, "wametaai.log"), "a")],
      detached: true,
    });
    child.unref();
    log?.info?.("WAMETA", `sidecar spawned pid=${child.pid} bin=${bin}`);
  } catch (err) {
    return { running: false, spawned: false, base: BASE, error: `spawn failed (${bin}): ${err.message}` };
  }
  // Wait for the HTTP listener (session connect continues in background).
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 400));
    if (await portOpen()) return { running: true, spawned: true, base: BASE };
  }
  return { running: false, spawned: true, base: BASE, error: "sidecar did not open its port in time" };
}

// The sidecar's SQLite session store lives next to the binary (its cwd).
export function sidecarDbPath() {
  const bin = findBinary();
  const cwd = process.env.WAMETAI_HOME || (bin ? path.dirname(bin) : null);
  return cwd ? path.join(cwd, "wametaai.db") : null;
}

// Full unlink for connection deletion: server-side logout (deregisters the
// device from the phone), wait for the exit, then wipe the session DB so the
// respawned instance cannot auto-authenticate with the old session.
export async function resetSidecarSession() {
  const logout = await sidecarProxy("/admin/logout", { method: "POST" });
  // The sidecar exits after responding; wait for the port to close.
  for (let i = 0; i < 15; i++) {
    await new Promise((r) => setTimeout(r, 400));
    if (!(await portOpen())) break;
  }
  const dbPath = sidecarDbPath();
  const removed = [];
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.rmSync(dbPath + suffix, { force: true });
      removed.push(path.basename(dbPath) + suffix);
    } catch {}
  }
  return { logout, removed };
}

export async function sidecarStatus() {
  const up = await portOpen();
  if (!up) {
    // The pairing modal polls this endpoint: a bare {running:false} gives it no
    // way to explain itself. Attempt the spawn and surface the reason.
    const ensure = await ensureSidecar();
    if (!ensure.running) return { running: false, base: BASE, error: ensure.error || "sidecar failed to start" };
  }
  try {
    // cache:"no-store" is load-bearing: Next's Data Cache otherwise serves the
    // first /admin/status answer forever (a deleted connection "resurrects").
    const res = await fetch(`${BASE}/admin/status`, { cache: "no-store", signal: AbortSignal.timeout(4000) });
    const data = await res.json();
    return { running: true, base: BASE, ...data };
  } catch {
    return { running: true, base: BASE, error: "status probe failed" };
  }
}

export async function sidecarProxy(pathname, { method = "GET", body } = {}) {
  const ensure = await ensureSidecar();
  if (!ensure.running) return { ok: false, status: 502, data: { error: ensure.error || "sidecar not running" } };
  try {
    const res = await fetch(`${BASE}${pathname}`, {
      method,
      cache: "no-store",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 502, data: { error: `sidecar unreachable: ${err.message}` } };
  }
}
