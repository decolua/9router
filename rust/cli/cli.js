#!/usr/bin/env node
"use strict";

const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const { constants } = require("node:os");
const path = require("node:path");
const installed = require("./package.json");
// The single declared bin entry is this package's canonical identity for release
// compatibility checks below — not a hardcoded name, so a differently-named build
// of this same launcher (e.g. a parallel release channel) still verifies itself
// consistently, as long as its own manifest/binary/web assets are self-pinned.
const BIN_NAME = Object.keys(installed.bin ?? {})[0];

function target() {
  const { platform, arch } = process;
  if (["x64", "arm64"].includes(arch)) {
    if (platform === "darwin") return `darwin-${arch}`;
    if (platform === "win32") return `win32-${arch}-msvc`;
    if (platform === "linux") {
      const { header, sharedObjects } = process.report.getReport();
      const gnu = Boolean(header.glibcVersionRuntime);
      const musl = sharedObjects.some(file => /(?:^|\/)(?:ld-musl-|libc\.musl-)[^/]+\.so\.1$/.test(file));
      if (gnu !== musl) return `linux-${arch}-${gnu ? "gnu" : "musl"}`;
    }
  }
  throw new Error(`Unsupported or unknown platform/ABI: ${platform}-${arch}`);
}

const installation = fs.realpathSync(__dirname);
const selector = path.join(installation, ".router9-active.json");
let root = installation;
let pkg = installed;
let activeSelection = null;

// Keep the npm entrypoint in place on Windows; publish only a fully verified release.
function readSelection() {
  try { fs.lstatSync(selector); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  if (fs.statSync(requiredFile(selector)).size > 2048) throw new Error("Invalid release selection");
  return fs.readFileSync(selector, "utf8");
}

function selectRelease(expected, next) {
  if (readSelection() !== expected) throw new Error("Active release changed");
  if (next === null) {
    fs.unlinkSync(selector);
    return;
  }
  const pending = path.join(installation, `.router9-select-${require("node:crypto").randomUUID()}`);
  const fd = fs.openSync(pending, "wx", 0o600);
  try { fs.writeFileSync(fd, next); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  if (readSelection() !== expected) throw new Error("Active release changed");
  fs.renameSync(pending, selector);
}

function selectedRelease(raw) {
  const { folder, manifest, launcher, version } = JSON.parse(raw);
  if (typeof folder !== "string" || !/^\.router9-update-[A-Za-z0-9]{6}$/.test(folder) ||
      ![launcher, manifest].every(pin => typeof pin === "string" && /^[a-f0-9]{64}$/.test(pin))) {
    throw new Error("Invalid release selection");
  }
  const directory = path.join(installation, folder);
  checkDirectory(directory, ["package.json", "cli.js", "native"]);
  const file = requiredFile(path.join(directory, "package.json"));
  verifyDigest(file, manifest);
  verifyDigest(requiredFile(path.join(directory, "cli.js")), launcher);
  const release = JSON.parse(fs.readFileSync(file, "utf8"));
  if (release.name !== installed.name || release.version !== version || release.scripts ||
      !BIN_NAME || release.bin?.[BIN_NAME] !== installed.bin?.[BIN_NAME]) throw new Error("Incompatible active release");
  return {directory, release};
}

let native = path.join(root, "native");

const supportedTarget = /^(?:darwin-(?:x64|arm64)|win32-(?:x64|arm64)-msvc|linux-(?:x64|arm64)-(?:gnu|musl))$/;

// Self-updates always assemble a self-contained "<nativeRoot>/<key>/{binary,web/dist}"
// directory (see stageUpdate/registryStage) — prefer it when present. A fresh npm
// install of the split package has no such directory: it ships only cli.js + web/dist,
// and relies on a sibling "<name>-<key>" optionalDependency for the binary.
function resolveNative(pkg, key, nativeRoot) {
  const inline = path.join(nativeRoot, key);
  try {
    if (fs.lstatSync(inline).isDirectory()) {
      return { dir: inline, webDir: path.join(inline, "web", "dist"), inline: true };
    }
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  const packageRoot = path.dirname(nativeRoot);
  const subpkg = `${pkg.name}-${key}`;
  let manifest;
  try { manifest = require.resolve(`${subpkg}/package.json`, { paths: [packageRoot] }); }
  catch { throw new Error(`No trusted native release for ${key} at ${pkg.version}`); }
  const platform = JSON.parse(fs.readFileSync(requiredFile(manifest), "utf8"));
  if (pkg.optionalDependencies?.[subpkg] !== pkg.version || platform.name !== subpkg || platform.version !== pkg.version) {
    throw new Error(`No trusted native release for ${key} at ${pkg.version}`);
  }
  return { dir: path.dirname(manifest), webDir: path.join(packageRoot, "web", "dist"), inline: false };
}

function requiredFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || !stat.size || fs.realpathSync(file) !== file) {
    throw new Error(`Invalid package file: ${path.relative(root, file)}`);
  }
  return file;
}

function verifyDigest(file, expected) {
  const digest = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  if (digest !== expected) throw new Error(`SHA-256 mismatch: ${path.relative(root, file)}`);
}

function binaryName(key) {
  return key.startsWith("win32-") ? "router9.exe" : "router9";
}

function verifiedBinary(key, pkg, dir) {
  // Only the trusted launcher package may pin a bundled binary, never its sidecar.
  const pin = pkg.nativeArtifacts?.[key];
  if (!supportedTarget.test(key) || !pkg.name || !pkg.version || !pin ||
      pin.version !== pkg.version || typeof pin.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(pin.sha256)) {
    throw new Error(`No trusted native release for ${key} at ${pkg.version}`);
  }
  const binary = requiredFile(path.join(dir, binaryName(key)));
  verifyDigest(binary, pin.sha256);
  return binary;
}

function directoryEntries(dir) {
  if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync(dir) !== dir) {
    throw new Error(`Invalid package directory: ${path.relative(root, dir)}`);
  }
  return fs.readdirSync(dir);
}

