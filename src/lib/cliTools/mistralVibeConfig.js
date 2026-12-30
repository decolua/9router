// Pure config helpers for the Mistral Vibe Code CLI integration.
// Vibe reads `~/.vibe/config.toml` ([[providers]] / [[models]] arrays of tables,
// active_model) and loads `~/.vibe/.env` on startup. The 9router API key never
// goes into config.toml: the provider entry names an env var and the key is
// written to .env (owner-only). Kept free of fs/Next imports so it can be unit
// tested directly.

export const VIBE_PROVIDER_NAME = "9router";
export const VIBE_API_KEY_ENV_VAR = "NINEROUTER_API_KEY";
export const VIBE_DEFAULT_MAX_CONTEXT_LENGTH = 128000;
const MAX_CONTEXT_LIMIT = 10_000_000;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// TOML also allows the sub-table spelling ([providers.openai]); fold every
// shape into the array-of-tables form Vibe documents, without losing entries.
const toArray = (value) => {
  if (Array.isArray(value)) return value.filter(isPlainObject);
  if (isPlainObject(value)) {
    // In the sub-table spelling the key is the provider name.
    return Object.entries(value)
      .filter(([, v]) => isPlainObject(v))
      .map(([k, v]) => ({ name: k, ...v }));
  }
  return [];
};

export const normalizeVibeBaseUrl = (baseUrl) => {
  const trimmed = String(baseUrl || "").trim().replace(/\/+$/, "");
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
};

export const isValidVibeBaseUrl = (baseUrl) => {
  try {
    const u = new URL(String(baseUrl || "").trim());
    return (u.protocol === "http:" || u.protocol === "https:") && Boolean(u.hostname);
  } catch {
    return false;
  }
};

// Printable ASCII without spaces: safe unquoted in a dotenv file.
export const isValidVibeApiKey = (apiKey) =>
  typeof apiKey === "string" && apiKey.length > 0 && apiKey.length <= 512 && /^[\x21-\x7e]+$/.test(apiKey) && !apiKey.startsWith("#");

export const isValidVibeModel = (model) =>
  typeof model === "string" && model.trim().length > 0 && model.length <= 256 && !/[\r\n\x00]/.test(model);

export const normalizeVibeMaxContextLength = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return VIBE_DEFAULT_MAX_CONTEXT_LENGTH;
  const rounded = Math.round(n);
  return rounded >= 1024 && rounded <= MAX_CONTEXT_LIMIT ? rounded : VIBE_DEFAULT_MAX_CONTEXT_LENGTH;
};

// Merge the 9router provider + one model entry into a parsed config object.
// Other providers, models and root keys are preserved as-is.
export const applyVibe9RouterConfig = (cfg, { baseUrl, model, maxContextLength }) => {
  const next = isPlainObject(cfg) ? { ...cfg } : {};
  const provider = {
    name: VIBE_PROVIDER_NAME,
    api_base: normalizeVibeBaseUrl(baseUrl),
    api_key_env_var: VIBE_API_KEY_ENV_VAR,
    api_style: "openai",
    backend: "generic",
  };
  const providers = toArray(next.providers);
  const pi = providers.findIndex((p) => p.name === VIBE_PROVIDER_NAME);
  if (pi >= 0) providers[pi] = { ...providers[pi], ...provider };
  else providers.push(provider);
  next.providers = providers;

  // The alias is the 9router model id itself, so active_model reads back as
  // the model the dashboard selected.
  const modelEntry = {
    name: model,
    provider: VIBE_PROVIDER_NAME,
    alias: model,
    max_context_length: normalizeVibeMaxContextLength(maxContextLength),
  };
  const models = toArray(next.models);
  const mi = models.findIndex((m) => m.provider === VIBE_PROVIDER_NAME && m.alias === model);
  if (mi >= 0) models[mi] = { ...models[mi], ...modelEntry };
  else models.push(modelEntry);
  next.models = models;
  next.active_model = model;
  return next;
};

// Remove only the 9router provider, its models and a dangling active_model.
export const removeVibe9RouterConfig = (cfg) => {
  if (!isPlainObject(cfg)) return null;
  const next = { ...cfg };
  const providers = toArray(next.providers).filter((p) => p.name !== VIBE_PROVIDER_NAME);
  const models = toArray(next.models).filter((m) => m.provider !== VIBE_PROVIDER_NAME);
  if (providers.length) next.providers = providers;
  else delete next.providers;
  if (models.length) next.models = models;
  else delete next.models;
  if (typeof next.active_model === "string" && !models.some((m) => m.alias === next.active_model)) {
    delete next.active_model;
  }
  return next;
};

// Read-only summary for the dashboard / `9router connect`. Never includes the key.
export const summarizeVibeConfig = (cfg) => {
  const providers = toArray(cfg?.providers);
  const models = toArray(cfg?.models);
  const provider = providers.find((p) => p.name === VIBE_PROVIDER_NAME);
  const active = typeof cfg?.active_model === "string" ? cfg.active_model : null;
  const activeEntry = active ? models.find((m) => m.alias === active) : null;
  return {
    has9Router: Boolean(provider),
    baseUrl: typeof provider?.api_base === "string" ? provider.api_base : null,
    activeModel: active,
    activeModelProvider: typeof activeEntry?.provider === "string" ? activeEntry.provider : null,
    models: models
      .filter((m) => m.provider === VIBE_PROVIDER_NAME)
      .map((m) => ({ alias: m.alias, name: m.name ?? m.alias, maxContextLength: m.max_context_length ?? null })),
    providers: providers.map((p) => p.name).filter((n) => typeof n === "string"),
  };
};

// ── ~/.vibe/.env ────────────────────────────────────────────────────────────
const ENV_LINE_RE = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)\s*=.*$/;

export const readVibeEnvValue = (text, key) => {
  for (const raw of String(text || "").split(/\r?\n/)) {
    const m = raw.match(ENV_LINE_RE);
    if (!m || m[2] !== key) continue;
    let v = raw.slice(raw.indexOf("=") + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    return v;
  }
  return null;
};

// Upsert one KEY=value line, preserving every other line and the line order.
// The result always ends with exactly one newline.
export const upsertVibeEnvValue = (text, key, value) => {
  const raw = String(text || "").replace(/\r?\n$/, "");
  if (raw === "") return `${key}=${value}\n`;
  const out = [];
  let done = false;
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(ENV_LINE_RE);
    if (m && m[2] === key) {
      if (!done) out.push(`${key}=${value}`);
      done = true;
    } else {
      out.push(line);
    }
  }
  if (!done) out.push(`${key}=${value}`);
  return `${out.join("\n")}\n`;
};

export const removeVibeEnvValue = (text, key) => {
  const kept = String(text || "")
    .replace(/\r?\n$/, "")
    .split(/\r?\n/)
    .filter((line) => {
      const m = line.match(ENV_LINE_RE);
      return !(m && m[2] === key);
    });
  return kept.length ? `${kept.join("\n")}\n` : "";
};
