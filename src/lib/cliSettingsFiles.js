import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";

const MAX_BYTES = 16 * 1024 * 1024;
export class CliFileConflict extends Error {}

export async function inspect(file) {
  try { return await fs.lstat(file); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function checkOwner(stat) {
  if (process.platform !== "win32" && (stat.uid !== process.getuid() || (stat.mode & 0o022))) {
    throw new CliFileConflict("CLI settings must be owned by you and not writable by others.");
  }
}

export async function snapshotCliFile(root, file) {
  const relative = path.relative(root, path.dirname(file));
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new CliFileConflict("Invalid settings directory.");
  let dir = root;
  for (const segment of ["", ...relative.split(path.sep).filter(Boolean)]) {
    dir = path.join(dir, segment);
    const stat = await inspect(dir);
    if (!stat) break;
    if (!stat.isDirectory()) throw new CliFileConflict("Use a regular configuration directory, not a link.");
    checkOwner(stat);
  }
  const stat = await inspect(file);
  if (!stat) return { root, file, text: null, mode: 0o600 };
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES) {
    throw new CliFileConflict("CLI settings must be regular, unlinked files under 16 MiB.");
  }
  checkOwner(stat);
  const bytes = await fs.readFile(file);
  const text = bytes.toString("utf8");
  if (text.includes("\0") || !Buffer.from(text).equals(bytes)) throw new CliFileConflict("CLI settings must be UTF-8 text.");
  return { root, file, text, mode: stat.mode & 0o777 };
}

async function replace(before, text, mode) {
  const { file } = before;
  if (text !== null && Buffer.byteLength(text) > MAX_BYTES) throw new CliFileConflict("CLI settings exceed 16 MiB.");
  if (text !== null) await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const verify = async () => {
    const current = await snapshotCliFile(before.root, file);
    if (current.text !== before.text || (process.platform !== "win32" && current.mode !== before.mode)) throw new CliFileConflict("Settings changed. Refresh before trying again.");
  };
  if (text === null) {
    await verify();
    return fs.unlink(file);
  }
  const temp = `${file}.9router-${randomBytes(10).toString("hex")}`;
  const handle = await fs.open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(text);
      await handle.chmod(mode);
      await handle.sync();
    } finally { await handle.close(); }
    await verify();
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
}

export async function writeCliFiles(changes) {
  const written = [];
  try {
    for (const change of changes) {
      const mode = change.nextMode ?? change.mode;
      if (change.text === change.next && mode === change.mode) continue;
      await replace(change, change.next, mode);
      const writtenMode = change.next === null ? 0o600 : mode;
      written.push({ ...change, writtenMode });
    }
  } catch (error) {
    let failed = false;
    for (const item of written.reverse()) {
      try { await replace({ root: item.root, file: item.file, text: item.next, mode: item.writtenMode }, item.text, item.mode); }
      catch (rollbackError) {
        failed = true;
        console.error("CLI settings rollback failed:", rollbackError.code || rollbackError.name);
      }
    }
    if (failed) throw new CliFileConflict("Rollback incomplete. Check the tool settings before retrying.");
    throw error;
  }
}
