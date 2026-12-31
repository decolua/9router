import { inspect, snapshotCliFile, writeCliFiles, CliFileConflict as HarnessConflict } from "./cliSettingsFiles.js";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { parseEnv } from "node:util";
import { parseYAML, stringifyYAML } from "confbox";

const PROFILES = ["web", "headless"];
const PATCH = "cordis.patch.yml";
const PROVIDER = "nine-router";
const ROW = `llm-pi-ai-${PROVIDER}`;
const DEFAULT_ROW = "agent-default-model";
const KEY_NAME = "NINEROUTER_HARNESS_API_KEY";
const START = "# >>> 9Router DeepSeek Harness";
const END = "# <<< 9Router DeepSeek Harness";
const MAX_BYTES = 16 * 1024 * 1024;
const hash = text => createHash("sha256").update(text).digest("hex");
const home = () => path.resolve(process.env.DSH_HOME || path.join(os.homedir(), ".dsh"));
const conflict = "Harness settings changed. Refresh before trying again.";

export { HarnessConflict };

export async function harnessInstalled() {
  if (await inspect(path.join(home(), "profiles"))) return true;
  const names = process.platform === "win32" ? ["dsh.cmd", "dsh.exe", "dsh.ps1"] : ["dsh"];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    for (const name of names) if (await inspect(path.join(dir, name))) return true;
  }
  return false;
}

// Only replace our exact block; retain every byte outside it, including comments and line endings.
function splitBlock(snapshot) {
  const text = snapshot.text ?? "";
  const start = text.indexOf(`\n${START} `);
  const end = text.indexOf(`\n${END}\n`);
  if (!text.includes(START) && !text.includes(END)) return { ...snapshot, original: snapshot.text };
  const invalid = new HarnessConflict("The 9Router block was edited outside 9Router. Check your Harness profiles and .env before retrying.");
  if (start < 0 || end <= start) throw invalid;
  const offset = text.indexOf("\n", start + 1);
  const [kind, digest] = text.slice(start + START.length + 2, offset).split(" ");
  const content = text.slice(offset + 1, end);
  if (!["new", "append", "empty"].includes(kind) || hash(`${kind}\n${content}`) !== digest) throw invalid;
  const prefix = text.slice(0, start);
  const suffix = text.slice(end + END.length + 2);
  const hasRows = kind === "empty" && /^\s*-/m.test(prefix + suffix);
  const rest = prefix + (kind === "empty" && !hasRows ? "[]" : "") + suffix;
  if (rest.includes(START) || rest.includes(END)) throw invalid;
  return { ...snapshot, original: !rest && kind === "new" ? null : rest, content };
}

