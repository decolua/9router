// A client calls the alias.
// The stored target is provider/model.
// The alias is a bare name, or one prefix that is not itself a provider, such as prefix/model-id.
export function validateModelAlias(alias, model, reservedPrefixes) {
  const name = typeof alias === "string" ? alias.trim() : "";
  const target = typeof model === "string" ? model.trim() : "";
  if (!name || !target) return { error: "Model and alias required" };
  if (/\s/.test(name) || name.startsWith("/") || name.endsWith("/")) {
    return { error: "Alias is a name or prefix/name" };
  }
  const slash = name.indexOf("/");
  if (slash !== -1) {
    const prefix = name.slice(0, slash);
    const rest = name.slice(slash + 1);
    if (!prefix || !rest || rest.includes("/")) return { error: "Alias is a name or prefix/name" };
    if (reservedPrefixes && reservedPrefixes.has(prefix)) {
      return { error: "Alias prefix must not be a provider name" };
    }
  }
  const targetSlash = target.indexOf("/");
  if (targetSlash <= 0 || targetSlash === target.length - 1) {
    return { error: "Model must be provider/model" };
  }
  return { alias: name, model: target };
}

export function aliasesForProvider(modelAliases, providerKeys) {
  const prefixes = [...new Set((providerKeys || []).filter(Boolean))].map((key) => `${key}/`);
  return Object.entries(modelAliases || {})
    .filter(([, target]) => typeof target === "string" && prefixes.some((prefix) => target.startsWith(prefix)))
    .map(([alias, target]) => ({ alias, target }))
    .sort((a, b) => a.alias.localeCompare(b.alias));
}
