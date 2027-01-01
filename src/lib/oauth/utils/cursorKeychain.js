import { execFile } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

export const CURSOR_SAFE_STORAGE_SERVICE = "Cursor Safe Storage";
// Electron safeStorage names the keychain account after the app. Older Cursor
// builds store the item under "Cursor"; newer builds store it under
// "Cursor Key", so try both before falling back to a service-only lookup.
export const CURSOR_KEYCHAIN_ACCOUNTS = ["Cursor", "Cursor Key"];

function keychainArgs(account) {
  const args = ["find-generic-password", "-s", CURSOR_SAFE_STORAGE_SERVICE];
  if (account) args.push("-a", account);
  args.push("-w");
  return args;
}

/**
 * Read the Cursor Safe Storage password from the macOS keychain.
 *
 * Tries each known account name, then a service-only lookup, because the
 * account name changed between Cursor releases (#6289). Returns the first
 * non-empty password; rethrows the last lookup error when every attempt fails.
 */
export async function readCursorSafeStoragePassword() {
  const selectors = [...CURSOR_KEYCHAIN_ACCOUNTS, null];
  let lastError = null;
  for (const account of selectors) {
    try {
      const { stdout } = await execFileAsync("security", keychainArgs(account), { timeout: 20000 });
      const password = String(stdout).trim();
      if (password) return password;
      lastError = new Error("Cursor Safe Storage keychain item is empty");
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error("Cursor Safe Storage keychain item is empty");
}
