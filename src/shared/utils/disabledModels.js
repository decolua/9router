// The dashboard stores exclusions under both provider IDs and UI aliases.
// A wildcard disables the whole provider, just like /v1/models.
export function createDisabledModelCheck(disabledModels) {
  const byKey = new Map();
  for (const [key, ids] of Object.entries(disabledModels || {})) {
    if (Array.isArray(ids) && ids.length) byKey.set(key, new Set(ids));
  }

  function excludes(key, modelId) {
    const ids = byKey.get(key);
    return ids?.has("*") || ids?.has(modelId);
  }

  return (providerId, alias, modelId) =>
    Boolean(excludes(providerId, modelId) || excludes(alias, modelId));
}
