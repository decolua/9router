// Read side of the capabilities a user declares for a custom model.
//
// "Add custom model" on a provider page saves one checkbox per capability next
// to the model (kv scope `customModels`). Nothing on the request path read it
// back: getCapabilitiesForModel knew the static tables, the synced catalog and
// the name heuristics, so a model id nobody catalogued stayed text-only no
// matter what the user ticked. The capacity adapter then put a pool model in
// front of the request, and chatCore stripped the images before the user's own
// endpoint saw them.
//
// getCapabilitiesForModel is synchronous and runs per request, so the reader
// keeps a parsed copy of the table and re-reads it once the copy is older than
// TTL_MS. The re-read is async and never blocks: a lookup uses the copy it has
// and sees the change as soon as the fresh read lands.

import { getCustomModels, getProviderNodes } from "@/lib/db/index.js";
import { resolveProviderAlias } from "../services/model.js";
import { normalizeCodeBuddyProvider } from "./codebuddyCatalog.js";

// Upper bound on how long a ticked box takes to reach the next request.
const TTL_MS = 5000;

const EMPTY = { providers: new Map(), prefixes: new Map() };
let cache = EMPTY;
let loadedAt = 0;
let reloading = null;

async function read() {
  const [customModels, nodes] = await Promise.all([getCustomModels(), getProviderNodes()]);

  // Only an explicit `true` is a declaration. The modal saves every checkbox,
  // so an untouched `vision: false` means "not set", not "no images".
  const providers = new Map();
  for (const custom of Object.values(customModels || {})) {
    if (typeof custom?.providerAlias !== "string" || typeof custom?.id !== "string") continue;
    const caps = {};
    for (const [key, value] of Object.entries(custom.caps || {})) {
      if (value === true) caps[key] = true;
    }
    if (Object.keys(caps).length === 0) continue;
    // CodeBuddy's picker saves the short alias (cbcn/cbai) while routing and
    // /v1/models look caps up by provider id; index both for those aliases only.
    const keys = [custom.providerAlias];
    if (normalizeCodeBuddyProvider(custom.providerAlias)) {
      const resolved = resolveProviderAlias(custom.providerAlias);
      if (resolved !== custom.providerAlias) keys.push(resolved);
    }
    for (const providerKey of new Set(keys)) {
      if (!providers.has(providerKey)) providers.set(providerKey, new Map());
      providers.get(providerKey).set(custom.id, caps);
    }
  }

  // chatCore asks with the provider-node id, the capacity adapter with the
  // node's user-defined prefix, so index the same rows under both.
  const prefixes = new Map();
  for (const node of nodes || []) {
    const models = typeof node?.prefix === "string" ? providers.get(node.id) : null;
    if (models) prefixes.set(node.prefix, models);
  }

  return { providers, prefixes };
}

function refresh() {
  if (reloading) return reloading;
  // A failed read keeps the previous copy. loadedAt moves either way so the
  // next lookup retries after TTL_MS instead of on every call.
  reloading = read().then(
    (next) => { cache = next; loadedAt = Date.now(); reloading = null; },
    () => { loadedAt = Date.now(); reloading = null; }
  );
  return reloading;
}

/**
 * Capabilities the user declared for this provider + model.
 * @param {string} provider - provider-node id, or the node's prefix
 * @param {string} model - model id as stored on the custom model
 * @returns {object|null} `{ [capability]: true }`, or null when nothing is declared
 */
export function getDeclaredCaps(provider, model) {
  if (!provider || !model) return null;
  if (Date.now() - loadedAt > TTL_MS) refresh();
  const byModel = cache.providers.get(provider) || cache.prefixes.get(provider);
  return byModel?.get(model) || null;
}

// Re-read the table now instead of waiting for the copy to age out. Never
// rejects: a failed read keeps the previous copy.
export function reloadCustomCaps() {
  // A read that started before the table changed would leave the change
  // unseen until the copy ages out, so follow it with a fresh one.
  return reloading ? reloading.then(() => reloadCustomCaps()) : refresh();
}

// Hand the reader to capabilities.js. That module is bundled into the browser
// too, so it cannot import this file directly — the server pushes it in.
export async function installCustomCapsSource() {
  const { setCustomCapsSource } = await import("./capabilities.js");
  setCustomCapsSource({ getDeclaredCaps });
  await refresh();
}
