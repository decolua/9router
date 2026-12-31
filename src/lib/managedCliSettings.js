import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { parseEnv } from "node:util";
import jsonc from "next/dist/compiled/comment-json/index.js";
import { parseTOML, parseYAML, stringifyTOML, stringifyYAML } from "confbox";
import { CLI_TOOLS } from "@/shared/constants/cliTools.js";
import { UPDATER_CONFIG } from "@/shared/constants/config.js";
import { CliFileConflict, inspect, snapshotCliFile, writeCliFiles } from "./cliSettingsFiles.js";

export const MANAGED_IDS = Object.values(CLI_TOOLS).filter(tool => tool.managedSettings).map(tool => tool.id);
const VIBE_KEY = "NINEROUTER_VIBE_API_KEY";
const AIDER_KEY = "AIDER_OPENAI_API_KEY";
const GOOSE_PROVIDER = "custom_9router";
const ZED_PROVIDER = "9Router";
const CURSOR = "cursor-cli";
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const json = value => JSON.stringify(value, null, 2) + "\n";
const conflict = message => { throw new CliFileConflict(message); };
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const changed = "Settings have changed outside 9Router. Check the files before retrying.";

function layout(id) {
  const home = os.homedir();
  const win = process.platform === "win32";
  const xdg = win ? process.env.APPDATA || path.join(home, "AppData", "Roaming") : process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  const goose = path.isAbsolute(process.env.GOOSE_PATH_ROOT || "") ? path.join(process.env.GOOSE_PATH_ROOT, "config")
    : win ? path.join(xdg, "Block", "goose", "config") : path.join(xdg, "goose");
  const specs = {
    "mistral-vibe": [process.env.VIBE_HOME || path.join(home, ".vibe"), "config.toml", ".env"],
    aider: [home, ".aider.conf.yml", ".aider/9router.env"],
    goose: [goose, "config.yaml", `custom_providers/${GOOSE_PROVIDER}.json`],
    zed: [path.join(xdg, win ? "Zed" : "zed"), "settings.json"],
    [CURSOR]: [path.join(home, ".cursor"), "cli-config.json"],
  };
  if (!Object.hasOwn(specs, id)) conflict("Unknown CLI tool.");
  const [dir, ...names] = specs[id];
  const base = path.resolve(dir);
  const root = base.startsWith(home + path.sep) ? home : base;
  return { root, files: names.map(name => path.join(base, name)), backup: path.join(base, `.9router-${id}.restore`) };
}

