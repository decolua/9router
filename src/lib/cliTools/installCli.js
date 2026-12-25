// Runtime installer for CLIs that the Docker image no longer ships.
// The image used to bake the opencode CLI globally (~203MB) although only the
// CLI lane of the opencode provider needs it; now the dashboard installs it
// on demand. Single-flight: one install at a time, state kept in memory, 
// a container restart simply clears it, the button just runs again.
import fs from "node:fs";
import { spawn, execSync } from "node:child_process";
import path from "node:path";
import { getDataDir } from "@/lib/dataDir.js";

// toolId -> installer spec. kind "npm" runs npm install -g <pkg>; kind
// "binary" downloads a release asset to <dataDir>/bin and marks it executable
// (used for provider sidecars that used to be baked into the Docker image).
export const INSTALLABLE_CLIS = {
  freebuff: {
    pkg: "freebuff",
    label: "FreeBuff CLI",
    sizeHint: "~4MB, needed only for the CLI fallback lane; the primary HTTP path works without it",
  },
  wametaai: {
    kind: "binary",
    label: "Meta AI sidecar",
    url: "https://github.com/serenhope/9router/releases/download/wametaai/latest/wametaai-linux-amd64",
    dest: () => path.join(getDataDir(), "bin", "wametaai"),
    sizeHint: "~20MB, downloaded once from the serenhope/9router release",
  },
};

const state = {
  running: false,
  toolId: null,
  action: null, // "install" | "uninstall"
  startedAt: null,
  finishedAt: null,
  lastError: null,
  logTail: [],
};

function pushLog(line) {
  state.logTail.push(line);
  if (state.logTail.length > 30) state.logTail.shift();
}

export function getInstallStatus(toolId) {
  if (toolId && state.toolId && toolId !== state.toolId) return null;
  return { ...state, logTail: [...state.logTail] };
}

