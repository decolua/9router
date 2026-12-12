// A client calls the bare alias. The stored target is provider/model.
export function validateModelAlias(alias, model) {
  const name = typeof alias === "string" ? alias.trim() : "";
  const target = typeof model === "string" ? model.trim() : "";
  if (!name || !target) return { error: "Model and alias required" };
  if (name.includes("/") || /\s/.test(name)) return { error: "Alias is a single name with no slash" };
  const slash = target.indexOf("/");
  if (slash <= 0 || slash === target.length - 1) {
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
