// Global /v1/models catalog advertisement & limit override control: pure helpers
// (no DB, no request objects), shared by settingsRepo, /api/settings,
// /api/models/catalog, /api/models, and /api/v1/models.

export const ADVERTISED_MODELS_MODES = Object.freeze(["all", "allowlist"]);
export const ADVERTISED_MODELS_MAX_ENTRIES = 1000;
export const ADVERTISED_MODELS_MAX_ENTRY_LENGTH = 256;
export const ADVERTISED_MODELS_MAX_OVERRIDES = 1000;
export const ADVERTISED_MODELS_MAX_TOKEN_LIMIT = 100_000_000;

export const ADVERTISED_MODELS_DEFAULT = Object.freeze({
  mode: "all",
  models: Object.freeze([]),
  overrides: Object.freeze({}),
});

function isPositiveTokenLimit(value) {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= ADVERTISED_MODELS_MAX_TOKEN_LIMIT
  );
}

/**
 * Normalize an advertised model ID list: keep strings only, trim, drop empties,
 * de-duplicate case-insensitively (first spelling wins). Preserves order.
 */
export function normalizeAdvertisedModelList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const entry = item.trim();
    if (!entry) continue;
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

/**
 * Safely normalize a stored overrides map: { [modelId]: { contextWindow?, maxOutput? } }.
 * Deduplicates keys case-insensitively (first key wins) and drops empty/invalid entries.
 */
export function normalizeAdvertisedOverrides(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const seen = new Set();
  const out = {};
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    if (typeof rawKey !== "string") continue;
    const key = rawKey.trim();
    if (!key || key.length > ADVERTISED_MODELS_MAX_ENTRY_LENGTH) continue;
    const lower = key.toLowerCase();
    if (seen.has(lower)) continue;
    if (!rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) continue;

    const entry = {};
    if (isPositiveTokenLimit(rawVal.contextWindow)) entry.contextWindow = rawVal.contextWindow;
    if (isPositiveTokenLimit(rawVal.maxOutput)) entry.maxOutput = rawVal.maxOutput;
    if (Object.keys(entry).length === 0) continue;

    seen.add(lower);
    out[key] = entry;
  }
  return out;
}

/**
 * Safely coerce a stored/raw settings value into a normalized config object.
 * Unknown or missing mode defaults to "all" (preserve existing behavior).
 */
export function normalizeAdvertisedModelsConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { mode: "all", models: [], overrides: {} };
  }
  const mode = raw.mode === "allowlist" ? "allowlist" : "all";
  const models = normalizeAdvertisedModelList(raw.models);
  const overrides = normalizeAdvertisedOverrides(raw.overrides);
  return { mode, models, overrides };
}

/**
 * Validate client input for updating advertisedModels ({ mode, models, overrides? }).
 * Rejects malformed input instead of silently truncating or coercing types.
 * @returns {{ ok: true, value: { mode: string, models: string[], overrides: Record<string, { contextWindow?: number, maxOutput?: number }> } } | { ok: false, error: string }}
 */
