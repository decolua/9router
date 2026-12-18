// Dead custom-model detection for the Providers page "Delete dead" cleanup.
//
// A custom model is stored under a provider-namespace prefix (the `providerAlias`
// field). That prefix can resolve in exactly three ways at chat time:
//   1. a built-in registry provider id/alias/uiAlias (open-sse registry), or
//   2. a user provider-node prefix (openai/anthropic compatible endpoints), or
//   3. the node's own id (compatible nodes store custom models under the node id).
// A prefix that resolves to none of these points at a provider that no longer
// exists — typically a compatible node the user deleted — and is dead weight.

// Local alias overrides that the model service maps onto a real provider id.
export const LOCAL_ALIAS_TO_ID = {
  xmtp: "xiaomi-tokenplan",
  "xiaomi-tokenplan": "xiaomi-tokenplan",
};

/**
 * Build the set of provider-namespace prefixes that can still own a custom model.
 * @param {Array} registry  open-sse registry entries
 * @param {Array} nodes     provider nodes ({ id, prefix })
 * @returns {Set<string>}
 */
export function buildKnownPrefixes(registry = [], nodes = []) {
  const known = new Set(Object.keys(LOCAL_ALIAS_TO_ID));
  const add = (name) => { if (name) known.add(name); };

  for (const entry of registry || []) {
    add(entry.id);
    add(entry.alias);
    add(entry.uiAlias);
    for (const alias of entry.aliases || []) add(alias);
    for (const prefix of entry.compatPrefixes || []) add(prefix);
  }

  for (const node of nodes || []) {
    // Both forms are real: the id is the storage key for compatible nodes,
    // the prefix is what the chat router matches a model string against.
    add(node.id);
    add(node.prefix);
  }

  return known;
}

/**
 * Split custom models into live and dead by whether their providerAlias resolves.
 * @param {Array} customModels  [{ providerAlias, id, type, ... }]
 * @param {Set<string>} knownPrefixes
 * @returns {{ dead: Array, live: Array }}
 */
export function splitDeadCustomModels(customModels = [], knownPrefixes) {
  const known = knownPrefixes instanceof Set ? knownPrefixes : new Set(knownPrefixes || []);
  const dead = [];
  const live = [];
  for (const model of customModels || []) {
    if (!model || !model.providerAlias) continue;
    if (known.has(model.providerAlias)) live.push(model);
    else dead.push(model);
  }
  return { dead, live };
}