async function installed(id, file) {
  if (await inspect(file)) return true;
  if (id === "zed" && process.platform === "darwin" && await inspect("/Applications/Zed.app")) return true;
  const names = [CLI_TOOLS[id].defaultCommand];
  if (id === CURSOR) names.push("agent");
  const suffixes = process.platform === "win32" ? [".exe", ".cmd", ".ps1", ""] : [""];
  const dirs = [...(process.env.PATH || "").split(path.delimiter), path.join(os.homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  for (const dir of new Set(dirs.filter(dir => path.isAbsolute(dir)))) {
    for (const name of names) for (const suffix of suffixes) {
      const stat = await inspect(path.join(dir, name + suffix));
      if (stat?.isFile() || stat?.isSymbolicLink()) return true;
    }
  }
  return false;
}

function parse(text, parser) {
  if (!text?.trim()) return {};
  let value;
  try { value = parser(text); }
  catch { conflict("Cannot read this tool's configuration. Fix its syntax before applying."); }
  if (!object(value)) conflict("Expected a settings object. Existing files were not changed.");
  return value;
}

function section(doc, key) {
  if (!Object.hasOwn(doc, key)) doc[key] = {};
  if (!object(doc[key])) conflict(`Unexpected ${key} settings. Existing files were not changed.`);
  return doc[key];
}

function vibe(original, selection) {
  const config = parse(original, parseTOML);
  const aliases = new Set(selection.models.map(model => `9router/${model.id}`));
  if (![config.providers, config.models].every(list => list === undefined || Array.isArray(list))) {
    conflict("Vibe requires list-style providers and models for automatic setup.");
  }
  if (config.providers?.some(p => p.name === "9router" || p.api_key_env_var === VIBE_KEY) ||
      config.models?.some(m => m.provider === "9router" || aliases.has(m.alias))) conflict("A separate Vibe provider or alias already uses 9router.");
  const provider = { name: "9router", api_base: selection.baseUrl, api_key_env_var: VIBE_KEY, api_style: "openai", backend: "generic", emits_finish_reason: true };
  const models = selection.models.map(model => ({ name: model.id, alias: `9router/${model.id}`, provider: "9router", max_output_tokens: model.maxTokens }));
  const active = `9router/${selection.defaultModel}`;
  const line = `active_model = ${JSON.stringify(active)}`;
  const body = original || "";
  const head = Object.hasOwn(config, "active_model") ? body.replace(/^\s*active_model[ \t]*=.*$/m, () => line) : `${line}\n${body}`;
  const next = `${head}\n${stringifyTOML({ providers: [provider], models })}\n`;
  const result = parse(next, parseTOML);
  if (result.active_model !== active || result.providers?.at(-1)?.name !== provider.name || result.models?.length !== (config.models?.length || 0) + models.length) {
    conflict("Could not safely merge Vibe providers. Check config.toml.");
  }
  return next;
}

// Preserve comments and unrelated YAML scalars; never rewrite nested or ambiguous options.
function yamlOptions(original, values) {
  const config = parse(original, parseYAML);
  let text = original || "";
  if (text.trim() === "{}") text = "";
  for (const [key, value] of Object.entries(values)) {
    const line = stringifyYAML({ [key]: value }, { forceQuotes: true, lineWidth: -1 }).trim();
    if (Object.hasOwn(config, key)) {
      if (typeof config[key] !== "string" || /[\r\n]/.test(config[key])) conflict(`Cannot replace a complex ${key} setting.`);
      text = text.replace(new RegExp(`^${key}[ \\t]*:.*$`, "m"), () => line);
    } else text += `\n${line}\n`;
  }
  const result = parse(text, parseYAML);
  if (Object.entries(values).some(([key, value]) => result[key] !== value)) conflict("Could not safely merge YAML settings.");
  return text;
}

function zed(original, selection) {
  const settings = parse(original, jsonc.parse);
  const providers = section(section(settings, "language_models"), "openai_compatible");
  if (Object.hasOwn(providers, ZED_PROVIDER)) conflict("A 9Router provider already exists in Zed. Rename it before applying.");
  providers[ZED_PROVIDER] = {
    api_url: selection.baseUrl,
    available_models: selection.models.map(model => ({
      name: model.id, display_name: model.id, max_tokens: model.contextWindow,
      capabilities: { images: model.input.includes("image"), chat_completions: true },
    })),
  };
  section(settings, "agent").default_model = { provider: ZED_PROVIDER, model: selection.defaultModel };
  return jsonc.stringify(settings, null, 2) + "\n";
}

function render(id, originals, files, selection) {
  const [main, extra] = originals;
  if (id === CURSOR) {
    const config = parse(main, JSON.parse);
    section(config, "network").useHttp1ForAgent = true;
    return [json(config)];
  }
  if (id === "zed") return [zed(main, selection)];
  if (id === "goose") {
    if (extra !== null) conflict("The Goose custom_9router provider already exists and is not managed by this card.");
    const provider = {
      name: GOOSE_PROVIDER, engine: "openai", display_name: "9Router", api_key_env: "CUSTOM_9ROUTER_API_KEY",
      base_url: selection.baseUrl, dynamic_models: false, requires_auth: true, supports_streaming: true,
      models: selection.models.map(model => ({ name: model.id, context_limit: model.contextWindow })),
    };
    return [yamlOptions(main, { GOOSE_PROVIDER, GOOSE_MODEL: selection.defaultModel }), json(provider)];
  }
  if (id === "aider") {
    if (extra !== null) conflict("A separate Aider 9router.env already exists.");
    const cfg = parse(main, parseYAML);
    if (cfg["openai-api-key"] || cfg["env-file"]) conflict("Aider already has a key or environment file. Remove the conflict before applying.");
    const options = { "openai-api-base": selection.baseUrl, model: `openai/${selection.defaultModel}`, "env-file": files[1].file };
    return [yamlOptions(main, options), `${AIDER_KEY}=${selection.apiKey}\n`];
  }
  if (id !== "mistral-vibe") conflict("Unknown tool.");
  if (Object.hasOwn(parseEnv(extra || ""), VIBE_KEY)) conflict("The Vibe key variable is already in use.");
  const env = `${extra || ""}\n${VIBE_KEY}=${selection.apiKey}\n`;
  if (parseEnv(env)[VIBE_KEY] !== selection.apiKey) conflict("Check your Vibe .env file.");
  return [vibe(main, selection), env];
}

export function cursorCliEndpoint() {
  const port = Number(process.env.PORT || UPDATER_CONFIG.appPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) conflict("Invalid local port.");
  return `http://127.0.0.1:${port}/api/v1/cursor-cli`;
}

function cursorCommand() {
  const endpoint = cursorCliEndpoint();
  return process.platform === "win32" ? `$env:CURSOR_API_ENDPOINT='${endpoint}'; cursor-agent` : `CURSOR_API_ENDPOINT=${endpoint} cursor-agent`;
}

async function readState(id) {
  const spec = layout(id);
  const [backup, ...files] = await Promise.all([spec.backup, ...spec.files].map(file => snapshotCliFile(spec.root, file)));
  if (backup.text !== null && process.platform !== "win32" && (backup.mode & 0o077)) conflict("The restore file must be private. Check its permissions.");
  const record = backup.text === null ? null : parse(backup.text, JSON.parse);
  if (record && (record.id !== id || record.version !== 1 || !Array.isArray(record.originals) || record.originals.length !== files.length ||
      !record.originals.every(value => value === null || typeof value === "string") || !Array.isArray(record.models) ||
      !Array.isArray(record.modes) || record.modes.length !== files.length ||
      record.modes.some(mode => !Number.isInteger(mode) || mode < 0 || mode > 0o777 || (process.platform !== "win32" && (mode & 0o022))))) conflict("Unexpected restore file format. No settings changed.");
  const valid = !!record && record.applied === hash(files.map(file => file.text));
  const apiKey = valid && !CLI_TOOLS[id].nativeKey ? parseEnv(files[1].text)[id === "aider" ? AIDER_KEY : VIBE_KEY] : null;
  return {
    files, backup, record, apiKey, baseUrl: record?.baseUrl,
    revision: hash([backup, files]), installed: !!record || await installed(id, files[0].file), has9Router: valid,
  };
}

export async function managedOverview(id) {
  const { installed, has9Router } = await readState(id);
  return Response.json({ installed, has9Router });
}

export async function managedStatus(id) {
  const state = await readState(id);
  const { record, revision, installed, has9Router, baseUrl, apiKey } = state;
  if (record && !has9Router) conflict(changed);
  return {
    installed, has9Router, revision, canRestore: !!record, apiKey, baseUrl,
    command: id === CURSOR ? cursorCommand() : undefined,
    config: { model: record?.defaultModel, models: record?.models || [] },
  };
}

export async function cursorRelayEnabled() {
  return (await readState(CURSOR)).has9Router;
}

let pending = Promise.resolve();
export function changeManaged(id, revision, select) {
  const work = pending.then(async () => {
    const state = await readState(id);
    const { files, backup, record } = state;
    if (state.revision !== revision || (record && !state.has9Router)) conflict(changed);
    if (!select && !record) return;
    if (select && !state.installed) conflict("Install the tool or start it once, then refresh.");
    const originals = record?.originals || files.map(file => file.text);
    const selection = select ? await select(state) : null;
    const next = selection ? render(id, originals, files, selection) : originals;
    const modes = record?.modes || files.map(file => file.mode);
    const changes = files.map((file, i) => ({ ...file, next: next[i], nextMode: selection ? 0o600 : modes[i] }));
    const restore = selection ? {
      version: 1, id, originals, modes, applied: hash(next), baseUrl: selection.baseUrl, defaultModel: selection.defaultModel,
      models: (selection.models || []).map(({ id, contextWindow, maxTokens, input, reasoningEfforts }) => ({
        id, contextWindow, maxOutput: maxTokens, vision: input.includes("image"), reasoning: !!reasoningEfforts,
        thinking_levels: reasoningEfforts ? Object.keys(reasoningEfforts) : null,
      })),
    } : null;
    const save = { ...backup, next: restore ? json(restore) : null, nextMode: 0o600 };
    await writeCliFiles(selection ? [save, ...changes.reverse()] : [...changes, save]);
  });
  pending = work.catch(() => undefined);
  return work;
}
