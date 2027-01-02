"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const pkg = require("../package.json");

const cli = fs.realpathSync(path.resolve(__dirname, ".."));
const root = path.dirname(cli);
const native = path.join(cli, "native");
const dist = path.join(root, "web", "dist");
const targets = {
  "darwin-x64": "x86_64-apple-darwin",
  "darwin-arm64": "aarch64-apple-darwin",
  "win32-x64-msvc": "x86_64-pc-windows-msvc",
  "win32-arm64-msvc": "aarch64-pc-windows-msvc",
  "linux-x64-gnu": "x86_64-unknown-linux-gnu",
  "linux-arm64-gnu": "aarch64-unknown-linux-gnu",
  "linux-x64-musl": "x86_64-unknown-linux-musl",
  "linux-arm64-musl": "aarch64-unknown-linux-musl",
};

// os/cpu (and, where npm honors it, libc) fields so npm installs only the matching
// platform sub-package via optionalDependencies, instead of every target at once.
const platformFields = {
  "darwin-x64": { os: ["darwin"], cpu: ["x64"] },
  "darwin-arm64": { os: ["darwin"], cpu: ["arm64"] },
  "win32-x64-msvc": { os: ["win32"], cpu: ["x64"] },
  "win32-arm64-msvc": { os: ["win32"], cpu: ["arm64"] },
  "linux-x64-gnu": { os: ["linux"], cpu: ["x64"], libc: ["glibc"] },
  "linux-arm64-gnu": { os: ["linux"], cpu: ["arm64"], libc: ["glibc"] },
  "linux-x64-musl": { os: ["linux"], cpu: ["x64"], libc: ["musl"] },
  "linux-arm64-musl": { os: ["linux"], cpu: ["arm64"], libc: ["musl"] },
};

function checkSource(file, directory = false) {
  const stat = fs.lstatSync(file);
  const valid = directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1 && stat.size > 0;
  if (!valid || fs.realpathSync(file) !== file) throw new Error(`Invalid release input: ${file}`);
}

function readSource(file) {
  checkSource(file);
  return fs.readFileSync(file);
}

function checkVersions() {
  const source = readSource(path.join(cli, "mod.rs")).toString("utf8");
  const version = /^pub const CLI_VERSION: &str = "([^"]+)";/m.exec(source)?.[1];
  const web = JSON.parse(readSource(path.join(root, "web", "package.json")).toString("utf8"));
  const name = /^pub const NPM_PACKAGE: &str = "([^"]+)";/m.exec(source)?.[1];
  if (!name || pkg.name !== name || pkg.bin?.[name] !== "./cli.js") {
    throw new Error("Launcher, command and npm package names must match");
  }
  if (!version || version !== pkg.version || web.version !== version) {
    throw new Error("Launcher, CLI and web versions must match");
  }
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

const machines = {
  darwin: { x64: 0x01000007, arm64: 0x0100000c },
  linux: { x64: 0x3e, arm64: 0xb7 },
  win32: { x64: 0x8664, arm64: 0xaa64 },
};

const linuxLoaders = {
  x64: { gnu: "/lib64/ld-linux-x86-64.so.2", musl: "/lib/ld-musl-x86_64.so.1" },
  arm64: { gnu: "/lib/ld-linux-aarch64.so.1", musl: "/lib/ld-musl-aarch64.so.1" },
};
const ELF64_PROGRAM_HEADER_SIZE = 56;
const PT_INTERP = 3;

