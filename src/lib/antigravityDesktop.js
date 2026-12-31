import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { makeKv } from "@/lib/db/helpers/kvStore.js";
import { UPDATER_CONFIG } from "@/shared/constants/config.js";
import { TOOL_HOSTS } from "@/shared/constants/mitmToolHosts.js";

const store = makeKv("antigravityDesktop");
const CONFIG = "desktop";
const START = "# >>> 9Router Antigravity Desktop >>>";
const END = "# <<< 9Router Antigravity Desktop <<<";
const BASH_PROFILES = [".bash_profile", ".bash_login", ".profile"];
const PROFILES = [...BASH_PROFILES, ".zlogin"];
const TOKEN_PATH = ".9router/antigravity-desktop.key";
const tokenFile = () => path.join(os.homedir(), TOKEN_PATH);
const digest = text => createHash("sha256").update(text).digest("hex");
const localPort = () => Number(process.env.PORT || UPDATER_CONFIG.appPort);
const desktopEndpoint = (port = localPort()) => `http://127.0.0.1:${port}/api/v1/antigravity-desktop`;
export const readDesktop = () => store.get(CONFIG);

export class DesktopConflict extends Error {}

async function inspect(file) {
  try { return await fs.lstat(file); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function installed() {
  const home = os.homedir();
  const locations = {
    darwin: ["/Applications/Antigravity.app", path.join(home, "Applications/Antigravity.app")],
    linux: ["/opt/Antigravity/antigravity", "/opt/antigravity/antigravity", "/usr/bin/antigravity", path.join(home, ".local/bin/antigravity")],
  };
  for (const file of locations[process.platform] || []) {
    const binary = process.platform === "darwin" ? path.join(file, "Contents/Resources/bin/language_server") : file;
    if (await inspect(binary)) return true;
  }
  return false;
}

export async function desktopMitmActive() {
  const hosts = await fs.readFile("/etc/hosts", "utf8");
  return hosts.split(/\r?\n/).some(line => line.split("#")[0].trim().toLowerCase().split(/\s+/).slice(1)
    .some(host => TOOL_HOSTS.antigravity.includes(host)));
}

async function loginProfile() {
  const shell = path.basename(process.env.SHELL || os.userInfo().shell || "");
  if (shell === "zsh" && (!process.env.ZDOTDIR || process.env.ZDOTDIR === os.homedir())) return ".zlogin";
  if (shell === "bash") {
    for (const name of BASH_PROFILES) if (await inspect(path.join(os.homedir(), name))) return name;
    return ".profile";
  }
  return null;
}

// Only Desktop's login-shell lookup receives these variables, never ordinary shell sessions.
function hook(port, healthId) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-f0-9]{32}$/.test(healthId)) throw new DesktopConflict("Invalid local connection. Check your 9Router port.");
  const base = desktopEndpoint(port);
  return `\n${START}
if [ "\${ANTIGRAVITY_RESOLVING_ENVIRONMENT:-}" = 1 ] && [ -z "\${CLOUD_CODE_URL:-}\${GOOGLE_GEMINI_BASE_URL:-}\${GEMINI_API_KEY:-}\${AGY_LLM_GATEWAY_URL:-}" ]; then
  if [ "$(command curl -q -fsS --noproxy '*' --max-time 3 '${base}/health' 2>/dev/null)" = '${healthId}' ] && IFS= read -r _nine_ag_key < "$HOME/${TOKEN_PATH}"; then
    export CLOUD_CODE_URL='${base}' GOOGLE_GEMINI_BASE_URL='${base}' GEMINI_API_KEY="$_nine_ag_key"
    export JETSKI_MCP_ENV_RESTORE_PREFIX=NINE_AG_PREVIOUS_ JETSKI_MCP_ENV_RESTORE_VARS=CLOUD_CODE_URL,GOOGLE_GEMINI_BASE_URL,GEMINI_API_KEY
  fi
  unset _nine_ag_key
fi
${END}\n`;
}

async function profileSnapshot(name) {
  if (!PROFILES.includes(name)) throw new DesktopConflict("Unsupported shell profile.");
  const file = path.join(os.homedir(), name);
  const stat = await inspect(file);
  if (!stat) return { file, text: "", mode: 0o600, exists: false };
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o022)) {
    throw new DesktopConflict(`~/${name} must be a regular file owned and writable only by you.`);
  }
  const bytes = await fs.readFile(file);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text).equals(bytes) || text.includes("\0")) throw new DesktopConflict(`Cannot safely edit ~/${name}.`);
  return { file, text, mode: stat.mode & 0o777, exists: true };
}

async function replaceProfile(before, text, removeEmpty) {
  const current = await profileSnapshot(path.basename(before.file));
  if (current.text !== before.text || current.exists !== before.exists || (before.exists && current.mode !== before.mode)) {
    throw new DesktopConflict("The login profile changed. Refresh before trying again.");
  }
  if (text === before.text) return;
  if (removeEmpty && !text) return fs.unlink(before.file);
  const temp = `${before.file}.9router-${randomBytes(8).toString("hex")}`;
  const handle = await fs.open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(text);
      await handle.chmod(before.mode);
      await handle.sync();
    } finally { await handle.close(); }
    await fs.rename(temp, before.file);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
}

