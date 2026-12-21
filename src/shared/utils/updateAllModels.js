// Pure helpers behind the Providers page "Update all" action.
//
// The action itself is client-side orchestration over endpoints that already
// exist (import-all-models, combos/probe-models, models/custom, models/disabled,
// combos/[id]); only the list shaping lives here, so it can be tested without a
// browser and without a live router.

// A model entry carries several equivalent names; the probe needs the routed
// form "provider/model" because that is what the chat route resolves.
function routedName(entry) {
  if (!entry) return "";
  const routed = entry.routedModel || entry.fullModel;
  if (typeof routed === "string" && routed.includes("/")) return routed;
  const provider = entry.providerAlias || entry.provider;
  const model = entry.id || entry.model;
  if (!provider || !model) return "";
  return `${provider}/${model}`;
}

/**
 * Every distinct model that can be probed, in a stable order.
 *
 * Deduplicated because the catalog lists a built-in model and its custom
 * override as two entries with the same routed name; probing it twice would
 * double the tokens spent for one verdict. Entries without a provider prefix
 * are dropped: a bare alias has no provider to probe against.
 *
 * @param {Array<object>} models entries from /api/models
 * @returns {string[]}
 */
export function collectProbeTargets(models = []) {
  const seen = new Set();
  const out = [];
  for (const entry of models || []) {
    const name = routedName(entry);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/**
 * Split probe verdicts into the two sets the cleanup acts on.
 *
 * Only `dead` is removable: a model the provider says does not exist. An
 * `error` verdict (auth, rate limit, quota, timeout, provider-wide failure) is
 * a live model that failed this run, and deleting it would destroy working
 * configuration; `unprobed`/`unchecked` never reached the provider at all.
 *
 * @param {Array<{model:string,state:string}>} verdicts
 * @returns {{ alive: string[], dead: string[], error: string[] }}
 */
export function partitionProbeResults(verdicts = []) {
  const alive = [];
  const dead = [];
  const error = [];
  for (const row of verdicts || []) {
    const name = row?.model;
    if (!name) continue;
    if (row.state === "alive") alive.push(name);
    else if (row.state === "dead") dead.push(name);
    else error.push(name);
  }
  return { alive, dead, error };
}

/**
 * Append the responsive models to the bottom of a combo, preserving the
 * configured order above them.
 *
 * "Update all" only ever adds: the operator's own ordering is the routing
 * priority, so an existing entry keeps its position and the new survivors go
 * below it. Duplicates are skipped, so pressing the button twice is a no-op.
 *
 * @param {string[]} existing combo model entries
 * @param {string[]} alive newly responsive model entries
 * @returns {{ models: string[], added: string[] }}
 */
export function mergeAliveIntoCombo(existing = [], alive = []) {
  const models = [...(existing || [])];
  const present = new Set(models);
  const added = [];
  for (const model of alive || []) {
    if (!model || present.has(model)) continue;
    present.add(model);
    models.push(model);
    added.push(model);
  }
  return { models, added };
}

/**
 * Drop entries from a list.
 *
 * A combo carries its own copy of every member, so deleting a dead model from
 * the catalogue leaves it inside the combo, where the route still tries it.
 * The dead set the probe produced has to be removed from the combo too.
 *
 * @param {string[]} list combo entries
 * @param {string[]} drop entries to remove
 * @returns {string[]} a new array; the input is not mutated
 */
export function dropModels(list = [], drop = []) {
  const doomed = new Set(drop);
  return (list || []).filter((model) => !doomed.has(model));
}

/**
 * Reconcile a combo's disabled list with what the run just learned.
 *
 * Two entries must leave it: a model the run deleted from the catalogue, and a
 * model that just answered — a live model is not supposed to stay switched off.
 * Everything else keeps its disabled state, because switching a model off is an
 * operator decision this action has no business reversing.
 *
 * @param {string[]} disabled combo disabledModels
 * @param {string[]} dead models removed by this run
 * @param {string[]} added models this run proved responsive
 * @returns {string[]} a new array; the input is not mutated
 */
export function reconcileDisabledModels(disabled = [], dead = [], added = []) {
  return dropModels(dropModels(disabled, dead), added);
}

/**
 * Group model ids by provider alias, so one HTTP call covers every id of a
 * provider instead of one call per model.
 * @param {string[]} names routed "provider/model" entries
 * @returns {Map<string, string[]>}
 */
export function groupByProvider(names = []) {
  const groups = new Map();
  for (const name of names || []) {
    const slash = String(name).indexOf("/");
    if (slash <= 0) continue;
    const alias = String(name).slice(0, slash);
    const id = String(name).slice(slash + 1);
    if (!groups.has(alias)) groups.set(alias, []);
    groups.get(alias).push(id);
  }
  return groups;
}