function withBlock(file, content, yaml) {
  const text = file.original ?? "";
  const empty = yaml && /^\[\](?=[ \t]*(?:#.*)?\r?$)/m.exec(text);
  const kind = empty ? "empty" : file.original === null ? "new" : "append";
  const block = `\n${START} ${kind} ${hash(`${kind}\n${content}`)}\n${content}\n${END}\n`;
  const result = empty ? text.slice(0, empty.index) + block + text.slice(empty.index + 2) : text + block;
  if (Buffer.byteLength(result) > MAX_BYTES) throw new HarnessConflict("Too many models for this profile. Select fewer models.");
  return result;
}

function rows(text) {
  if (!text?.trim()) return [];
  let data;
  try { data = parseYAML(text); }
  catch { throw new HarnessConflict("Cannot safely read this Harness YAML. Check the patch format and custom tags."); }
  if (!Array.isArray(data) || data.some(row => !row || typeof row !== "object" || Array.isArray(row))) {
    throw new HarnessConflict("Harness patches must be YAML lists. Existing settings were not changed.");
  }
  return data;
}

function checkConflicts(text, shared = false) {
  for (const item of rows(text)) {
    if (shared && (item.id === DEFAULT_ROW || item.name === "@deepseek-ai/dsh-agent-default-model") && item.config) {
      throw new HarnessConflict("The shared Harness patch overrides the default model. Resolve it before applying.");
    }
    for (const row of [item, ...(Array.isArray(item.insert) ? item.insert : [])]) {
      if (row?.id === ROW || row?.config?.provider === PROVIDER || Object.hasOwn(row?.config?.providers || {}, PROVIDER) || row?.config?.apiKeyEnv === KEY_NAME) {
        throw new HarnessConflict("A separate nine-router configuration already exists. It was not overwritten.");
      }
    }
  }
}

export async function readHarness() {
  const files = [".env", ...PROFILES.map(name => path.join("profiles", name, PATCH)), PATCH];
  const snapshots = await Promise.all(files.map(file => snapshotCliFile(home(), path.join(home(), file))));
  const revision = hash(JSON.stringify(snapshots));
  const shared = snapshots.pop();
  const [env, ...profiles] = snapshots.map(splitBlock);
  const configured = profiles.filter(file => file.content);
  if (configured.some(file => file.content !== configured[0].content)) {
    throw new HarnessConflict("Web and Headless have conflicting 9Router settings. Check both profiles.");
  }
  const [provider, selection] = rows(configured[0]?.content);
  const config = provider?.insert?.[0]?.config;
  if (configured.length && (config?.provider !== PROVIDER || config.apiKeyEnv !== KEY_NAME || !Array.isArray(config.models) || selection?.config?.provider !== PROVIDER)) {
    throw new HarnessConflict("Unexpected 9Router profile format. No settings were changed.");
  }
  const apiKey = env.content ? parseEnv(env.content)[KEY_NAME] : null;
  if (env.content && !apiKey) throw new HarnessConflict("The Harness key entry was changed outside 9Router.");
  return {
    env, profiles, shared, revision, apiKey, baseUrl: config?.baseURL,
    models: config?.models || [], defaultModel: selection?.config?.model,
    canRestore: !!(configured.length || env.content),
    has9Router: configured.length === PROFILES.length && !!apiKey,
  };
}

function profileContent({ models, defaultModel, baseUrl }) {
  const config = {
    provider: PROVIDER, displayName: "9Router", api: "openai-completions", baseURL: baseUrl,
    apiKeyEnv: KEY_NAME, models,
  };
  return stringifyYAML([
    { insert: [{ id: ROW, name: "@deepseek-ai/dsh-llm-pi-ai/provider", config }] },
    { id: DEFAULT_ROW, config: { provider: PROVIDER, model: defaultModel } },
  ], { noRefs: true, lineWidth: -1, forceQuotes: true }).trimEnd();
}

function plan(state, selection) {
  const files = [state.env, ...state.profiles];
  if (!selection) {
    for (const file of state.profiles) if (file.content) rows(file.original);
    return files.reverse().map(file => ({ ...file, next: file.original }));
  }
  checkConflicts(state.shared.text, true);
  const { apiKey } = selection;
  const env = state.env;
  if (Object.hasOwn(parseEnv(env.original || ""), KEY_NAME) || Object.hasOwn(process.env, KEY_NAME)) {
    throw new HarnessConflict("An existing Harness environment variable conflicts with the 9Router key.");
  }
  const next = withBlock(env, `${KEY_NAME}=${apiKey}`, false);
  if (parseEnv(next)[KEY_NAME] !== apiKey) throw new HarnessConflict("Cannot safely update the Harness .env file.");
  const patch = profileContent(selection);
  const profiles = state.profiles.map(file => {
    checkConflicts(file.original);
    const text = withBlock(file, patch, true);
    const applied = rows(text);
    if (applied.at(-2)?.insert?.[0]?.id !== ROW || applied.at(-1)?.config?.model !== selection.defaultModel) {
      throw new HarnessConflict("Cannot safely append to this profile. Use a block-style YAML list.");
    }
    return { ...file, next: text };
  });
  return [{ ...env, next, nextMode: 0o600 }, ...profiles];
}

// Serialize profile changes, and roll back only files that still match our write.
let pending = Promise.resolve();
export function updateHarness(revision, select) {
  const work = pending.then(async () => {
    const state = await readHarness();
    if (revision !== state.revision) throw new HarnessConflict(conflict);
    const selection = select ? await select(state) : null;
    const changes = plan(state, selection);
    await writeCliFiles(changes);
  });
  pending = work.catch(() => undefined);
  return work;
}
