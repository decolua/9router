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

const g = globalThis;

function binCandidates() {
  const list = [];
  if (process.env.WAMETAI_BIN) list.push(process.env.WAMETAI_BIN);
  try {
    list.push(path.join(getDataDir(), "bin", "wametaai"));
    list.push(path.join(os.homedir(), ".9router", "bin", "wametaai"));
  } catch {}
  // Docker builds the vendored Go source into the image at this path.
  try { list.push(path.join(process.cwd(), "vendor", "wametaai", "wametaai")); } catch {}
  list.push("/data/workspace/tools/wametaai/wametaai"); // sandbox/dev location
  return list;
}

export function findBinary() {
  for (const p of binCandidates()) {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return null;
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
    return { running: false, spawned: false, base: BASE, error: "wametaai binary not found (set WAMETAI_BIN)" };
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
    return { running: false, spawned: false, base: BASE, error: `spawn failed: ${err.message}` };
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