export function startInstall(toolId) {
  const meta = INSTALLABLE_CLIS[toolId];
  if (!meta) return { ok: false, error: "Unknown installable CLI" };
  if (state.running) return { ok: false, error: "Install already running" };

  state.running = true;
  state.toolId = toolId;
  state.action = "install";
  state.startedAt = Date.now();
  state.finishedAt = null;
  state.lastError = null;
  state.logTail = [];

  if (meta.kind === "binary") {
    installBinary(meta).catch((err) => {
      state.lastError = err.message;
      state.running = false;
      state.finishedAt = Date.now();
      pushLog(`install failed: ${err.message}`);
    });
    return { ok: true };
  }

  const child = spawn("npm", ["install", "-g", "--no-audit", "--no-fund", meta.pkg], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  pushLog(`$ npm install -g ${meta.pkg}`);

  const onChunk = (buf) => {
    for (const line of buf.toString().split("\n")) {
      if (line.trim()) pushLog(line.slice(0, 300));
    }
  };
  child.stdout.on("data", onChunk);
  child.stderr.on("data", onChunk);

  child.on("error", (err) => {
    state.lastError = err.message;
    state.running = false;
    state.finishedAt = Date.now();
  });
  child.on("exit", (code) => {
    state.running = false;
    state.finishedAt = Date.now();
    if (code !== 0) state.lastError = `npm exited with code ${code}`;
    pushLog(code === 0 ? "install complete" : `install failed (exit ${code})`);
  });

  return { ok: true };
}

// kind "binary": stream a release asset to <dataDir>/bin and chmod +x.
async function installBinary(meta) {
  const dest = meta.dest();
  pushLog(`$ download ${meta.url}`);
  const res = await fetch(meta.url, { redirect: "follow" });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp`;
  const out = fs.createWriteStream(tmp, { mode: 0o755 });
  for await (const chunk of res.body) out.write(chunk);
  await new Promise((resolve, reject) => { out.end(resolve); out.on("error", reject); });
  fs.renameSync(tmp, dest);
  fs.chmodSync(dest, 0o755);
  pushLog(`installed to ${dest}`);
  state.running = false;
  state.finishedAt = Date.now();
}

// Remove a previously installed CLI/sidecar. npm-managed tools run
// `npm uninstall -g`; binary sidecars are unlinked from <dataDir>/bin (a
// currently running sidecar keeps its inode and dies with the container, 
// future spawns fail after removal, which is the intended effect).
// Boot-time install: the provider cards no longer carry a Download button, so
// everything in INSTALLABLE_CLIS is fetched here when it is missing. Each tool
// is checked with the same resolver the dashboard uses, then installed one at a
// time (startInstall is single-flight) and awaited before the next check.
export async function ensureInstallableClis({ log = (...a) => console.log("[CLIs]", ...a) } = {}) {
  const installed = [];
  const failed = [];

  const checks = {
    async opencode() {
      const { findOpencodeBinary } = await import("open-sse/utils/opencodeCliRunner.js");
      return Boolean(findOpencodeBinary(true));
    },
    async wametaai() {
      const { findBinary } = await import("@/lib/wameta/sidecar.js");
      return Boolean(findBinary());
    },
    async freebuff() {
      try {
        execSync("freebuff --version", { stdio: "ignore", timeout: 2500 });
        return true;
      } catch {
        return false;
      }
    },
  };

  for (const toolId of Object.keys(INSTALLABLE_CLIS)) {
    let present = false;
    try {
      present = checks[toolId] ? await checks[toolId]() : false;
    } catch {
      present = false;
    }
    if (present) continue;

    log(`${toolId} missing, installing`);
    const started = startInstall(toolId);
    if (!started.ok) {
      log(`${toolId} install not started: ${started.error}`);
      failed.push(toolId);
      continue;
    }
    const ok = await waitForInstall(toolId);
    if (ok) installed.push(toolId);
    else failed.push(toolId);
  }

  if (installed.length) log(`installed: ${installed.join(", ")}`);
  if (failed.length) log(`failed: ${failed.join(", ")}`);
  return { installed, failed };
}

async function waitForInstall(toolId) {
  const deadline = Date.now() + 20 * 60 * 1000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const st = getInstallStatus(toolId);
    if (!st) return false;
    if (!st.running) return !st.lastError;
  }
  return false;
}

export function startUninstall(toolId) {
  const meta = INSTALLABLE_CLIS[toolId];
  if (!meta) return { ok: false, error: "Unknown installable CLI" };
  if (state.running) return { ok: false, error: "Another install is running" };

  state.running = true;
  state.toolId = toolId;
  state.action = "uninstall";
  state.startedAt = Date.now();
  state.finishedAt = null;
  state.lastError = null;
  state.logTail = [];

  const finish = (error = null) => {
    state.running = false;
    state.finishedAt = Date.now();
    if (error) state.lastError = error;
  };

  if (meta.kind === "binary") {
    try {
      fs.rmSync(meta.dest(), { force: true });
      if (toolId === "wametaai") {
        try { import("@/lib/wameta/sidecar.js").then((m) => m.clearBinaryCache?.()); } catch {}
      }
      pushLog(`removed ${meta.dest()}`);
      finish();
    } catch (err) {
      pushLog(`remove failed: ${err.message}`);
      finish(err.message);
    }
    return { ok: true };
  }

  const child = spawn("npm", ["uninstall", "-g", "--no-audit", "--no-fund", meta.pkg], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  pushLog(`$ npm uninstall -g ${meta.pkg}`);
  const onChunk = (buf) => {
    for (const line of buf.toString().split("\n")) {
      if (line.trim()) pushLog(line.slice(0, 300));
    }
  };
  child.stdout.on("data", onChunk);
  child.stderr.on("data", onChunk);
  child.on("error", (err) => finish(err.message));
  child.on("exit", (code) => {
    if (code !== 0) finish(`npm exited with code ${code}`);
    else { pushLog("uninstall complete"); finish(); }
  });
  return { ok: true };
}