function checkDirectory(dir, expected) {
  const entries = directoryEntries(dir);
  const allowed = new Set(expected);
  if (entries.length !== allowed.size || entries.some(name => !allowed.has(name))) {
    throw new Error(`Unexpected or missing entries in ${path.relative(root, dir)}`);
  }
}

function requireExecutable(file) {
  if (process.platform === "win32" || !(fs.lstatSync(file).mode & 0o100)) {
    throw new Error(`Cannot confirm Unix execute permission: ${path.relative(root, file)}`);
  }
  fs.accessSync(file, fs.constants.X_OK);
}

function verifyWeb(dist, files) {
  const pending = new Set(Object.keys(files));
  function visit(dir, prefix) {
    const entries = directoryEntries(dir);
    if (!entries.length) throw new Error(`Empty web directory: ${prefix}`);
    for (const name of entries) {
      const file = path.join(dir, name);
      const relative = prefix + name;
      if (fs.lstatSync(file).isDirectory()) {
        visit(file, relative + "/");
      } else {
        if (!pending.delete(relative)) throw new Error(`Unapproved web file: ${relative}`);
        verifyDigest(requiredFile(file), files[relative]);
      }
    }
  }
  visit(dist, "");
  if (pending.size) throw new Error("Missing approved web files");
}

function prepack() {
  const keys = Object.keys(pkg.nativeArtifacts ?? {});
  if (!keys.length) throw new Error("No approved native artifacts");
  const cli = fs.readFileSync(requiredFile(path.join(root, "mod.rs")), "utf8");
  const version = /^pub const CLI_VERSION: &str = "([^"]+)";/m.exec(cli)?.[1];
  const web = JSON.parse(fs.readFileSync(requiredFile(path.resolve(root, "../web/package.json")), "utf8"));
  if (!version || version !== pkg.version || web.version !== pkg.version) {
    throw new Error("Launcher, CLI and web versions must match");
  }
  checkDirectory(native, keys);
  for (const key of keys) verifiedTarget(key, { checkSources: true });
}

// Mirror Rust's early command dispatch and parse_cli scan before normal option parsing.
function isEarlyCommand(args) {
  return ["connect", "show", "xai", "--docker-healthcheck"].includes(args[0]);
}

function isInfoOnly(args) {
  if (isEarlyCommand(args)) return false;
  for (let i = 0; i < args.length; i++) {
    if (["-p", "--port", "-H", "--host"].includes(args[i])) {
      i++;
      continue;
    }
    if (["-h", "--help", "-v", "--version"].includes(args[i])) return true;
  }
  return false;
}