export function validateAdvertisedModelsInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "advertisedModels must be an object { mode, models, overrides? }" };
  }
  const allowedKeys = new Set(["mode", "models", "overrides"]);
  const extra = Object.keys(input).filter((k) => !allowedKeys.has(k));
  if (extra.length > 0) {
    return { ok: false, error: `advertisedModels: unexpected field(s) ${extra.join(", ")}` };
  }
  if (!ADVERTISED_MODELS_MODES.includes(input.mode)) {
    return { ok: false, error: `advertisedModels.mode must be one of: ${ADVERTISED_MODELS_MODES.join(", ")}` };
  }
  const rawModels = input.models === undefined ? [] : input.models;
  if (!Array.isArray(rawModels) || rawModels.some((e) => typeof e !== "string")) {
    return { ok: false, error: "advertisedModels.models must be an array of strings" };
  }
  const normalized = normalizeAdvertisedModelList(rawModels);
  if (normalized.length > ADVERTISED_MODELS_MAX_ENTRIES) {
    return {
      ok: false,
      error: `advertisedModels.models has more than ${ADVERTISED_MODELS_MAX_ENTRIES} entries`,
    };
  }
  if (normalized.some((e) => e.length > ADVERTISED_MODELS_MAX_ENTRY_LENGTH)) {
    return {
      ok: false,
      error: `advertisedModels.models entries must be at most ${ADVERTISED_MODELS_MAX_ENTRY_LENGTH} characters`,
    };
  }

  const normalizedOverrides = {};
  if (input.overrides !== undefined) {
    if (!input.overrides || typeof input.overrides !== "object" || Array.isArray(input.overrides)) {
      return { ok: false, error: "advertisedModels.overrides must be an object" };
    }
    const entries = Object.entries(input.overrides);
    if (entries.length > ADVERTISED_MODELS_MAX_OVERRIDES) {
      return {
        ok: false,
        error: `advertisedModels.overrides has more than ${ADVERTISED_MODELS_MAX_OVERRIDES} entries`,
      };
    }
    const seenKeys = new Set();
    for (const [rawKey, rawVal] of entries) {
      const key = String(rawKey).trim();
      if (!key) {
        return { ok: false, error: "advertisedModels.overrides keys must be non-empty strings" };
      }
      if (key.length > ADVERTISED_MODELS_MAX_ENTRY_LENGTH) {
        return {
          ok: false,
          error: `advertisedModels.overrides keys must be at most ${ADVERTISED_MODELS_MAX_ENTRY_LENGTH} characters`,
        };
      }
      if (!rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) {
        return { ok: false, error: `advertisedModels.overrides["${key}"] must be an object` };
      }
      const extraFields = Object.keys(rawVal).filter((k) => k !== "contextWindow" && k !== "maxOutput");
      if (extraFields.length > 0) {
        return {
          ok: false,
          error: `advertisedModels.overrides["${key}"]: unexpected field(s) ${extraFields.join(", ")}`,
        };
      }

      const clean = {};
      for (const field of ["contextWindow", "maxOutput"]) {
        const val = rawVal[field];
        if (val === undefined || val === null) continue;
        if (!isPositiveTokenLimit(val)) {
          return {
            ok: false,
            error: `advertisedModels.overrides["${key}"].${field} must be an integer between 1 and ${ADVERTISED_MODELS_MAX_TOKEN_LIMIT}`,
          };
        }
        clean[field] = val;
      }

      const lower = key.toLowerCase();
      if (Object.keys(clean).length > 0 && !seenKeys.has(lower)) {
        seenKeys.add(lower);
        normalizedOverrides[key] = clean;
      }
    }
  }

  return {
    ok: true,
    value: { mode: input.mode, models: normalized, overrides: normalizedOverrides },
  };
}

/**
 * Case-insensitive lookup for a model's token limit override.
 */
export function lookupModelLimitOverride(overrides, modelId) {
  if (!overrides || typeof overrides !== "object" || typeof modelId !== "string" || !modelId) {
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(overrides, modelId)) {
    return overrides[modelId];
  }
  const target = modelId.toLowerCase();
  for (const [k, v] of Object.entries(overrides)) {
    if (k.toLowerCase() === target) return v;
  }
  return null;
}

/**
 * Apply per-model contextWindow / maxOutput overrides to a /v1/models list.
 * Applies in both "all" and "allowlist" modes.
 */
export function applyAdvertisedModelOverrides(list, config) {
  if (!Array.isArray(list)) return list;
  const overrides = normalizeAdvertisedOverrides(config?.overrides);
  if (Object.keys(overrides).length === 0) return list;

  const byLower = new Map(
    Object.entries(overrides).map(([k, v]) => [k.toLowerCase(), v]),
  );

  return list.map((entry) => {
    if (!entry?.id) return entry;
    const ov = byLower.get(entry.id.toLowerCase());
    if (!ov) return entry;

    const next = { ...entry };
    const nextCaps = entry.capabilities ? { ...entry.capabilities } : null;

    if (Number.isFinite(ov.contextWindow)) {
      next.context_length = ov.contextWindow;
      if (nextCaps) nextCaps.contextWindow = ov.contextWindow;
    }
    if (Number.isFinite(ov.maxOutput)) {
      next.max_completion_tokens = ov.maxOutput;
      if (nextCaps) nextCaps.maxOutput = ov.maxOutput;
    }
    if (nextCaps) {
      next.capabilities = nextCaps;
    } else if (Number.isFinite(ov.contextWindow) || Number.isFinite(ov.maxOutput)) {
      next.capabilities = {
        ...(Number.isFinite(ov.contextWindow) ? { contextWindow: ov.contextWindow } : {}),
        ...(Number.isFinite(ov.maxOutput) ? { maxOutput: ov.maxOutput } : {}),
      };
    }

    return next;
  });
}

/**
 * Filter a /v1/models candidate list according to the advertisedModels config.
 * - mode === "all": returns the list unchanged.
 * - mode === "allowlist": keeps only entries whose `id` matches (case-insensitively)
 *   an entry in `config.models`. Empty allowlist advertises nothing.
 */
export function filterAdvertisedModels(list, config) {
  if (!Array.isArray(list)) return list;
  const normalized = normalizeAdvertisedModelsConfig(config);
  if (normalized.mode !== "allowlist") return list;
  if (normalized.models.length === 0) return [];
  const allowSet = new Set(normalized.models.map((id) => id.toLowerCase()));
  return list.filter((entry) => typeof entry?.id === "string" && allowSet.has(entry.id.toLowerCase()));
}
