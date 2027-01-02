// Optional GitHub-fetched prompt updates for caveman and ponytail.
// Stored under <DATA_DIR>/prompts/<kind>.json; compacts SKILL.md by default.
import fs from "node:fs";
import path from "node:path";
import { getWritableDataDir } from "../utils/writableDataDir.js";
import { CAVEMAN_LEVELS, CAVEMAN_PROMPTS } from "./cavemanPrompts.js";
import { PONYTAIL_LEVELS, PONYTAIL_PROMPTS } from "./ponytailPrompt.js";

const PROMPT_SOURCES = {
  caveman: {
    repo: "JuliusBrussee/caveman",
    label: "Caveman",
    files: {
      caveman: "skills/caveman/SKILL.md",
      ultracave: "skills/ultracave/SKILL.md",
      megacave: "skills/megacave/SKILL.md",
    },
    bundled: CAVEMAN_PROMPTS,
  },
  ponytail: {
    repo: "DietrichGebert/ponytail",
    label: "Ponytail",
    files: {
      ponytail: "skills/ponytail/SKILL.md",
    },
    bundled: PONYTAIL_PROMPTS,
  },
};

const FETCH_TIMEOUT_MS = 10000;
const MAX_SKILL_BYTES = 64 * 1024;
const CACHE_TTL_MS = 30000;
const BUNDLED_TARGETS = {
  caveman: "open-sse/rtk/cavemanPrompts.js",
  ponytail: "open-sse/rtk/ponytailPrompt.js",
};
const BUNDLED_VERSION = {
  caveman: "2178ed6495c3c0ecd7d037e60acf3b1d0c554b97",
  ponytail: "df9e89941d50419fd5bcf1de41e28097f1db49b2",
};
const LEVEL_KEYS = {
  caveman: Object.values(CAVEMAN_LEVELS),
  ponytail: Object.values(PONYTAIL_LEVELS),
};

const memCache = new Map();

function assertKind(kind) {
  if (!PROMPT_SOURCES[kind]) throw new Error(`Unknown prompt source: ${kind}`);
  return PROMPT_SOURCES[kind];
}

function getStorePath(kind) {
  return path.join(getWritableDataDir(), "prompts", `${kind}.json`);
}

function getCacheKey(kind) {
  return getStorePath(kind);
}

function stripFrontmatter(markdown) {
  if (typeof markdown !== "string") return "";
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, "").trim();
}