function hasViteEntry(html, files) {
  // Only walk the markup emitted before the entry in this project's Vite shell.
  const prefix = /(?:[^<]+|<!doctype html>|<!--(?:[^-]|-(?!-))*-->|<\/?(?:html|head|body|div|meta|link)(?:[\t\n\f\r ]+[\w-]+(?:="[^"<>]*"|='[^'<>]*')?)*[\t\n\f\r ]*\/?>|<title>[^<]*<\/title>|<script>[^<]*<\/script>)/iy;
  const entry = /<script[\t\n\f\r ]+type=(["'])module\1(?:[\t\n\f\r ]+crossorigin)?[\t\n\f\r ]+src=(["'])\/(assets\/[\w-][\w.-]*\.js)\2[\t\n\f\r ]*><\/script>/iy;
  while (prefix.test(html)) entry.lastIndex = prefix.lastIndex;
  const file = entry.exec(html)?.[3];
  return Boolean(file && file.endsWith(".js") && Object.hasOwn(files, file));
}

function verifiedTarget(key, { checkSources = false, release = pkg, directory = native, full = false } = {}) {
  return verifyDistribution(key, release, directory, checkSources, full);
}

function verifyDistribution(key, pkg, nativeRoot, checkSources, full) {
  const { dir, webDir, inline } = resolveNative(pkg, key, nativeRoot);
  const binary = verifiedBinary(key, pkg, dir);
  const windows = key.startsWith("win32-");
  if (!windows) requireExecutable(binary);
  const allowed = inline ? [binaryName(key), "web"] : ["package.json", binaryName(key)];
  if (!full && !checkSources && isInfoOnly(process.argv.slice(2))) {
    const entries = directoryEntries(dir);
    if (entries.some(name => !allowed.includes(name))) {
      throw new Error(`Unexpected entries in ${path.relative(root, dir)}`);
    }
    return binary;
  }
  checkDirectory(dir, allowed);

  // Pin the complete distribution independently of HTML references and staged files.
  const manifest = pkg.webArtifacts;
  const files = manifest?.files;
  if (manifest?.version !== pkg.version || !files || typeof files !== "object" || Array.isArray(files) ||
      !Object.hasOwn(files, "index.html") || !Object.keys(files).some(name => /^assets\/[\w.-]+\.js$/.test(name))) {
    throw new Error("No approved web distribution for this release");
  }
  checkDirectory(path.dirname(webDir), ["dist"]);
  const dist = webDir;
  verifyWeb(dist, files);
  const html = fs.readFileSync(path.join(dist, "index.html"), "utf8");
  const assets = [...html.matchAll(/\s(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)]
    .map(([, double, single, bare]) => (double ?? single ?? bare).replace(/^\//, ""));
  const publicAsset = /^(?:assets\/[\w-][\w.-]*|favicon\.svg|manifest\.webmanifest)$/;
  if (!hasViteEntry(html, files) ||
      assets.some(file => !publicAsset.test(file) || !Object.hasOwn(files, file))) {
    throw new Error(`Invalid web entry for ${key}`);
  }
  return binary;
}

const VERSION_TIMEOUT_MS = 5000;
const VERSION_OUTPUT_LIMIT = 1024;

function verifyNativeVersion(binary, version = pkg.version) {
  const result = require("node:child_process").spawnSync(binary, ["--version"], {
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: VERSION_TIMEOUT_MS,
    killSignal: "SIGKILL",
    maxBuffer: VERSION_OUTPUT_LIMIT,
  });
  if (result.error || result.status !== 0 || result.signal || result.stderr.length ||
      !result.stdout.equals(Buffer.from(`${version}\n`))) {
    throw new Error("Native version verification failed");
  }
}

const UPDATE_EXIT = 75;
const PRE_DATABASE_EXIT = 76;
const CLOSED_STARTUP_EXIT = 77;
const TRIAL_CRASH_EXIT = 78;

function launch(binary, update = null, recovery = null, version = pkg.version) {
  const args = process.argv.slice(2);
  if (process.stdout.isTTY && !isEarlyCommand(args) && !isInfoOnly(args)) {
    fs.writeSync(process.stdout.fd, `Starting ${pkg.name} v${version}...\n`);
  }
  const env = { ...process.env, ROUTER9_NPM_ROOT: root };
  // Keep the foreground PID so terminal and direct signals reach only the native process.
  if (!update && !recovery && process.platform !== "win32" && typeof process.execve === "function") {
    return process.execve(binary, [binary, ...args], env);
  }
  delete env.ROUTER9_PREPARED_VERSION;
  delete env.ROUTER9_UPDATE_TRIAL_VERSION;
  if (recovery) env.ROUTER9_UPDATE_TRIAL_VERSION = version;
  if (update) env.ROUTER9_PREPARED_VERSION = update.version;
  let child;
  try {
    child = spawn(binary, args, { shell: false, stdio: "inherit", env });
  } catch (error) {
    if (!recovery) throw error;
    return launch(recovery.restore());
  }
  let started = false;
  child.once("spawn", () => { started = true; });
  // Windows delivers console events directly to both processes.
  const signals = process.platform === "win32" ? ["SIGINT", "SIGBREAK"] : ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];
  let interrupted = false;
  const forward = signal => {
    interrupted = true;
    if (process.platform !== "win32" && child.pid > 0 && child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
    }
  };
  for (const signal of signals) process.on(signal, forward);
  child.on("error", error => {
    console.error("9router: native process error", error.code);
    process.exitCode = 1;
  });
  child.once("close", async (code, signal) => {
    for (const name of signals) process.off(name, forward);
    if (recovery && !interrupted && !signal && (!started || [PRE_DATABASE_EXIT, CLOSED_STARTUP_EXIT, TRIAL_CRASH_EXIT].includes(code))) {
      try {
        if (started && code !== PRE_DATABASE_EXIT) await recovery.checkCurrent();
        const original = recovery.restore();
        process.exitCode = 0;
        launch(original);
      } catch {
        console.error("9router: automatic recovery failed; installation and database backups preserved");
        process.exitCode = 1;
      }
      return;
    }
    if (update && (signal || code !== UPDATE_EXIT)) {
      try {
        const now = fs.lstatSync(update.stage, { bigint: true });
        if (now.isDirectory() && now.dev === update.identity.dev && now.ino === update.identity.ino) {
          fs.rmSync(update.stage, { recursive: true, force: true });
        }
      }
      catch { console.error("9router: could not remove the unused staged update"); }
    }
    if (update && !signal && code === UPDATE_EXIT) {
      activateUpdate(update).then(({ binary, recover }) => launch(binary, null, recover, recover ? update.version : pkg.version)).catch(() => {
        console.error("9router: update interrupted; check the preserved installation and backup before restarting");
        process.exitCode = 1;
      });
      return;
    }
    if (signal) {
      process.exitCode = 128 + constants.signals[signal];
      if (process.platform !== "win32") process.kill(process.pid, signal);
    } else if (code === null || (code < 0 && process.platform !== "win32")) {
      process.exitCode = 1;
    } else if (code !== 0 && !process.exitCode) {
      process.exitCode = code;
    }
  });
}

// Approval pins come from the operator, not from the candidate package or registry metadata.
function stageUpdate(source, version, manifestPin, launcherPin) {
  const stable = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
  const digest = /^[a-f0-9]{64}$/;
  if (!source || !path.isAbsolute(source) || fs.realpathSync(source) !== source || source === root ||
      ![version, pkg.version].every(v => typeof v === "string" && v.length <= 256 && stable.test(v)) ||
      ![manifestPin, launcherPin].every(v => typeof v === "string" && digest.test(v))) {
    throw new Error("Expected an absolute release directory, stable version and two approved SHA-256 values");
  }
  const current = pkg.version.split(".").map(BigInt);
  const next = version.split(".").map(BigInt);
  const diff = next.findIndex((part, i) => part !== current[i]);
  if (diff < 0 || next[diff] < current[diff]) throw new Error("Expected a newer release");
  const key = target();
  checkDirectory(source, ["package.json", "cli.js", "native"]);
  const stage = fs.mkdtempSync(path.join(process.platform === "win32" ? installation : path.dirname(root), ".router9-update-"));
  try {
    const copy = (name, mode) => {
      const input = requiredFile(path.join(source, name));
      const output = path.join(stage, name);
      fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
      fs.copyFileSync(input, output, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(output, mode);
      return output;
    };
    const manifest = copy("package.json", 0o600);
    verifyDigest(manifest, manifestPin);
    const release = JSON.parse(fs.readFileSync(manifest, "utf8"));
    if (release.name !== pkg.name || release.version !== version || release.scripts ||
        !BIN_NAME || release.bin?.[BIN_NAME] !== pkg.bin?.[BIN_NAME] || !release.nativeArtifacts?.[key]) {
      throw new Error("Incompatible launcher release");
    }
    verifyDigest(copy("cli.js", 0o700), launcherPin);
    const dir = path.join("native", key);
    copy(path.join(dir, binaryName(key)), 0o700);
    for (const name of Object.keys(release.webArtifacts?.files ?? {})) {
      if (!name.split("/").every(part => /^[a-zA-Z0-9_.-]+$/.test(part) && part !== "." && part !== "..")) {
        throw new Error("Invalid release asset path");
      }
      copy(path.join(dir, "web", "dist", name), 0o600);
    }
    const binary = verifiedTarget(key, { release, directory: path.join(stage, "native"), full: true });
    verifyNativeVersion(binary, version);
    return stage;
  } catch (error) {
    fs.rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

// Offline recovery always targets a new data directory, never a live database.
async function copyDatabase(action, source, destination, { exact = false } = {}) {
  if (!source || !destination || !path.isAbsolute(source) || !path.isAbsolute(destination)) {
    throw new Error(`Expected ${action} <absolute-source-directory> <new-absolute-directory>`);
  }
  const { DatabaseSync, backup } = require("node:sqlite");
  if (typeof backup !== "function") throw new Error("SQLite backup requires Node 22.16+ or 23.8+");
  const restore = action === "--restore-db";
  const repair = restore && !exact;
  const input = requiredFile(path.join(fs.realpathSync(source), restore ? "" : "db", "data.sqlite"));
  const parent = fs.realpathSync(path.dirname(destination));
  const name = path.basename(destination);
  if (!name || name === "." || name === "..") throw new Error("Invalid destination directory");
  const output = path.join(parent, name);
  for (const suffix of ["-wal", "-journal", "-shm"]) {
    let stat;
    try { stat = fs.lstatSync(input + suffix); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (stat && (!stat.isFile() || stat.nlink !== 1 || (restore && suffix !== "-shm" && stat.size))) {
      throw new Error("Unexpected SQLite companion file");
    }
  }
  const db = new DatabaseSync(input, { readOnly: true, allowExtension: false });
  let scratch;
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=5000");
    const coreTables = ["_meta", "settings", "apiKeys", "providerConnections", "combos", "kv", "usageHistory", "usageDaily"];
    const requiredTables = [...coreTables, "providerNodes", "proxyPools"];
    const validate = (handle, legacy = false) => {
      const schema = handle.prepare("SELECT value FROM _meta WHERE key='schemaVersion'").get();
      const tables = handle.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name);
      if (String(schema?.value) !== "1" || !(legacy ? coreTables : requiredTables).every(t => tables.includes(t)) ||
          handle.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok") {
        throw new Error("Expected an intact 9Router SQLite v1 database");
      }
    };
    validate(db, repair);
    scratch = fs.mkdtempSync(path.join(parent, ".router9-snapshot-"));
    const file = path.join(scratch, "data.sqlite");
    fs.writeFileSync(file, "", { flag: "wx", mode: 0o600 });
    await backup(db, file);
    const copy = new DatabaseSync(file, { readOnly: !repair, allowExtension: false });
    try {
      copy.exec("PRAGMA trusted_schema=OFF");
      if (repair) {
        // Repair only the offline copy, and never infer access, quota or account state.
        if (copy.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('trigger','view') LIMIT 1").get() ||
            copy.prepare("SELECT 1 FROM pragma_table_list WHERE schema='main' AND type IN ('virtual','shadow') LIMIT 1").get()) {
          throw new Error("Unexpected objects in database backup");
        }
        const tables = new Set(copy.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
        const columns = copy.prepare("SELECT name FROM pragma_table_info(?)");
        const fields = table => new Set(columns.all(table).map(row => row.name));
        const mandatory = {
          _meta: "key value",
          settings: "id data",
          apiKeys: "id key machineId isActive createdAt",
          providerConnections: "id provider authType isActive data createdAt updatedAt",
          providerNodes: "id data createdAt updatedAt",
          proxyPools: "id isActive data createdAt updatedAt",
          combos: "id name kind models createdAt updatedAt",
          kv: "scope key value",
          usageHistory: "id timestamp apiKey promptTokens completionTokens cost tokens",
          usageDaily: "dateKey data",
          thinkingCache: "key kind expiresAt sizeBytes payload",
          requestDetails: "id timestamp provider model connectionId status data",
        };
        for (const [table, names] of Object.entries(mandatory)) {
          if (!tables.has(table)) continue;
          const existing = fields(table);
          if (names.split(" ").some(name => !existing.has(name))) {
            throw new Error(`Missing required backup fields in ${table}`);
          }
        }
        const keys = fields("apiKeys");
        for (const group of [["accessRestricted", "accessAllow"], ["limitType", "limitValue", "limitReset"]]) {
          if (group.some(key => keys.has(key)) && !group.every(key => keys.has(key))) {
            throw new Error("Incomplete API key policy in backup");
          }
        }
        const additions = [];
        const optional = {
          providerConnections: { name: "TEXT", email: "TEXT", priority: "INTEGER" },
          providerNodes: { type: "TEXT", name: "TEXT" },
          proxyPools: { testStatus: "TEXT" },
          apiKeys: { name: "TEXT" },
          usageHistory: { provider: "TEXT", model: "TEXT", connectionId: "TEXT", endpoint: "TEXT", status: "TEXT", meta: "TEXT" },
        };
        for (const [table, definitions] of Object.entries(optional)) {
          if (!tables.has(table)) continue;
          const existing = fields(table);
          for (const [name, type] of Object.entries(definitions)) {
            if (!existing.has(name)) additions.push(`ALTER TABLE ${table} ADD COLUMN ${name} ${type};`);
          }
        }
        if (additions.length || [...requiredTables, "thinkingCache", "requestDetails"].some(t => !tables.has(t))) {
          copy.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
            CREATE TABLE IF NOT EXISTS providerNodes (id TEXT PRIMARY KEY, type TEXT, name TEXT, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS proxyPools (id TEXT PRIMARY KEY, isActive INTEGER DEFAULT 1, testStatus TEXT, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
            ${additions.join("\n")}
            CREATE TABLE IF NOT EXISTS thinkingCache (key TEXT PRIMARY KEY, kind TEXT NOT NULL, expiresAt INTEGER NOT NULL, sizeBytes INTEGER NOT NULL, payload TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS idx_thinking_expiry ON thinkingCache(expiresAt, sizeBytes);
            CREATE TABLE IF NOT EXISTS requestDetails (id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, provider TEXT, model TEXT, connectionId TEXT, status TEXT, data TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS idx_rd_ts ON requestDetails(timestamp DESC);
            CREATE INDEX IF NOT EXISTS idx_rd_provider ON requestDetails(provider);
            CREATE INDEX IF NOT EXISTS idx_rd_model ON requestDetails(model);
            CREATE INDEX IF NOT EXISTS idx_rd_conn ON requestDetails(connectionId);
            CREATE INDEX IF NOT EXISTS idx_pc_provider ON providerConnections(provider);
            CREATE INDEX IF NOT EXISTS idx_pc_provider_active ON providerConnections(provider, isActive);
            CREATE INDEX IF NOT EXISTS idx_pc_priority ON providerConnections(provider, priority);
            CREATE INDEX IF NOT EXISTS idx_pn_type ON providerNodes(type);
            CREATE INDEX IF NOT EXISTS idx_pp_active ON proxyPools(isActive);
            CREATE INDEX IF NOT EXISTS idx_pp_status ON proxyPools(testStatus);
            CREATE INDEX IF NOT EXISTS idx_ak_key ON apiKeys(key);
            CREATE INDEX IF NOT EXISTS idx_combo_name ON combos(name);
            CREATE INDEX IF NOT EXISTS idx_kv_scope ON kv(scope);
            CREATE INDEX IF NOT EXISTS idx_uh_ts ON usageHistory(timestamp DESC);
            CREATE INDEX IF NOT EXISTS idx_uh_provider ON usageHistory(provider);
            CREATE INDEX IF NOT EXISTS idx_uh_model ON usageHistory(model);
            CREATE INDEX IF NOT EXISTS idx_uh_conn ON usageHistory(connectionId);
            CREATE INDEX IF NOT EXISTS idx_uh_key_ts ON usageHistory(apiKey, timestamp);
            COMMIT;`);
        }
      }
      copy.exec("PRAGMA query_only=ON");
      validate(copy);
    } finally { copy.close(); }
    const fd = fs.openSync(file, "r+");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.mkdirSync(output, { mode: 0o700 });
    const folder = restore ? path.join(output, "db") : output;
    if (restore) fs.mkdirSync(folder, { mode: 0o700 });
    fs.linkSync(file, path.join(folder, "data.sqlite"));
    console.log(restore ? "Database restored to a new data directory. No service was started." : "Private database snapshot saved. Protect it like your credentials.");
  } finally {
    db.close();
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
}

// Download only the exact operator-approved release, without running npm lifecycle scripts.
// Download one npm package's published tarball, verify its exact digest, and extract
// only the entries mapPath accepts — mapPath(relativePathInTarball) returns the
// destination path under `source`, or null to skip (bytes are still consumed, never written).
async function fetchNpmTarball(name, version, archivePin, source, mapPath) {
  const maxCompressed = 96 * 1024 * 1024;
  const maxExpanded = 192 * 1024 * 1024;
  const parent = fs.mkdtempSync(path.join(path.dirname(root), ".router9-download-"));
  try {
    const archive = path.join(parent, "release.tgz");
    const {pipeline} = require("node:stream/promises");
    const {Transform} = require("node:stream");
    const signal = AbortSignal.timeout(120000);
    const response = await new Promise((resolve, reject) => {
      require("node:https").get(`https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
        {agent: false, signal, rejectUnauthorized: true}, resolve).once("error", reject);
    });
    if (response.statusCode !== 200 || Number(response.headers["content-length"]) > maxCompressed) {
      response.destroy();
      throw new Error("Release download unavailable");
    }
    const hash = createHash("sha256");
    let size = 0;
    await pipeline(response, new Transform({transform(chunk, encoding, done) {
      size += chunk.length;
      if (size > maxCompressed) return done(new Error("Release too large"));
      hash.update(chunk);
      done(null, chunk);
    }}), fs.createWriteStream(archive, {flags: "wx", mode: 0o600}), {signal});
    if (hash.digest("hex") !== archivePin) throw new Error("Archive digest mismatch");
    let pending = Buffer.alloc(0), expanded = 0, count = 0, remaining = 0, padding = 0, zeros = 0;
    const seen = new Set();
    let fd;
    const bad = () => { throw new Error("Invalid npm release archive"); };
    const octal = bytes => {
      const value = bytes.toString("latin1").replace(/[\0 ]+$/g, "").trimStart();
      if (!/^[0-7]+$/.test(value)) bad();
      return Number.parseInt(value, 8);
    };
    const field = bytes => bytes.toString("latin1").replace(/\0+$/, "");
    try {
      await pipeline(fs.createReadStream(archive), require("node:zlib").createGunzip(), async function consume(stream) {
        for await (const chunk of stream) {
          expanded += chunk.length;
          if (expanded > maxExpanded) bad();
          pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
          while (pending.length) {
            if (remaining) {
              const n = Math.min(remaining, pending.length);
              if (fd !== undefined && fs.writeSync(fd, pending, 0, n) !== n) bad();
              remaining -= n;
              pending = pending.subarray(n);
              if (!remaining && fd !== undefined) { fs.closeSync(fd); fd = undefined; }
              continue;
            }
            if (padding) {
              const n = Math.min(padding, pending.length);
              if (pending.subarray(0,n).some(Boolean)) bad();
              pending = pending.subarray(n);
              padding -= n;
              continue;
            }
            if (pending.length < 512) break;
            const header = pending.subarray(0,512);
            pending = pending.subarray(512);
            if (!header.some(Boolean)) { zeros++; continue; }
            if (zeros || ++count > 8192 || ![0,48,53].includes(header[156])) bad();
            const sum = header.reduce((n, byte, i) => n + (i >= 148 && i < 156 ? 32 : byte), 0);
            if (sum !== octal(header.subarray(148,156))) bad();
            const prefix = field(header.subarray(345,500));
            const name2 = (prefix ? prefix + "/" : "") + field(header.subarray(0,100));
            remaining = octal(header.subarray(124,136));
            padding = (512 - remaining % 512) % 512;
            if (remaining > maxExpanded || !name2.startsWith("package/")) bad();
            if (header[156] === 53) { if (remaining) bad(); continue; }
            const relative = name2.slice(8);
            if (!relative.split("/").every(part => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part) &&
                !part.endsWith(".") && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) bad();
            const destination = mapPath(relative);
            if (destination === null) { fd = undefined; continue; }
            if (!remaining || seen.has(destination.toLowerCase())) bad();
            seen.add(destination.toLowerCase());
            const file = path.join(source, destination);
            fs.mkdirSync(path.dirname(file), {recursive:true, mode:0o700});
            fd = fs.openSync(file, "wx", 0o600);
          }
        }
      }, {signal});
      if (remaining || padding || pending.length || zeros < 2) bad();
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  } finally { fs.rmSync(parent, {recursive: true, force: true}); }
}

// Assemble the same self-contained "native/<key>/{binary,web/dist}" staging shape
// stageUpdate() has always expected, from two small per-package tarballs instead of
// one combined release: the launcher package (cli.js, package.json, web/dist) and the
// platform-specific sidecar package (just the binary) that a split npm install ships.
async function registryStage(version, manifest, launcher, archivePin, nativePin) {
  const stable = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
  if (typeof version !== "string" || version.length > 64 || !stable.test(version) ||
      ![manifest, launcher, archivePin, nativePin].every(v => typeof v === "string" && /^[0-9a-f]{64}$/.test(v))) {
    throw new Error("Missing release approval");
  }
  const key = target();
  const webPrefix = `native/${key}/web/dist/`;
  const parent = fs.mkdtempSync(path.join(path.dirname(root), ".router9-stage-"));
  try {
    const source = path.join(parent, "package");
    fs.mkdirSync(source, {mode: 0o700});
    await fetchNpmTarball(pkg.name, version, archivePin, source, relative => {
      if (relative === "cli.js" || relative === "package.json") return relative;
      if (relative.startsWith("web/dist/") && relative.length > "web/dist/".length) {
        return webPrefix + relative.slice("web/dist/".length);
      }
      return null;
    });
    await fetchNpmTarball(`${pkg.name}-${key}`, version, nativePin, source, relative =>
      relative === binaryName(key) ? `native/${key}/${relative}` : null);
    return stageUpdate(source, version, manifest, launcher);
  } finally { fs.rmSync(parent, {recursive: true, force: true}); }
}

async function prepareUpdate() {
  delete process.env.ROUTER9_PREPARED_VERSION;
  delete process.env.ROUTER9_UPDATE_TRIAL_VERSION;
  const { ROUTER9_UPDATE_SOURCE: source, ROUTER9_UPDATE_VERSION: version,
    ROUTER9_UPDATE_MANIFEST_SHA256: manifest, ROUTER9_UPDATE_LAUNCHER_SHA256: launcher, DATA_DIR: data } = process.env;
  const archivePin = process.env.ROUTER9_UPDATE_ARCHIVE_SHA256;
  const nativePin = process.env.ROUTER9_UPDATE_NATIVE_SHA256;
  if (process.env.OFFLINE || process.env.npm_config_offline || process.env.CARGO_NET_OFFLINE ||
      process.env.CI || process.env.container || process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") return null;
  if ((!source && !archivePin) || (!source && !nativePin) || !data || !path.isAbsolute(data) || process.argv.includes("--skip-update") ||
      process.env.ROUTER9_SERVER_CHILD || process.env.NODE_ENV !== "production" ||
      isEarlyCommand(process.argv.slice(2)) || isInfoOnly(process.argv.slice(2))) return null;
  if (typeof require("node:sqlite").backup !== "function") return null;
  const directory = fs.realpathSync(data);
  if (directory !== data || !fs.lstatSync(directory).isDirectory()) return null;
  if (directory === root || directory.startsWith(root + path.sep) || root.startsWith(directory + path.sep)) return null;
  if (process.platform === "win32") {
    const relative = path.relative(installation, directory);
    if (!relative || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..")) return null;
  }
  const parent = path.dirname(root);
  if (process.platform !== "win32") {
    for (let dir = parent; ; dir = path.dirname(dir)) {
      const info = fs.lstatSync(dir);
      if (!info.isDirectory() || ![0, process.geteuid()].includes(info.uid) || (info.mode & 0o022)) {
        throw new Error("Untrusted installation directory");
      }
      if (dir === path.dirname(dir)) break;
    }
  }
  const stage = source ? stageUpdate(source, version, manifest, launcher)
    : await registryStage(version, manifest, launcher, archivePin, nativePin);
  return { stage, version, manifest, launcher, directory, identity: fs.lstatSync(stage, { bigint: true }) };
}

async function activateUpdate(update) {
  const { stage, version, manifest, launcher, directory } = update;
  const key = target();
  const oldBinary = verifiedTarget(key, { full: true });
  const split = path.dirname(oldBinary) !== path.join(native, key);
  const parent = process.platform === "win32" ? installation : path.dirname(root);
  const original = fs.lstatSync(root, { bigint: true });
  const originalFiles = ["package.json", "cli.js"].map(name => [name,
    require("node:crypto").createHash("sha256").update(fs.readFileSync(requiredFile(path.join(root, name)))).digest("hex")]);
  function verifyOriginal(folder) {
    sameDirectory(folder, original);
    for (const [name, digest] of originalFiles) verifyDigest(requiredFile(path.join(folder, name)), digest);
  }
  function sameDirectory(folder, expected) {
    const current = fs.lstatSync(folder, { bigint: true });
    if (!current.isDirectory() || current.dev !== expected.dev || current.ino !== expected.ino || fs.realpathSync(folder) !== folder) {
      throw new Error("Installation directory changed");
    }
  }
  const atomic = process.platform === "darwin" || process.platform === "linux";
  function exchange(executable, from, to) {
    sameDirectory(root, from);
    sameDirectory(stage, to);
    const left = fs.lstatSync(root, {bigint:true});
    const right = fs.lstatSync(stage, {bigint:true});
    if (left.uid !== BigInt(process.geteuid()) || right.uid !== left.uid || left.dev !== right.dev) {
      throw new Error("Release must be installed by the package owner on the same volume");
    }
    const result = require("node:child_process").spawnSync(executable,
      ["--exchange-release", root, stage, ...[left.dev, left.ino, right.dev, right.ino].map(String)],
      {shell:false, stdio:"ignore", cwd:parent, timeout:30000, killSignal:"SIGKILL", env:{OFFLINE:"1"}});
    // Inspect both names even if the helper was interrupted after the atomic exchange.
    sameDirectory(root, to);
    sameDirectory(stage, from);
    if (result.error || result.status !== 0) console.error("9router: release exchanged; directory sync not confirmed");
  }
  let backup;
  let published = null;
  let moved = false;
  let installed = false;
  function validate(folder) {
    const file = requiredFile(path.join(folder, "package.json"));
    verifyDigest(file, manifest);
    verifyDigest(requiredFile(path.join(folder, "cli.js")), launcher);
    const release = JSON.parse(fs.readFileSync(file, "utf8"));
    if (release.version !== version) throw new Error("Release changed");
    const next = verifiedTarget(key, { release, directory: path.join(folder, "native"), full: true });
    verifyNativeVersion(next, version);
    return next;
  }
  function recover() {
    if (moved) verifyOriginal(backup);
    if (installed && atomic) {
      if (backup !== stage) {
        try { fs.lstatSync(stage); throw new Error("Staging path occupied"); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
        fs.renameSync(backup, stage);
        backup = stage;
      }
      const current = verifiedTarget(key, {directory: path.join(stage, "native"), full: true});
      verifyNativeVersion(current);
      // The exchange helper must reside inside one of the two release directories.
      exchange(split ? validate(root) : current, update.identity, original);
      installed = false;
      moved = false;
    }
    if (published !== null) {
      verifyOriginal(root);
      verifyNativeVersion(verifiedTarget(key, { full: true }));
      selectRelease(published, activeSelection);
      published = null;
    }
    verifyOriginal(root);
    if (verifiedTarget(key, { full: true }) !== oldBinary) throw new Error("Original installation changed");
    verifyNativeVersion(oldBinary);
    console.error("9router: update failed; original installation restored or retained");
    return oldBinary;
  }
  try {
    const transaction = fs.mkdtempSync(path.join(parent, ".router9-previous-"));
    backup = path.join(transaction, "package");
    const backups = path.join(directory, "db", "backups");
    if (fs.realpathSync(backups) !== backups || !fs.lstatSync(backups).isDirectory()) throw new Error("Invalid backup directory");
    const snapshot = path.join(backups, `update-${require("node:crypto").randomUUID()}`);
    await copyDatabase("--backup-db", directory, snapshot);
    sameDirectory(stage, update.identity);
    const candidate = validate(stage);
    async function checkSnapshot(executable, expectedVersion, source, packageRoot) {
      const trial = path.join(transaction, "trial");
      let trialCreated = false;
      try {
        // Test the exact live schema, not the repaired version used for manual recovery.
        await copyDatabase("--restore-db", source, trial, { exact: true });
        trialCreated = true;
        const probe = require("node:child_process").spawnSync(executable, ["--check-update-db"], {
          env: { DATA_DIR: trial, HOME: trial, OFFLINE: "1", ROUTER9_NPM_ROOT: packageRoot, DISABLE_BACKGROUND_TOKEN_REFRESH: "1",
            ...(process.platform === "win32" ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}) },
          cwd: trial, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
          timeout: 60000, maxBuffer: VERSION_OUTPUT_LIMIT, killSignal: "SIGKILL",
        });
        if (probe.error || probe.status !== 0 || probe.signal ||
            !probe.stdout.equals(Buffer.from(`router9-update-ready:${expectedVersion}\n`))) {
          throw new Error("Release failed isolated startup");
        }
      } finally {
        if (trialCreated) fs.rmSync(trial, { recursive: true, force: true });
      }
    }
    await checkSnapshot(candidate, version, snapshot, stage);
    async function checkCurrent() {
      verifyOriginal(backup);
      const previous = verifiedTarget(key, {directory: path.join(backup, "native"), full: true});
      verifyNativeVersion(previous);
      const current = path.join(backups, `failed-update-${require("node:crypto").randomUUID()}`);
      await copyDatabase("--backup-db", directory, current);
      // Check compatibility with the latest committed state; never replace live data with the older snapshot.
      await checkSnapshot(previous, pkg.version, current, backup);
    }
    sameDirectory(stage, update.identity);
    verifyOriginal(root);
    validate(stage);
    if (atomic) {
      exchange(split ? candidate : oldBinary, original, update.identity);
      installed = moved = true;
      const previous = backup;
      backup = stage;
      fs.renameSync(stage, previous);
      backup = previous;
    } else if (process.platform === "win32") {
      backup = root;
      const selection = JSON.stringify({folder: path.basename(stage), version, manifest, launcher});
      if (selectedRelease(selection).directory !== stage) throw new Error("Unexpected release directory");
      selectRelease(activeSelection, selection);
      published = selection;
    } else {
      throw new Error("Unsupported update platform");
    }
    const next = validate(atomic ? root : stage);
    process.argv.push("--skip-update");
    return { binary: next, recover: {restore: recover, checkCurrent} };
  } catch {
    return { binary: recover(), recover: null };
  }
}

if (require.main === module) {
  try {
    if (process.platform === "win32") {
      activeSelection = readSelection();
      if (activeSelection !== null) {
        const selected = selectedRelease(activeSelection);
        root = selected.directory;
        pkg = selected.release;
        native = path.join(root, "native");
      }
    }
    const binary = verifiedTarget(target());
    verifyNativeVersion(binary);
    if (["--backup-db", "--restore-db"].includes(process.argv[2])) {
      if (process.argv.length !== 5) throw new Error("Expected source and new destination");
      copyDatabase(...process.argv.slice(2, 5)).catch(error => {
        console.error("9router: database copy failed", error.code || "Check the source, Node version and new destination.");
        process.exitCode = 1;
      });
    } else if (process.argv[2] === "--stage-update") {
      if (process.argv.length !== 7) throw new Error("Expected --stage-update <directory> <version> <manifest-sha256> <launcher-sha256>");
      console.log(stageUpdate(...process.argv.slice(3)));
    } else {
      prepareUpdate().catch(() => {
        console.error("9router: candidate unavailable; keeping installed version");
        return null;
      }).then(update => launch(binary, update)).catch(() => {
        console.error("9router: could not launch the verified installation");
        process.exitCode = 1;
      });
    }
  } catch (error) {
    const missing = error.code === "ENOENT" || error.code === "ENOTDIR";
    const incomplete = /^(?:No trusted native release|No approved web distribution|Missing approved web files|Empty web directory|Unexpected or missing entries)/.test(error.message);
    if (missing || incomplete) {
      const reason = missing ? "Missing native or web package files" : error.message;
      console.error(`9router: ${reason}. Reinstall the official package for your platform: npm i -g ${installed.name}@latest --prefer-online`);
    } else {
      console.error("9router:", error.path ? `Cannot access package files (${error.code})` : error.message);
    }
    process.exitCode = 1;
  }
} else {
  module.exports = { prepack, verifiedTarget };
}
