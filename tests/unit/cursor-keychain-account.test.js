import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("child_process", () => ({ execFile: vi.fn() }));

import { execFile } from "child_process";
import { readCursorSafeStoragePassword } from "../../src/lib/oauth/utils/cursorKeychain.js";

function mockLookups(results) {
  let index = 0;
  execFile.mockImplementation((cmd, args, options, callback) => {
    const next = results[index++] ?? { error: new Error("unexpected keychain lookup") };
    if (next.error) callback(next.error);
    else callback(null, { stdout: next.stdout ?? "", stderr: "" });
  });
}

function lookupArgs(callIndex) {
  return execFile.mock.calls[callIndex][1];
}

describe("readCursorSafeStoragePassword", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reads the keychain item stored under the legacy 'Cursor' account", async () => {
    mockLookups([{ stdout: "cursor-secret\n" }]);

    await expect(readCursorSafeStoragePassword()).resolves.toBe("cursor-secret");
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(execFile.mock.calls[0][0]).toBe("security");
    expect(lookupArgs(0)).toEqual([
      "find-generic-password", "-s", "Cursor Safe Storage", "-a", "Cursor", "-w",
    ]);
    expect(execFile.mock.calls[0][2]).toEqual({ timeout: 20000 });
  });

  it("falls back to the 'Cursor Key' account when the legacy account is missing", async () => {
    mockLookups([
      { error: new Error("The specified item could not be found in the keychain.") },
      { stdout: "cursor-key-secret\n" },
    ]);

    await expect(readCursorSafeStoragePassword()).resolves.toBe("cursor-key-secret");
    expect(execFile).toHaveBeenCalledTimes(2);
    expect(lookupArgs(1)).toEqual([
      "find-generic-password", "-s", "Cursor Safe Storage", "-a", "Cursor Key", "-w",
    ]);
  });

  it("treats an empty password as a miss and tries the next account", async () => {
    mockLookups([
      { stdout: "\n" },
      { stdout: "cursor-key-secret\n" },
    ]);

    await expect(readCursorSafeStoragePassword()).resolves.toBe("cursor-key-secret");
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it("falls back to a service-only lookup when both named accounts fail", async () => {
    mockLookups([
      { error: new Error("item not found") },
      { error: new Error("item not found") },
      { stdout: "service-secret\n" },
    ]);

    await expect(readCursorSafeStoragePassword()).resolves.toBe("service-secret");
    expect(execFile).toHaveBeenCalledTimes(3);
    expect(lookupArgs(2)).toEqual([
      "find-generic-password", "-s", "Cursor Safe Storage", "-w",
    ]);
  });

  it("rethrows the last lookup error when every attempt fails", async () => {
    mockLookups([
      { error: new Error("first failure") },
      { error: new Error("second failure") },
      { error: new Error("third failure") },
    ]);

    await expect(readCursorSafeStoragePassword()).rejects.toThrow("third failure");
    expect(execFile).toHaveBeenCalledTimes(3);
  });
});