function matchesLinuxLoader(bytes, arch, abi) {
  const loader = linuxLoaders[arch]?.[abi];
  const table = Number(bytes.readBigUInt64LE(32));
  const count = bytes.readUInt16LE(56);
  if (!loader || table < 64 || bytes.readUInt16LE(54) !== ELF64_PROGRAM_HEADER_SIZE ||
      count === 0xffff || table + count * ELF64_PROGRAM_HEADER_SIZE > bytes.length) return false;

  const expected = Buffer.from(`${loader}\0`);
  let found = false;
  for (let i = 0; i < count; i++) {
    const header = table + i * ELF64_PROGRAM_HEADER_SIZE;
    if (bytes.readUInt32LE(header) !== PT_INTERP) continue;
    const start = Number(bytes.readBigUInt64LE(header + 8));
    if (found || bytes.readBigUInt64LE(header + 32) !== BigInt(expected.length) ||
        start + expected.length > bytes.length || !bytes.subarray(start, start + expected.length).equals(expected)) return false;
    found = true;
  }
  // Static binaries need independent build provenance; absence of PT_INTERP does not prove musl.
  if (!found) throw new Error(`Cannot verify Linux ${arch} ${abi} ABI without PT_INTERP`);
  return true;
}

function matchesExecutable(bytes, key) {
  const [platform, arch, abi] = key.split("-");
  const machine = machines[platform]?.[arch];
  if (platform === "darwin") {
    return bytes.length >= 32 && bytes.readUInt32LE(0) === 0xfeedfacf &&
      bytes.readUInt32LE(4) === machine && bytes.readUInt32LE(12) === 2;
  }
  if (platform === "linux") {
    return bytes.length >= 64 && bytes.readUInt32BE(0) === 0x7f454c46 &&
      bytes[4] === 2 && bytes[5] === 1 && bytes[6] === 1 &&
      [2, 3].includes(bytes.readUInt16LE(16)) && bytes.readUInt16LE(18) === machine &&
      bytes.readUInt32LE(20) === 1 && bytes.readUInt16LE(52) === 64 &&
      matchesLinuxLoader(bytes, arch, abi);
  }
  if (platform !== "win32" || bytes.length < 64 || bytes.readUInt16LE(0) !== 0x5a4d) return false;
  const pe = bytes.readUInt32LE(0x3c);
  const optional = pe + 24;
  if (pe < 64 || optional > bytes.length || bytes.readUInt32LE(pe) !== 0x4550) return false;
  const size = bytes.readUInt16LE(pe + 20);
  const flags = bytes.readUInt16LE(pe + 22);
  return bytes.readUInt16LE(pe + 4) === machine && (flags & 0x2002) === 0x0002 &&
    size >= 112 && optional + size <= bytes.length && bytes.readUInt16LE(optional) === 0x20b;
}

function readTarget(file, key, field) {
  const bytes = readSource(file);
  if (!matchesExecutable(bytes, key)) throw new Error(`Invalid executable for ${key}: ${file}`);
  return bytes;
}

function copyPinned(source, destination, digest, executable = false, key, field) {
  if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new Error(`Missing approved SHA-256 for ${source}`);
  }
  const bytes = key ? readTarget(source, key, field) : readSource(source);
  if (sha256(bytes) !== digest) throw new Error(`SHA-256 mismatch: ${source}`);
  const mode = executable ? 0o755 : 0o644;
  fs.writeFileSync(destination, bytes, { flag: "wx", mode });
  fs.chmodSync(destination, mode);
}

const webDirectories = new Set(["assets", "backgrounds", "icons", "providers", "i18n", "i18n/literals"]);
const webFile = /^(?:index\.html|assets\/[\w-][\w.-]*|favicon\.(?:svg|ico)|manifest\.webmanifest|sw\.js|(?:backgrounds|icons)\/[\w-]+\.svg|providers\/[\w-]+\.(?:png|svg)|i18n\/literals\/[\w-]+\.json)$/;

function walkWeb(onFile, onDirectory) {
  function visit(source, prefix) {
    checkSource(source, true);
    const names = fs.readdirSync(source).sort();
    if (!names.length) throw new Error(`Empty web directory: ${source}`);
    for (const name of names) {
      const file = path.join(source, name);
      const key = prefix + name;
      if (fs.lstatSync(file).isDirectory()) {
        if (!webDirectories.has(key)) throw new Error(`Unexpected web directory: ${key}`);
        onDirectory?.(key);
        visit(file, `${key}/`);
        continue;
      }
      if (!webFile.test(key)) {
        throw new Error(`Unexpected web file: ${key}`);
      }
      onFile(file, key);
    }
  }
  visit(dist, "");
}