function withoutHook(snapshot, config) {
  const { text } = snapshot;
  if (!text.includes(START) && !text.includes(END)) return text;
  const block = config && hook(config.port, config.healthId);
  if (block && text.includes(block)) {
    const rest = text.replace(block, "");
    if (!rest.includes(START) && !rest.includes(END)) return rest;
  }
  throw new DesktopConflict("The 9Router startup block has been edited. Check the login profile before retrying.");
}

async function readLocalKey(config) {
  const file = tokenFile();
  const dir = await inspect(path.dirname(file));
  if (!dir) return null;
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o022)) {
    throw new DesktopConflict("Check the owner and write permissions of ~/.9router before continuing.");
  }
  const stat = await inspect(file);
  if (!stat) return null;
  const owned = config && stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() && !(stat.mode & 0o077);
  const content = owned ? await fs.readFile(file, "utf8") : null;
  if (!content || digest(content.trim()) !== config.tokenHash) {
    throw new DesktopConflict("The Desktop key file is not managed by this configuration. Check ~/.9router/antigravity-desktop.key.");
  }
  return content;
}

async function writeLocalKey(file, content) {
  const handle = await fs.open(file, "wx", 0o600);
  try {
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally { await handle.close(); }
  } catch (error) {
    await fs.rm(file, { force: true });
    throw error;
  }
}

async function removeDesktop(file, existing) {
  if (existing) await fs.unlink(file);
  try {
    await store.remove(CONFIG);
  } catch (error) {
    if (existing) await writeLocalKey(file, existing);
    throw error;
  }
}

export async function desktopStatus(config) {
  const base = { installed: false, has9Router: false, canRestore: !!config, endpoint: desktopEndpoint() };
  if (!["darwin", "linux"].includes(process.platform)) return { ...base, problem: "Automatic setup supports Antigravity Desktop on macOS and Linux with zsh or bash." };
  base.installed = await installed();
  base.mitm = await desktopMitmActive();
  const profile = await loginProfile();
  base.profile = profile ? `~/${profile}` : null;
  if (!profile || (config && config.profile !== profile)) return { ...base, problem: "Use the default zsh or bash login profile. Restore any previous configuration first." };
  if (!base.installed) return base;
  if (!await inspect("/usr/bin/curl") && !await inspect("/usr/local/bin/curl")) return { ...base, problem: "Install curl to let Antigravity check that 9Router is running." };
  const snapshot = await profileSnapshot(profile);
  withoutHook(snapshot, config);
  const hasKey = !!(await readLocalKey(config));
  base.has9Router = !!config && !base.mitm && hasKey && config.port === localPort() && snapshot.text.includes(hook(config.port, config.healthId));
  return base;
}

// Serialize Apply and Restore, rejecting stale tabs instead of overwriting newer choices.
let pending = Promise.resolve();
export function changeDesktop(revision, selection) {
  const work = pending.then(async () => {
    const previous = await readDesktop();
    if ((previous?.revision ?? null) !== revision) throw new DesktopConflict("Settings changed. Refresh before trying again.");
    if (!selection && !previous) return;
    if (selection) {
      const status = await desktopStatus(previous);
      if (status.mitm || status.problem || !status.installed) throw new DesktopConflict(status.problem || "Check Desktop installation and turn off Antigravity MITM first.");
    }
    const profile = previous?.profile || await loginProfile();
    const snapshot = await profileSnapshot(profile);
    const original = withoutHook(snapshot, previous);
    const file = tokenFile();
    const existing = await readLocalKey(previous);
    const token = !existing && selection ? randomBytes(32).toString("hex") : null;
    const next = selection && {
      ...selection, profile, port: localPort(), created: previous?.created ?? !snapshot.exists,
      healthId: previous?.healthId || randomBytes(16).toString("hex"), tokenHash: token ? digest(token) : previous.tokenHash,
      revision: randomBytes(16).toString("hex"),
    };
    const keepBlock = next && previous?.port === next.port && original !== snapshot.text;
    const updated = keepBlock ? snapshot.text : next ? original + hook(next.port, next.healthId) : original;
    if (token) {
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeLocalKey(file, `${token}\n`);
    }
    try {
      await replaceProfile(snapshot, updated, previous?.created);
      try {
        if (next) await store.set(CONFIG, next);
        else await removeDesktop(file, existing);
      } catch (error) {
        if (snapshot.text !== updated) {
          const exists = !!updated || !previous?.created;
          await replaceProfile({ ...snapshot, text: updated, exists }, snapshot.text, !snapshot.exists);
        }
        throw error;
      }
    } catch (error) {
      if (token) await fs.rm(file, { force: true });
      throw error;
    }
  });
  pending = work.then(() => undefined, () => undefined);
  return work;
}
