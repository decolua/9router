#!/usr/bin/env node
/**
 * Sync registry model lists with models.dev.
 *
 * WHY: the provider registry hard-codes its `models` array, so every new
 * upstream release needs a hand edit and the catalogue silently rots. models.dev
 * publishes the same catalogue daily, so this script diff-checks every registry
 * provider against it and appends whatever is missing.
 *
 * Rules:
 *   - additive only. Dropping an id that still works upstream is worse than
 *     carrying one stale entry, and pricing/limits are left untouched.
 *   - `--check` reports the drift and exits 1 (CI/hook friendly).
 *   - `--write` edits the registry files, then the caller runs `node --check`.
 *
 * Usage:
 *   node scripts/syncProviderModels.mjs [--check|--write] [--json <path>]
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const REGISTRY_DIR = path.join(ROOT, "open-sse/providers/registry");
const CACHE_PATH = path.join(ROOT, ".cache/models-dev.json");
const MODELS_DEV_URL = "https://models.dev/api.json";

// Registry ids that do not match their models.dev slug.
const ALIASES = {
  glm: "zai",
  "glm-cn": "zhipuai",
  claude: "anthropic",
  gemini: "google",
  kimi: "moonshotai",
  "kimi-cn": "moonshotai-cn",
  qwen: "alibaba",
  "qwen-cn": "alibaba-cn",
  zhipu: "zhipuai",
  hunyuan: "tencent",
  doubao: "volcengine",
  "cloudflare-ai": "cloudflare-workers-ai",
  // Web-cookie providers expose the same frontier models as the vendor's own
  // site, so they track the vendor catalog instead of the (id-based) lookup.
  // Providers whose ids are a private dialect are intentionally absent:
  // perplexity-web (pplx-*), notion-web, yuanbao-web, muse-web, uc-web, arena-ai.
  "chatgpt-web": "openai",
  "claude-web": "anthropic",
  "gemini-web": "google",
  "grok-web": "xai",
  "kimi-web": "moonshotai",
  "deepseek-web": "deepseek",
  "zai-web": "zai",
  "copilot-web": "github-copilot",
};

// Display-only ids that models.dev publishes differently.
const SKIP_IDS = new Set(["opencode-go"]);

// models.dev lists every modality, including embeddings, TTS, rerankers and
// content-safety classifiers. Only chat-shaped ids belong in a provider's model
// picker, so the obvious non-chat families are filtered out here.
const NON_CHAT = /(?:^|[-/_])(embed|embedding|embeddings|rerank|reranker|whisper|asr|tts|vits|voicechat|studiovoice|magpie|moderation|guard|safety|detector|segmentation|ocr|clip|diffusion|flux|stablediffusion)(?:[-/_]|$)|(?:-|_)(?:tts|asr|embedding|embed|rerank)$/i;

function titleize(id) {
  return id
    .split(/[-_/]/)
    .filter(Boolean)
    .map((part) => (/^[a-z]/.test(part) ? part[0].toUpperCase() + part.slice(1) : part))
    .join(" ");
}

async function loadCatalog() {
  if (fs.existsSync(CACHE_PATH)) {
    const ageMs = Date.now() - fs.statSync(CACHE_PATH).mtimeMs;
    if (ageMs < 6 * 60 * 60 * 1000) return JSON.parse(fs.readFileSync(CACHE_PATH, "utf8"));
  }
  const res = await fetch(MODELS_DEV_URL);
  if (!res.ok) throw new Error(`models.dev responded ${res.status}`);
  const json = await res.json();
  fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
  fs.writeFileSync(CACHE_PATH, JSON.stringify(json));
  return json;
}

function registryIds() {
  return fs
    .readdirSync(REGISTRY_DIR)
    .filter((f) => f.endsWith(".js"))
    .map((f) => f.replace(/\.js$/, ""));
}

function declaredModels(source) {
  const ids = new Set();
  const re = /\{\s*id:\s*["']([^"']+)["']/g;
  let m;
  while ((m = re.exec(source))) ids.add(m[1]);
  return ids;
}

function insertModels(source, additions) {
  const arrayStart = source.indexOf("models: [");
  if (arrayStart === -1) return null;
  // Find the closing bracket of the models array (first line starting with "  ],").
  const closeRe = /\n(\s*)\],/g;
  closeRe.lastIndex = arrayStart;
  const close = closeRe.exec(source);
  if (!close) return null;
  const indent = `${close[1]}  `;
  const block = additions
    .map((entry) => `${indent}{ id: "${entry.id}", name: "${entry.name}" },`)
    .join("\n");
  const insertAt = source.lastIndexOf("\n", close.index);
  const head = source.slice(0, insertAt);
  const tail = source.slice(insertAt);
  const needsComma = !/,\s*$/.test(head);
  return `${head}${needsComma ? "," : ""}\n${block}${tail}`;
}

const args = process.argv.slice(2);
const write = args.includes("--write");
const jsonOut = args.includes("--json") ? args[args.indexOf("--json") + 1] : null;
const onlyArg = args.includes("--providers") ? args[args.indexOf("--providers") + 1] : null;
const only = onlyArg ? new Set(onlyArg.split(",").map((s) => s.trim())) : null;
// Web-cookie sites do not expose dated snapshots (`gpt-4o-2024-08-06`) or
// internal A/B aliases (`*-healthcare`, `gpt-daybreak-*`); adding them would
// clutter pickers with ids the site UI never shows.
const WEB_NOISE = /-\d{4}-\d{2}-\d{2}$|-\d{8}$|-\d{4}(?:-|$)|-healthcare$|^gpt-daybreak-|-latest$/;

const catalog = await loadCatalog();
const report = [];

for (const id of registryIds()) {
  if (SKIP_IDS.has(id)) continue;
  if (only && !only.has(id)) continue;
  const key = ALIASES[id] || id;
  const entry = catalog[key];
  if (!entry || !entry.models) continue;
  const file = path.join(REGISTRY_DIR, `${id}.js`);
  const source = fs.readFileSync(file, "utf8");
  const have = declaredModels(source);
  const missing = Object.entries(entry.models)
    .map(([modelId, model]) => ({ id: modelId, name: model?.name || titleize(modelId) }))
    .filter((model) => !have.has(model.id) && !NON_CHAT.test(model.id))
    .filter((model) => !(/-web$/.test(id) && WEB_NOISE.test(model.id)));
  if (!missing.length) continue;
  report.push({ provider: id, catalogKey: key, missing });
  if (write) {
    const next = insertModels(source, missing);
    if (!next) {
      console.error(`[skip] ${id}: could not locate the models array`);
      continue;
    }
    fs.writeFileSync(file, next);
  }
}

const totalMissing = report.reduce((sum, row) => sum + row.missing.length, 0);
for (const row of report) {
  console.log(`${row.provider} (${row.catalogKey}): +${row.missing.length}`);
  if (!write) console.log(`  ${row.missing.map((m) => m.id).join(", ")}`);
}
console.log(
  `\n${write ? "appended" : "drift"}: ${totalMissing} models across ${report.length} providers`
);

if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(report, null, 2));
if (!write && totalMissing > 0) process.exitCode = 1;