// Match the launcher's Vite shell, not module tags inside comments or inline scripts.
function verifyWebEntry(distDir, files, label) {
  const html = readSource(path.join(distDir, "index.html")).toString("utf8");
  const prefix = /(?:[^<]+|<!doctype html>|<!--(?:[^-]|-(?!-))*-->|<\/?(?:html|head|body|div|meta|link)(?:[\t\n\f\r ]+[\w-]+(?:="[^"<>]*"|='[^'<>]*')?)*[\t\n\f\r ]*\/?>|<title>[^<]*<\/title>|<script>[^<]*<\/script>)/iy;
  const moduleTag = /<script[\t\n\f\r ]+type=(["'])module\1(?:[\t\n\f\r ]+crossorigin)?[\t\n\f\r ]+src=(["'])\/(assets\/[\w-][\w.-]*\.js)\2[\t\n\f\r ]*><\/script>/iy;
  while (prefix.test(html)) moduleTag.lastIndex = prefix.lastIndex;
  const entry = moduleTag.exec(html)?.[3];
  const references = html.matchAll(/\s(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi);
  const approved = name => /^(?:assets\/[\w-][\w.-]*|favicon\.svg|manifest\.webmanifest)$/.test(name) && Object.hasOwn(files, name);
  if (!entry || !approved(entry) || [...references].some(([, a, b, c]) => !approved((a ?? b ?? c).replace(/^\//, "")))) {
    throw new Error(`Invalid web entry${label ? ` for ${label}` : ""}`);
  }
}

function targetInputs(key, version) {
  if (!Object.hasOwn(targets, key) || version !== pkg.version) {
    throw new Error(`Unsupported target or mismatched version: ${key}`);
  }
  const windows = key.startsWith("win32-");
  if (!windows && process.platform === "win32") throw new Error(`Unix permissions required for ${key}`);
  const release = path.join(root, "target", targets[key], "release");
  const name = windows ? "router9.exe" : "router9";
  const inputs = { sha256: path.join(release, name) };
  return { inputs, executable: !windows };
}

// Build only requested npm targets; approval and staging remain separate.
function buildTargets(keys) {
  if (!keys.length || new Set(keys).size !== keys.length || keys.some(key => !Object.hasOwn(targets, key))) {
    throw new Error("Specify distinct supported npm targets");
  }
  for (const key of keys) {
    const triple = targets[key];
    const env = { ...process.env, ROUTER9_DISTRIBUTION: "npm" };
    if (key.endsWith("-musl")) {
      // The distribution verifier requires a dynamic loader to identify the ABI.
      const flags = env.CARGO_ENCODED_RUSTFLAGS;
      if (flags !== undefined) {
        env.CARGO_ENCODED_RUSTFLAGS = [flags, "-Ctarget-feature=-crt-static"].filter(Boolean).join("\x1f");
      } else {
        env.RUSTFLAGS = [env.RUSTFLAGS, "-Ctarget-feature=-crt-static"].filter(Boolean).join(" ");
      }
    }
    const result = require("node:child_process").spawnSync("cargo", [
      "build", "--locked", "--release", "--bin", "router9", "--target", triple,
      "--target-dir", path.join(root, "target"),
    ], { cwd: root, env, shell: false, stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0 || result.signal) throw new Error(`Native build failed for ${key}`);
  }
}

function printCandidates(keys) {
  if (!keys.length || new Set(keys).size !== keys.length) throw new Error("Specify distinct release targets");
  const nativeArtifacts = Object.create(null);
  for (const key of keys.sort()) {
    const { inputs } = targetInputs(key, pkg.version);
    const candidate = { version: pkg.version };
    for (const [field, file] of Object.entries(inputs)) candidate[field] = sha256(readTarget(file, key, field));
    nativeArtifacts[key] = candidate;
  }
  const files = Object.create(null);
  walkWeb((file, key) => { files[key] = sha256(readSource(file)); });
  if (!files["index.html"] || !Object.keys(files).some(key => /^assets\/[\w.-]+\.js$/.test(key))) {
    throw new Error("Missing web entry or JavaScript bundle");
  }
  console.log(JSON.stringify({ name: pkg.name, version: pkg.version, nativeArtifacts, webArtifacts: { version: pkg.version, files } }, null, 2));
}

// Self-contained "<key>/{binary,web/dist}" layout used only by stageNative()'s local,
// non-npm standalone directory (for running/testing a build directly) — unrelated to
// how the package is actually published; see stageRoot/stageOneNative for that.
function stageTarget(stage, key, pin) {
  const { inputs, executable } = targetInputs(key, pin?.version);
  const output = path.join(stage, key);
  fs.mkdirSync(output);
  for (const [field, file] of Object.entries(inputs)) {
    copyPinned(file, path.join(output, path.basename(file)), pin[field], executable, key, field);
  }
  const destination = path.join(output, "web", "dist");
  fs.mkdirSync(path.join(output, "web"));
  fs.mkdirSync(destination);
  const files = pkg.webArtifacts.files;
  const pending = new Set(Object.keys(files));
  walkWeb((file, relative) => {
    if (!pending.delete(relative)) throw new Error(`Unapproved web file: ${relative}`);
    copyPinned(file, path.join(destination, relative), files[relative]);
  }, directory => fs.mkdirSync(path.join(destination, directory)));
  if (pending.size) throw new Error(`Missing web file: ${pending.values().next().value}`);
}

function approvedTargets() {
  // Release pins come from the reviewed package, never from the inputs being copied.
  const entries = Object.entries(pkg.nativeArtifacts ?? {});
  if (!entries.length) throw new Error("No approved native artifacts");
  const files = pkg.webArtifacts?.files;
  if (!pkg.version || pkg.webArtifacts?.version !== pkg.version || !files || typeof files !== "object" ||
      Array.isArray(files) || !Object.hasOwn(files, "index.html") ||
      !Object.keys(files).some(name => /^assets\/[\w.-]+\.js$/.test(name))) {
    throw new Error("No approved web distribution for this release");
  }
  return entries;
}

function stageNative(key) {
  const pin = approvedTargets().find(([name]) => name === key)?.[1];
  if (!pin || !Object.hasOwn(targets, key)) throw new Error(`No approved native target: ${key}`);
  const parent = path.join(root, "target");
  checkSource(parent, true);
  // Signal callbacks can run only after synchronous staging yields to the event loop.
  for (const [signal, code] of Object.entries({ SIGHUP: 129, SIGINT: 130, SIGTERM: 143, SIGBREAK: 149 })) {
    if (signal !== "SIGBREAK" || process.platform === "win32") process.once(signal, () => process.exit(code));
  }
  const stage = fs.mkdtempSync(path.join(parent, `standalone-${key}-`));
  const owner = fs.lstatSync(stage, { bigint: true });
  let delivered = false;
  process.once("exit", code => {
    if (code === 0 && delivered) return;
    const current = fs.lstatSync(stage, { bigint: true, throwIfNoEntry: false });
    if (!current?.isDirectory() || current.dev !== owner.dev || current.ino !== owner.ino || fs.realpathSync(stage) !== stage) return;
    fs.rmSync(stage, { recursive: true, force: true });
  });
  const output = path.join(stage, key);
  stageTarget(stage, key, pin);
  verifyWebEntry(path.join(output, "web", "dist"), pkg.webArtifacts.files, key);
  // Allow a poll phase for pending signals before announcing the verified directory.
  setImmediate(() => setImmediate(announce));

  function announce() {
    process.stdout.write(`${output}\n`, error => {
      if (error) throw error;
      delivered = true;
    });
  }
}

function nativePackageName(key) {
  return `${pkg.name}-${key}`;
}

function binaryNameFor(key) {
  return key.startsWith("win32-") ? "router9.exe" : "router9";
}

// Root npm package: cli.js + web/dist only, no binaries. It pins every approved
// target's SHA-256 (nativeArtifacts) so the launcher never trusts a sidecar package
// to self-assert its own validity, and declares the matching platform packages as
// optionalDependencies so npm installs only the one matching the current machine.
function stageRoot(output, entries, privatePackage) {
  fs.mkdirSync(output);
  const launcher = readSource(path.join(cli, "cli.js"));
  fs.writeFileSync(path.join(output, "cli.js"), launcher, { flag: "wx", mode: 0o755 });
  const destination = path.join(output, "web", "dist");
  fs.mkdirSync(path.join(output, "web"));
  fs.mkdirSync(destination);
  const files = pkg.webArtifacts.files;
  const pending = new Set(Object.keys(files));
  walkWeb((file, relative) => {
    if (!pending.delete(relative)) throw new Error(`Unapproved web file: ${relative}`);
    copyPinned(file, path.join(destination, relative), files[relative]);
  }, directory => fs.mkdirSync(path.join(destination, directory)));
  if (pending.size) throw new Error(`Missing web file: ${pending.values().next().value}`);
  verifyWebEntry(destination, files, "root");
  const optionalDependencies = Object.create(null);
  const nativeArtifacts = Object.create(null);
  for (const [key, pin] of entries) {
    optionalDependencies[nativePackageName(key)] = pin.version;
    nativeArtifacts[key] = { version: pin.version, sha256: pin.sha256 };
  }
  const release = {
    name: pkg.name, version: pkg.version, private: privatePackage, bin: pkg.bin,
    files: ["cli.js", "web"], engines: pkg.engines, optionalDependencies,
    nativeArtifacts, webArtifacts: { version: pkg.version, files },
  };
  fs.writeFileSync(path.join(output, "package.json"), JSON.stringify(release, null, 2) + "\n", { flag: "wx" });
  return { release, launcher };
}

// One platform's sidecar npm package: just the verified binary, nothing else.
function stageOneNative(output, key, pin, privatePackage) {
  const fields = platformFields[key];
  if (!fields) throw new Error(`Unsupported target: ${key}`);
  const { inputs, executable } = targetInputs(key, pin.version);
  fs.mkdirSync(output);
  const name = binaryNameFor(key);
  for (const [field, file] of Object.entries(inputs)) {
    copyPinned(file, path.join(output, path.basename(file)), pin[field], executable, key, field);
  }
  const release = { name: nativePackageName(key), version: pin.version, private: privatePackage, files: [name], ...fields };
  fs.writeFileSync(path.join(output, "package.json"), JSON.stringify(release, null, 2) + "\n", { flag: "wx" });
  return release;
}

function loadApprovedManifest(manifestPath) {
  if (!path.isAbsolute(manifestPath)) throw new Error("Expected an absolute release manifest path");
  const approved = JSON.parse(readSource(manifestPath).toString("utf8"));
  if (approved.name !== pkg.name || approved.version !== pkg.version || !approved.nativeArtifacts || !approved.webArtifacts) {
    throw new Error("Release manifest does not match this package");
  }
  if (Object.hasOwn(approved, "private") && typeof approved.private !== "boolean") {
    throw new Error("Invalid release visibility");
  }
  pkg.nativeArtifacts = approved.nativeArtifacts;
  pkg.webArtifacts = approved.webArtifacts;
  return approved;
}

function packDirectory(output, expectedFilename, expectedFiles, destinationParent) {
  const npm = process.env.npm_execpath;
  if (!npm || !path.isAbsolute(npm) || path.basename(npm) !== "npm-cli.js") {
    throw new Error("Use npm run pack:cli -- <absolute manifest> with the installed npm CLI");
  }
  const destination = fs.mkdtempSync(path.join(destinationParent, "npm-archive-"));
  const result = require("node:child_process").spawnSync(process.execPath,
    [npm, "pack", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--json", "--pack-destination", destination],
    { cwd: output, shell: false, windowsHide: true, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0 || result.signal) throw new Error("Offline npm pack failed");
  const reports = JSON.parse(result.stdout);
  if (!Array.isArray(reports) || reports.length !== 1 || reports[0].filename !== expectedFilename) throw new Error("Unexpected npm archive");
  const expected = new Set(expectedFiles);
  for (const file of reports[0].files) {
    if (!expected.delete(file.path)) throw new Error("Unexpected archive entry");
  }
  if (expected.size) throw new Error("Incomplete npm archive");
  return path.join(destination, expectedFilename);
}

// Private CI stages can be partial; publishable archives require every declared target.
function stagePackage(manifestPath, pack) {
  const approved = loadApprovedManifest(manifestPath);
  const privatePackage = !pack || approved.private !== false;
  const entries = approvedTargets();
  const available = new Set();
  for (const [key, pin] of entries) {
    const file = targetInputs(key, pin?.version).inputs.sha256;
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
      if (!privatePackage) throw new Error(`Missing native build: ${key}`);
      continue;
    }
    if (sha256(readTarget(file, key)) !== pin.sha256) throw new Error(`SHA-256 mismatch: ${key}`);
    available.add(key);
  }
  const parent = path.join(root, "target");
  checkSource(parent, true);
  const results = [];
  const outputs = [];
  try {
    {
      const wrapper = fs.mkdtempSync(path.join(parent, "npm-stage-root-"));
      const output = path.join(wrapper, "package");
      outputs.push(wrapper);
      const { release, launcher } = stageRoot(output, entries, privatePackage);
      const info = { kind: "root", name: release.name, version: pkg.version, private: release.private };
      if (pack) {
        const filename = `${release.name}-${pkg.version}.tgz`;
        const expectedFiles = ["package.json", "cli.js", ...Object.keys(pkg.webArtifacts.files).map(f => `web/dist/${f}`)];
        const archive = packDirectory(output, filename, expectedFiles, parent);
        Object.assign(info, { archive, archiveSha256: sha256(readSource(archive)), launcherSha256: sha256(launcher),
          manifestSha256: sha256(readSource(path.join(output, "package.json"))) });
      } else info.directory = output;
      results.push(info);
    }
    for (const [key, pin] of entries) {
      if (!available.has(key)) { results.push({ kind: "native", key, skipped: "not built locally" }); continue; }
      const wrapper = fs.mkdtempSync(path.join(parent, `npm-stage-${key}-`));
      const output = path.join(wrapper, "package");
      outputs.push(wrapper);
      const release = stageOneNative(output, key, pin, privatePackage);
      const info = { kind: "native", key, name: release.name, version: pin.version, private: release.private };
      if (pack) {
        const filename = `${release.name}-${pin.version}.tgz`;
        const archive = packDirectory(output, filename, [binaryNameFor(key), "package.json"], parent);
        Object.assign(info, { archive, archiveSha256: sha256(readSource(archive)),
          manifestSha256: sha256(readSource(path.join(output, "package.json"))) });
      } else info.directory = output;
      results.push(info);
    }
    console.log(JSON.stringify(results, null, 2));
  } finally {
    if (pack) for (const output of outputs) fs.rmSync(output, { recursive: true, force: true });
  }
}

const [option, ...keys] = process.argv.slice(2);
checkVersions();
if (option === "--pack-package" && keys.length === 1) stagePackage(keys[0], true);
else if (option === "--stage-package" && keys.length === 1) stagePackage(keys[0], false);
else if (option === "--build-targets") buildTargets(keys);
else if (option === "--print-candidates") printCandidates(keys);
else if (option === "--stage-native" && (keys.length === 1 || keys.length === 2)) {
  if (keys.length === 2) loadApprovedManifest(keys[1]);
  stageNative(keys[0]);
}
else throw new Error("Expected --build-targets <targets...>, --print-candidates <targets...>, --stage-package <manifest>, --pack-package <manifest> or --stage-native <target> [manifest]");