function compactSkillMarkdown(markdown) {
  const body = stripFrontmatter(markdown);
  if (!body) return "";
  // Drop sections that only apply to slash-command skill hosts or repeat rules.
  const kept = body
    .split(/\n(?=## )/)
    .filter((section) => !/^## (Why|Persistence|Levels|Pre-send check)\b/i.test(section))
    .join("\n");
  return kept
    .replace(/^#{1,6}\s+.*$/gm, "")
    .replace(/^\|.*\|$/gm, "")
    .replace(/\r?\n\s*\r?\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/^\s+|\s+$/gm, "")
    .replace(/\n+/g, " ")
    .trim();
}

function buildOverridesFromSkills(kind, rawFiles) {
  if (kind === "caveman") {
    const base = compactSkillMarkdown(rawFiles.caveman);
    const ultra = compactSkillMarkdown(rawFiles.ultracave);
    const mega = compactSkillMarkdown(rawFiles.megacave);
    if (!base) throw new Error("Upstream caveman SKILL.md is empty");
    return {
      [CAVEMAN_LEVELS.LITE]: `${base} Intensity (lite): keep grammar and full sentences; drop filler, hedging, and pleasantries.`,
      [CAVEMAN_LEVELS.FULL]: base,
      [CAVEMAN_LEVELS.ULTRA]: ultra ? `${ultra} No invented abbreviations.` : base,
      [CAVEMAN_LEVELS.WENYAN_LITE]: mega
        ? `${mega} Intensity (wenyan-lite): semi-classical register; keep grammar structure. No invented abbreviations; preserve language except classical Chinese.`
        : base,
      [CAVEMAN_LEVELS.WENYAN]: mega
        ? `${mega} No invented abbreviations; preserve language except classical Chinese.`
        : base,
      [CAVEMAN_LEVELS.WENYAN_ULTRA]: mega
        ? `${mega} Intensity (wenyan-ultra): each fact once, one classical particle per relation. No invented abbreviations; preserve language except classical Chinese.`
        : base,
    };
  }
  const base = compactSkillMarkdown(rawFiles.ponytail);
  if (!base) throw new Error("Upstream ponytail SKILL.md is empty");
  return {
    [PONYTAIL_LEVELS.LITE]: `${base} Level (lite): build what was asked; name the smaller option in one line and let the user pick.`,
    [PONYTAIL_LEVELS.FULL]: `${base} Level (full): follow these rules.`,
    [PONYTAIL_LEVELS.ULTRA]: `${base} Level (ultra): also question the request; push back before building on any unjustified scope.`,
  };
}

function validateRecord(kind, data) {
  if (!data || typeof data !== "object" || !data.prompts || typeof data.prompts !== "object") return null;
  for (const key of LEVEL_KEYS[kind]) {
    if (typeof data.prompts[key] !== "string" || !data.prompts[key].trim()) return null;
  }
  return {
    repo: PROMPT_SOURCES[kind].repo,
    sha: typeof data.sha === "string" ? data.sha : null,
    date: typeof data.date === "string" ? data.date : null,
    installedAt: typeof data.installedAt === "string" ? data.installedAt : null,
    prompts: data.prompts,
  };
}

function readInstalled(kind, useCache = true) {
  const now = Date.now();
  const key = getCacheKey(kind);
  if (useCache) {
    const cached = memCache.get(key);
    if (cached && now - cached.at < CACHE_TTL_MS) return cached.record;
  }
  const raw = readJsonSafe(key);
  const record = validateRecord(kind, raw);
  memCache.set(key, { at: now, record });
  return record;
}

export function clearPromptCache(kind) {
  if (kind) memCache.delete(getCacheKey(kind));
  else memCache.clear();
}

export function getPromptText(kind, level) {
  const src = assertKind(kind);
  const installed = readInstalled(kind);
  return installed?.prompts?.[level] || src.bundled[level];
}

export function getPromptStatus(kind) {
  const src = assertKind(kind);
  const installed = readInstalled(kind, false);
  return {
    kind,
    repo: src.repo,
    source: installed ? "github" : "bundled",
    installedSha: installed?.sha || BUNDLED_VERSION[kind] || null,
    installedDate: installed?.date || null,
    installedAt: installed?.installedAt || null,
    bundledSha: BUNDLED_VERSION[kind] || null,
  };
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function fetchHeaders(accept) {
  return accept ? { Accept: accept, "User-Agent": "9router" } : { "User-Agent": "9router" };
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: fetchHeaders("application/vnd.github+json"),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status} for ${url}`);
  return res.json();
}

async function fetchText(url) {
  const res = await fetch(url, {
    headers: fetchHeaders(),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GitHub fetch ${res.status} for ${url}`);
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > MAX_SKILL_BYTES) {
    throw new Error(`Upstream file exceeds ${MAX_SKILL_BYTES} bytes: ${url}`);
  }
  return text;
}

async function fetchLatestCommit(kind) {
  const src = assertKind(kind);
  const paths = Object.values(src.files);
  const results = await Promise.all(
    paths.map(async (filePath) => {
      const commits = await fetchJson(
        `https://api.github.com/repos/${src.repo}/commits?path=${encodeURIComponent(filePath)}&per_page=1`
      );
      return Array.isArray(commits) ? commits[0] : null;
    })
  );
  const candidates = results
    .filter((head) => head?.sha && /^[0-9a-f]{7,40}$/i.test(head.sha))
    .map((head) => ({
      sha: head.sha,
      date: head.commit?.committer?.date || head.commit?.author?.date || null,
    }))
    .sort((a, b) => Date.parse(b.date || 0) - Date.parse(a.date || 0));
  if (!candidates.length) {
    throw new Error(`Could not resolve latest commit for ${src.repo}`);
  }
  return candidates[0];
}

export async function checkPromptUpdate(kind) {
  const status = getPromptStatus(kind);
  const latest = await fetchLatestCommit(kind);
  return {
    ...status,
    latestSha: latest.sha,
    latestDate: latest.date,
    hasUpdate: status.installedSha !== latest.sha,
  };
}

function serializePromptsModule(kind, prompts, sha, date) {
  if (kind === "caveman") {
    return [
      "// Caveman intensity-level prompts injected into system message to reduce output tokens.",
      `// Synced from https://github.com/JuliusBrussee/caveman (${sha.slice(0, 7)}${date ? `, ${date.slice(0, 10)}` : ""}).`,
      "",
      "export const CAVEMAN_LEVELS = {",
      '  LITE: "lite",',
      '  FULL: "full",',
      '  ULTRA: "ultra",',
      '  WENYAN_LITE: "wenyan-lite",',
      '  WENYAN: "wenyan",',
      '  WENYAN_ULTRA: "wenyan-ultra",',
      "};",
      "",
      "export const CAVEMAN_PROMPTS = {",
      `  [CAVEMAN_LEVELS.LITE]: ${JSON.stringify(prompts.lite)},`,
      `  [CAVEMAN_LEVELS.FULL]: ${JSON.stringify(prompts.full)},`,
      `  [CAVEMAN_LEVELS.ULTRA]: ${JSON.stringify(prompts.ultra)},`,
      `  [CAVEMAN_LEVELS.WENYAN_LITE]: ${JSON.stringify(prompts["wenyan-lite"])},`,
      `  [CAVEMAN_LEVELS.WENYAN]: ${JSON.stringify(prompts.wenyan)},`,
      `  [CAVEMAN_LEVELS.WENYAN_ULTRA]: ${JSON.stringify(prompts["wenyan-ultra"])},`,
      "};",
      "",
    ].join("\n");
  }
  return [
    "// Ponytail intensity-level prompts injected into system message to bias toward minimal code.",
    `// Synced from https://github.com/DietrichGebert/ponytail (${sha.slice(0, 7)}${date ? `, ${date.slice(0, 10)}` : ""}).`,
    "",
    "export const PONYTAIL_LEVELS = {",
    '  LITE: "lite",',
    '  FULL: "full",',
    '  ULTRA: "ultra",',
    "};",
    "",
    "export const PONYTAIL_PROMPTS = {",
    `  [PONYTAIL_LEVELS.LITE]: ${JSON.stringify(prompts.lite)},`,
    `  [PONYTAIL_LEVELS.FULL]: ${JSON.stringify(prompts.full)},`,
    `  [PONYTAIL_LEVELS.ULTRA]: ${JSON.stringify(prompts.ultra)},`,
    "};",
    "",
  ].join("\n");
}

function tryUpdateBundledFile(kind, prompts, sha, date) {
  const rel = BUNDLED_TARGETS[kind];
  if (!rel) return false;
  const target = path.resolve(process.cwd(), rel);
  // Only overwrite when running directly from a source checkout containing the module.
  if (!fs.existsSync(target)) return false;
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, serializePromptsModule(kind, prompts, sha, date), "utf8");
  fs.renameSync(tmp, target);
  return true;
}

export async function installLatestPrompt(kind) {
  const src = assertKind(kind);
  const latest = await fetchLatestCommit(kind);
  const rawFiles = {};
  for (const [name, filePath] of Object.entries(src.files)) {
    // Pin fetches to the resolved commit SHA so all files come from one snapshot.
    rawFiles[name] = await fetchText(`https://raw.githubusercontent.com/${src.repo}/${latest.sha}/${filePath}`);
  }
  const prompts = buildOverridesFromSkills(kind, rawFiles);
  const record = validateRecord(kind, {
    sha: latest.sha,
    date: latest.date,
    installedAt: new Date().toISOString(),
    prompts,
  });
  if (!record) throw new Error(`Generated ${kind} prompts failed validation`);

  const target = getStorePath(kind);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2), "utf8");
  fs.renameSync(tmp, target);
  let bundledUpdated = false;
  try {
    bundledUpdated = tryUpdateBundledFile(kind, prompts, latest.sha, latest.date);
  } catch {
    // Read-only or packaged runtime; keep the DATA_DIR copy active.
  }
  clearPromptCache(kind);
  return {
    ...getPromptStatus(kind),
    latestSha: latest.sha,
    latestDate: latest.date,
    hasUpdate: false,
    bundledUpdated,
  };
}

export function resetPromptToBundled(kind) {
  assertKind(kind);
  const target = getStorePath(kind);
  if (fs.existsSync(target)) fs.unlinkSync(target);
  clearPromptCache(kind);
  return getPromptStatus(kind);
}

export function listPromptStatuses() {
  return Object.keys(PROMPT_SOURCES).map(getPromptStatus);
}
