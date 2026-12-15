const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { win32: path } = require("node:path");
const { machineIdSync } = require("node-machine-id");

function readMachineId() {
  if (process.platform !== "win32") return machineIdSync();

  const windowsDir = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  const isWow64 = process.arch === "ia32" && process.env.PROCESSOR_ARCHITEW6432;
  const regExe = path.join(windowsDir, isWow64 ? "Sysnative" : "System32", "reg.exe");
  const output = execFileSync(regExe, [
    "QUERY", "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid",
  ], { encoding: "utf8", windowsHide: true });
  const guid = output.match(/^[ \t]*MachineGuid[ \t]+REG_SZ[ \t]+([^\r\n]+)/im)?.[1]
    .replace(/\s/g, "").toLowerCase();
  if (!guid) throw new Error("MachineGuid missing from registry query");

  // Match node-machine-id's default output so stored IDs and derived keys still work.
  return createHash("sha256").update(guid).digest("hex");
}

module.exports = readMachineId;
