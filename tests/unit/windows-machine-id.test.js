import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

const registryKey = "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography";
const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");

afterEach(() => {
  Object.defineProperty(process, "platform", platformDescriptor);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Windows server machine ID", () => {
  it("queries the registry without opening a window and preserves the ID hash", async () => {
    Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
    vi.stubEnv("SystemRoot", "C:\\Windows");
    vi.stubEnv("PROCESSOR_ARCHITEW6432", undefined);
    const output = `\r\n${registryKey}\r\n    MachineGuid    REG_SZ    AABBCCDD-1234-4321-ABCD-112233445566\r\n`;
    const shell = vi.spyOn(childProcess, "execSync").mockReturnValue(Buffer.from(output));
    const query = vi.spyOn(childProcess, "execFileSync").mockReturnValue(output);
    const { getConsistentMachineId } = await import("../../open-sse/shared/machineId.js");

    const legacy = createHash("sha256").update("aabbccdd-1234-4321-abcd-112233445566").digest("hex");
    const expected = createHash("sha256").update(legacy + "test-salt").digest("hex").slice(0, 16);
    const first = await getConsistentMachineId("test-salt");
    const second = await getConsistentMachineId("test-salt");

    expect(query).toHaveBeenCalledExactlyOnceWith(
      "C:\\Windows\\System32\\reg.exe",
      ["QUERY", registryKey, "/v", "MachineGuid"],
      expect.objectContaining({ windowsHide: true, encoding: "utf8" }),
    );
    expect(first).toBe(expected);
    expect(second).toBe(expected);
    expect(shell).not.toHaveBeenCalled();
  });
});
