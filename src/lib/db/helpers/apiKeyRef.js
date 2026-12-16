// How usage rows refer to a client API key without storing it.
// A key that exists in apiKeys is stored by its id (apiKeys.id); the masked label is
// kept next to it so the row still reads sensibly after the key is deleted.

export function maskApiKey(key) {
  if (!key || typeof key !== "string") return null;
  const trimmed = key.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 12) return trimmed.charAt(0) + "***";
  // Keep the tail: keys sharing a machine-id prefix (team keys) must not collide.
  return trimmed.slice(0, 8) + "***" + trimmed.slice(-4);
}

/** Raw client key -> { id, label }. id is null when the key is not (or no longer) in apiKeys. */
export function lookupKeyRef(db, rawKey) {
  const key = typeof rawKey === "string" ? rawKey.trim() : "";
  if (!key) return { id: null, label: null };
  const row = db.get(`SELECT id FROM apiKeys WHERE key = ?`, [key]);
  return { id: row?.id ?? null, label: maskApiKey(key) };
}

const COUNTER_FIELDS = ["requests", "promptTokens", "completionTokens", "cachedTokens", "cost"];

/**
 * Rewrite a usageDaily blob in place: byApiKey buckets keyed/tagged by the raw key become
 * keyed by `id || label` and carry apiKeyId/apiKeyLabel instead of apiKey. Buckets that
 * collapse onto one key (same masked label) are summed. Returns true when it changed anything.
 */
export function scrubDayApiKeys(db, day) {
  if (!day?.byApiKey) return false;
  const out = {};
  let changed = false;
  for (const [k, v] of Object.entries(day.byApiKey)) {
    let nk = k;
    let nv = v;
    if (v && typeof v.apiKey === "string" && v.apiKey.trim()) {
      const { id, label } = lookupKeyRef(db, v.apiKey);
      const tail = k.startsWith(v.apiKey + "|") ? k.slice(v.apiKey.length) : `|${v.rawModel}|${v.provider || "unknown"}`;
      const { apiKey, ...rest } = v;
      nk = `${id || label}${tail}`;
      nv = { ...rest, apiKeyId: id, apiKeyLabel: label };
      changed = true;
    }
    if (out[nk]) for (const f of COUNTER_FIELDS) out[nk][f] = (out[nk][f] || 0) + (nv[f] || 0);
    else out[nk] = { ...nv };
  }
  if (changed) day.byApiKey = out;
  return changed;
}
