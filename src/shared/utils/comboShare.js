// Formatting utilities to export/share combo configurations in human-friendly Discord/Markdown
// or clean copy-paste formats without sensitive keys or private configs.

import { AI_PROVIDERS, resolveProviderId, getProviderAlias } from "@/shared/constants/providers";

/**
 * Parses a combo model identifier into its provider alias/namespace and raw model name.
 * e.g. "cu/composer-2.5" -> { prefix: "cu", rawModel: "composer-2.5", isPrefixed: true }
 *      "gpt-4o"          -> { prefix: "",   rawModel: "gpt-4o",          isPrefixed: false }
 */
export function splitModelPrefix(model = "") {
  const m = String(model || "").trim();
  const slash = m.indexOf("/");
  if (slash === -1) {
    return { prefix: "", rawModel: m, isPrefixed: false };
  }
  return {
    prefix: m.slice(0, slash),
    rawModel: m.slice(slash + 1),
    isPrefixed: true,
  };
}

/**
 * Returns human-friendly provider information for a given prefix/provider identifier.
 */
export function getProviderMeta(prefix, activeProviders = []) {
  if (!prefix) {
    return { label: "Direct / Alias", id: "alias", category: "alias", note: "No prefix or direct alias" };
  }

  // Check active connections first for user-custom node names
  const conn = activeProviders.find(
    (c) => c?.provider === prefix || c?.name === prefix || c?.prefix === prefix
  );
  if (conn?.name) {
    return {
      label: conn.name,
      id: conn.provider || prefix,
      category: "custom",
      note: conn.provider ? `Endpoint: ${conn.provider}` : "Custom Node",
    };
  }

  const providerId = resolveProviderId(prefix);
  const p = AI_PROVIDERS[providerId] || AI_PROVIDERS[prefix];
  if (p) {
    return {
      label: p.name || p.alias || prefix,
      id: p.id || prefix,
      category: p.category || "provider",
      note: p.alias ? `Prefix: ${p.alias}/` : undefined,
    };
  }

  return { label: prefix, id: prefix, category: "unknown", note: `Prefix: ${prefix}/` };
}

/**
 * Formats a single combo or model list for sharing (Discord / Markdown / Plain text).
 *
 * @param {Object} options
 * @param {string} options.name           Combo name
 * @param {Array<string>} options.models  List of model identifiers (e.g. ["cu/gpt-4o", "wb/deepseek-v3"])
 * @param {Object} [options.health]       Optional health map { [model]: { state: "alive"|"dead"|"error", latencyMs?: number } }
 * @param {Array} [options.activeProviders] Active provider connections for name lookups
 * @param {"discord"|"plain"|"list"} [options.format="discord"] Output format
 * @param {boolean} [options.includeLatency=true] Include latency info if tested alive
 * @param {boolean} [options.onlyAlive=false] Only include alive/working models
 * @returns {string}
 */
export function formatComboShare({
  name = "Combo",
  models = [],
  health = {},
  activeProviders = [],
  format = "discord",
  includeLatency = true,
  onlyAlive = false,
}) {
  const filteredModels = models.filter((m) => {
    if (!onlyAlive) return true;
    return health[m]?.state === "alive";
  });

  if (filteredModels.length === 0) {
    return format === "discord"
      ? `**${name}**\n*(No ${onlyAlive ? "tested working " : ""}models)*`
      : `${name}\n(No models)`;
  }

  // Group models by provider/source prefix
  const groups = new Map();
  for (const m of filteredModels) {
    const { prefix, rawModel } = splitModelPrefix(m);
    const key = prefix || "__none__";
    if (!groups.has(key)) {
      const meta = getProviderMeta(prefix, activeProviders);
      groups.set(key, { meta, prefix, items: [] });
    }
    const h = health[m];
    groups.get(key).items.push({ full: m, rawModel, health: h });
  }

  if (format === "list") {
    // Just a clean raw list of models, one per line
    return filteredModels.join("\n");
  }

  if (format === "plain") {
    const lines = [];
    lines.push(`=== ${name} (${filteredModels.length} models) ===`);
    for (const [, group] of groups) {
      lines.push("");
      lines.push(`[${group.meta.label}]${group.prefix ? ` (${group.prefix}/)` : ""}`);
      for (const item of group.items) {
        let suffix = "";
        if (includeLatency && item.health?.latencyMs) {
          suffix = ` - ${item.health.latencyMs}ms`;
        }
        lines.push(`  - ${item.full}${suffix}`);
      }
    }
    return lines.join("\n");
  }

  // Default: "discord" format (rich Markdown with bold headers and codeblocks)
  const lines = [];
  lines.push(`### 🤖 ${name} (${filteredModels.length} models)`);
  lines.push("");

  for (const [, group] of groups) {
    const prefixTag = group.prefix ? ` \`${group.prefix}/\`` : "";
    lines.push(`**${group.meta.label}**${prefixTag}:`);
    for (const item of group.items) {
      let extra = "";
      if (item.health?.state === "alive") {
        extra = includeLatency && item.health.latencyMs ? ` — \`OK ${item.health.latencyMs}ms\`` : " — `OK`";
      } else if (item.health?.state === "dead") {
        extra = " — `dead`";
      } else if (item.health?.state === "error") {
        extra = " — `error`";
      }
      lines.push(`- \`${item.full}\`${extra}`);
    }
    lines.push("");
  }

  lines.push("*(Shared from 9Router • test via your endpoint / proxy)*");
  return lines.join("\n").trim();
}
