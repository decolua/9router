// Combo model health classification, shared by /api/combos/probe-models and tests.
//
// States (drive the Sort / Remove dead actions):
//   alive    probe answered, or the entry is another combo's name
//   dead     cannot route: unknown provider prefix, provider has no active
//            connection, or upstream says this model does not exist
//   error    exists but failed now (auth, rate limit, quota, overload, timeout,
//            broken provider deployment) — never auto-removed
//   unprobed resolves statically; live probe skipped (quick mode)
//   probe    internal: needs a live probe
//
// Every failure also carries a `category` and a short `label`, so the editor can
// group verdicts by cause instead of showing one wall of provider JSON.
//
// The message beats the status line. Gateways and provider SDKs routinely
// answer 5xx (often 503) while the upstream body carries the real verdict, so
// "status 503 + body says 404/model not found" is DEAD, not ERROR. The reverse
// also holds: a 404-shaped envelope with a transient cause in the text stays
// ERROR, because a rate-limited or unauthenticated provider is not a dead model.
//
// Two rules below come straight from a live Test all over a 148-model combo:
//   * one broken provider deployment reported "Function '<uuid>': Not found for
//     account '<id>'" for all 49 of its models. That is a broken connection, not
//     49 dead models, and treating it as dead would delete a working combo.
//   * "Model is unavailable" (HTTP 400, router wrapper) is what providers say
//     for overload and for exhausted quota. It proves nothing about the model.

// An explicit "this model does not exist" signal: an error code, an HTTP 404
// quoted inside the message, or an unambiguous availability phrase. These are
// authoritative even when the surrounding status is 5xx.
const EXPLICIT_NOT_FOUND_RE = [
  /\bmodel_not_found\b/i,
  /\bmodel_not_available\b/i,
  /\b(?:no|unknown)_such_model\b/i,
  /\bresource_not_found\b/i,
  /\bdeployment_not_found\b/i,
  /\b404\s*not\s*found\b/i,
  // "HTTP 404", "status: 404", `"code": 404`, "error 404" — the code named in
  // the text, not the status of the envelope around it.
  /\b(?:http|status|code|error)(?:\s*(?:code|status))?[\s:=#"']*404\b/i,
  /\b404\b[^.\n]{0,40}\b(?:not found|does not exist|doesn't exist|no such model|missing)\b/i,
  /\b(?:not found|does not exist|doesn't exist|no such model|missing)\b[^.\n]{0,40}\b404\b/i,
  /\bno longer (?:available|served|offered|supported|provided)\b/i,
  /\bnot more available\b/i,
  /\bno more available\b/i,
  /\bnot (?:available|served|offered) anymore\b/i,
];

// Sentence-level wording that names the model as gone. Weaker than an explicit
// code, so it only counts when no transient or credential cause is present.
// "is unavailable" / "not available" are deliberately absent: providers use
// them for overload and for exhausted quota, so they do not prove removal.
const NOT_FOUND_WORDING_RE = [
  /\b(?:model|deployment|endpoint|resource)\b[^.\n]{0,60}\b(?:not found|does not exist|doesn't exist|not exist|no longer exists?|has been removed|was removed|discontinued|decommissioned)\b/i,
  /\b(?:unknown|invalid|unsupported|unrecognized)\s+model\b/i,
  /\bmodel\b[^.\n]{0,60}\b(?:is not supported|is unsupported)\b/i,
  /\bhas been deprecated\b/i,
  /\bwas deprecated\b/i,
  /\bmodel\s+(?:has been|was)\s+(?:retired|removed|sunset|shut down)\b/i,
  /\bno such model\b/i,
];

// The provider's own account/deployment is broken, so EVERY model routed
// through it fails the same way. Never evidence about one model: a live probe of
// 49 models behind one misconfigured Worker returned "Function '<uuid>':
// Not found for account '<id>'" for all of them.
const PROVIDER_BROKEN_RE = [
  /\bnot found for account\b/i,
  /\bfunction\s+['"][^'"]{4,}['"]\s*:\s*not found/i,
  // The same broken deployment also answers "Specified function in account
  // '<id>' is not found" and "Function id '<uuid>' version 'null'". A live probe
  // of one 148-model combo returned both wordings side by side, and because only
  // the first matched here, one model was classified dead while the other twenty
  // behind the same broken deployment were error — the dead one would have been
  // deleted from a working combo.
  /\bspecified function\b[^.\n]{0,120}\b(?:is\s+|was\s+)?not\s+found\b/i,
  /\bfunction\s+id\b[^.\n]{0,120}\bnot\s+found\b/i,
  /\bno such (?:function|worker|deployment\s+binding)\b/i,
  /\binvalid (?:function|deployment)\s+id\b/i,
  /\baccount\b[^.\n]{0,40}\b(?:not found|does not exist)\b/i,
  /\borganization\b[^.\n]{0,40}\b(?:not found|does not exist|suspended)\b/i,
  // A plain-text "404 page not found" is an ingress/gateway answer: the route on
  // the provider side does not exist. It says nothing about the model — a
  // provider that returns it returns it for every model it serves.
  /\b404\s+page\s+not\s+found\b/i,
  /^\s*page\s+not\s+found\s*$/i,
];

// A real, temporary, or credential cause. When present, vague "unavailable"
// wording must not turn a recoverable provider into a deleted model. A gateway
// status like 503 is deliberately NOT listed here: when its body also names a
// 404, the body is the verdict (that is exactly the case this taxonomy exists
// for).
const TRANSIENT_RE = [
  /\b(?:rate[\s-]?limit(?:ed|ing)?|too many requests)\b/i,
  /\b(?:overloaded|at capacity|capacity exceeded|temporarily unavailable|temporarily down)\b/i,
  /\b(?:timeout|timed out|deadline exceeded|request timeout|aborted)\b/i,
  /\b(?:try again|retry|temporar(?:y|ily))\b/i,
  /\b(?:unauthorized|forbidden|invalid api key|api key|credential|authentication|permission denied)\b/i,
  /\b(?:quota|billing|balance|payment|subscription|insufficient)\b/i,
  /\b(?:no active credentials|no credentials|not connected|no connection)\b/i,
];

// Ordered cause detection. The first matching bucket becomes the verdict's
// `category`, which is what the editor shows and groups on.
const CATEGORY_RULES = [
  ["provider_broken", "Provider deployment broken", PROVIDER_BROKEN_RE],
  ["rate_limit", "Rate limited", [
    /\b(?:rate[\s-]?limit(?:ed|ing)?|too many requests)\b/i,
    /\bfree_rate_limited\b/i,
    /\bfreeusage\w*\b/i,
    /\b(?:free|monthly|daily)\s+(?:usage\s+)?(?:limit|allowance|capacity)\b/i,
    /\bcapacity is limited\b/i,
  ]],
  ["quota", "Out of quota or credits", [
    /\b(?:quota|billing|balance|payment|subscription|insufficient)\b/i,
    /\bcredits?\s+required\b/i,
    /\bout of credits?\b/i,
    /\btop up\b/i,
    /\b(?:paid model|upgrade your sub\w*)\b/i,
    /额度|余额/,
  ]],
  ["auth", "Auth rejected", [
    /\b(?:unauthorized|forbidden|invalid api key|api key|credential|authentication|permission denied|authorization failed)\b/i,
    /\bverify your (?:telegram|account)\b/i,
  ]],
  ["timeout", "Probe timed out", [
    /\b(?:timeout|timed out|deadline exceeded|request timeout|aborted)\b/i,
    /\bprobe timed out\b/i,
    /\bconnect timeout\b/i,
  ]],
  ["overloaded", "Provider overloaded", [
    /\b(?:overloaded|at capacity|capacity exceeded|resource\s*exhausted|worker local total request limit)\b/i,
    /\btemporarily (?:unavailable|down)\b/i,
    // Free gateways answer a bare "Resource error"/"resource_error" when their
    // upstream pool has nothing to serve. Capacity, not a defect of the model.
    /\bresource[\s_-]*error\b/i,
  ]],
  ["network", "Network error", [
    /\b(?:econn\w*|enotfound|eai_again|socket hang up|fetch failed|network error|connection (?:refused|reset))\b/i,
  ]],
  // The probe's own request shape was rejected: the model is reachable but this
  // gateway refuses a field we send. Not a defect of the model, so it must not
  // read as "Provider deployment broken" or as a bare "Probe failed".
  ["request_rejected", "Probe request rejected", [
    /\b(?:field|parameter|argument)\b[^.\n]{0,40}\b(?:is\s+)?unsupported\b/i,
    /\bunsupported\s+(?:field|parameter|argument)\b/i,
    /\bunrecogni[sz]ed\s+(?:field|parameter|argument)\b/i,
    /\bextra\s+(?:fields?|inputs?)\s+(?:are\s+)?not\s+permitted\b/i,
  ]],
  // "Model is unavailable" with no transient wording: the provider serves the
  // route but is not serving this model right now. Distinct from overload (which
  // names capacity) and from removal (which names a 404), so it keeps its own
  // bucket instead of hiding in unknown_error.
  ["unavailable", "Model unavailable right now", [
    /\bmodel\s+(?:is\s+)?(?:currently\s+)?unavailable\b/i,
    /\bmodel\b[^.\n]{0,30}\bcurrently\s+(?:not\s+available|unavailable)\b/i,
  ]],
];

function matchesAny(patterns, text) {
  return patterns.some((pattern) => pattern.test(text));
}

// Gateways nest the real status inside the body: a probe gets HTTP 200 with
// "request failed with status 429", or HTTP 400 wrapping "[429]". The status
// named in the message is the provider's verdict; the envelope is only transport.
const NESTED_STATUS_RE = /\b(?:http|status(?:_code)?|code|error)(?:\s*(?:code|status))?[\s:=#"']*(\d{3})\b/gi;

function nestedStatus(text) {
  // Skip the envelope prefix this module itself prepends ("HTTP 400: ...").
  const body = String(text || "").replace(/^\s*HTTP\s+\d{3}\s*:?\s*/i, "");
  let found = 0;
  for (const match of body.matchAll(NESTED_STATUS_RE)) {
    const code = Number(match[1]);
    if (code >= 400 && code <= 599) found = code;
  }
  return found;
}

function categoryForStatus(code) {
  if (code === 404) return { category: "model_missing", label: "Model not found" };
  if (code === 401 || code === 403) return { category: "auth", label: "Auth rejected" };
  if (code === 402) return { category: "quota", label: "Out of quota or credits" };
  if (code === 408 || code === 504) return { category: "timeout", label: "Probe timed out" };
  if (code === 429) return { category: "rate_limit", label: "Rate limited" };
  if (code >= 500) return { category: "upstream_5xx", label: `Upstream ${code}` };
  return null;
}

// Two failures are "the same failure" when only the per-request identifiers
// differ: request ids, function ids, account ids, elapsed times, reset windows.
function failureSignature(text) {
  return String(text || "")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, "<token>")
    .replace(/\(\s*reset after [^)]*\)/gi, "")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|m)\b/gi, "<time>")
    .replace(/\b\d+\b/g, "<n>")
    .trim();
}

// A deployment that is broken answers every model routed through it with the
// same text. One such answer says nothing about one model: it says the
// connection is wrong. `minSiblings` is the point where a shared answer stops
// looking like coincidence.
const PROVIDER_FAILURE_MIN_SIBLINGS = 3;

// Causes that belong to the account rather than to one model. Seeing one of
// these on several models of the same provider is expected, not a discovery.
// "unavailable" belongs here for the same reason the router uses that word for
// overload and exhausted quota; "request_rejected" is one gateway refusing one
// request shape, which it does for every model behind it.
const PROVIDER_WIDE_CATEGORIES = new Set([
  "provider_broken", "rate_limit", "quota", "auth", "overloaded", "network", "upstream_5xx",
  "unavailable", "request_rejected",
]);

/**
 * Collapse identical failures shared by several models of one provider into a
 * provider-level verdict.
 *
 * Rationale: a live Test all sent 49 models through one misconfigured Worker and
 * got the same "Function '<uuid>': Not found for account '<id>'" for all of
 * them. Classified per model that is 49 "dead" entries, and pressing Remove dead
 * deletes a working combo. The provider is broken; the models are unknown.
 *
 * Mutates nothing: returns a new array. Entries that are not failures, or whose
 * failure is unique to them, are returned untouched.
 *
 * @param {Array<{model:string,state:string,category?:string,label?:string,reason?:string}>} results
 * @returns {Array<object>}
 */
export function collapseProviderFailures(results) {
  if (!Array.isArray(results)) return results;
  const groups = new Map();
  for (const row of results) {
    if (!row || row.state === "alive" || row.state === "unprobed") continue;
    // Only composite entries carry a provider prefix; a bare alias has none.
    if (!String(row.model || "").includes("/")) continue;
    const prefix = String(row.model || "").split("/")[0];
    if (!prefix) continue;
    // A cause that is already named for the whole account (rate limit, quota,
    // auth) is shared by every model behind it, so it is not a per-model signal
    // either. A model-specific "not found" stays model-specific.
    const sharedCause = PROVIDER_WIDE_CATEGORIES.has(row.category);
    if (!sharedCause && row.state !== "dead" && !matchesAny(PROVIDER_BROKEN_RE, row.reason)) continue;
    const key = `${prefix}\u0000${sharedCause ? row.category : failureSignature(row.reason)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  const collapsed = new Map();
  for (const [key, rows] of groups) {
    if (rows.length < PROVIDER_FAILURE_MIN_SIBLINGS) continue;
    const prefix = key.split("\u0000")[0];
    const sharedCause = PROVIDER_WIDE_CATEGORIES.has(rows[0].category);
    for (const row of rows) {
      collapsed.set(row, {
        ...row,
        // A shared cause is never a dead model: the provider is refusing the
        // whole account.
        state: sharedCause && row.state === "alive" ? "alive" : "error",
        providerWide: true,
        label: sharedCause
          ? `${row.label} (all models on '${prefix}')`
          : `Provider '${prefix}' deployment broken`,
      });
    }
  }
  return results.map((row) => collapsed.get(row) || row);
}

function detectCategory(status, text) {
  for (const [key, label, patterns] of CATEGORY_RULES) {
    if (matchesAny(patterns, text)) return { category: key, label };
  }
  // A status quoted inside the body outranks the envelope: an HTTP 200 carrying
  // "request failed with status 429" is a rate limit, not an unknown failure.
  const inner = nestedStatus(text);
  if (inner) {
    const named = categoryForStatus(inner);
    if (named) return named;
  }
  const code = Number(status) || 0;
  return categoryForStatus(code) || { category: "unknown_error", label: "Probe failed" };
}

/**
 * Does this probe failure say the model itself is gone?
 *
 * @param {number} status HTTP status of the probe envelope
 * @param {string} message provider's own error text
 * @returns {boolean}
 */
export function isNotFoundError(status, message) {
  const text = String(message || "");
  // A broken provider deployment is never evidence about one model.
  if (matchesAny(PROVIDER_BROKEN_RE, text)) return false;
  const explicit = matchesAny(EXPLICIT_NOT_FOUND_RE, text);
  const transient = matchesAny(TRANSIENT_RE, text);
  if (explicit) return !transient;
  if (matchesAny(NOT_FOUND_WORDING_RE, text)) return !transient;
  return Number(status) === 404 && !transient;
}

/**
 * Full failure analysis: whether this is a dead model, plus the cause category
 * and a short label for the row.
 *
 * @param {number} status
 * @param {string} message
 * @returns {{ dead: boolean, category: string, label: string }}
 */
export function classifyFailure(status, message) {
  const text = String(message || "");
  if (isNotFoundError(status, text)) {
    return { dead: true, category: "model_missing", label: "Model not found" };
  }
  const detected = detectCategory(status, text);
  return { dead: false, category: detected.category, label: detected.label };
}

/**
 * @param {string} model
 * @param {{ knownPrefixes:Set<string>, resolveProviderId:(s:string)=>string, activeProviders:Set<string>,
 *           nodePrefixes:Set<string>, noAuthPrefixes:Set<string>, comboNames:Set<string> }} ctx
 */
export function classifyStatic(model, ctx) {
  const m = String(model || "").trim();
  if (!m) {
    return {
      model: m, state: "dead", category: "invalid_entry",
      label: "Empty model name", reason: "Empty model name",
    };
  }

  const slash = m.indexOf("/");
  if (slash === -1) {
    if (ctx.comboNames?.has(m)) {
      return {
        model: m, state: "alive", category: "combo",
        label: "Combo reference", reason: "Combo reference",
      };
    }
    // Bare names may be model aliases; only a live probe can tell.
    return { model: m, state: "probe" };
  }

  const prefix = m.slice(0, slash);
  if (!ctx.knownPrefixes.has(prefix)) {
    return {
      model: m, state: "dead", category: "unknown_provider",
      label: "Unknown provider", reason: `Unknown provider '${prefix}'`,
    };
  }
  const providerId = ctx.resolveProviderId ? ctx.resolveProviderId(prefix) : prefix;
  const routable = ctx.activeProviders.has(providerId) || ctx.activeProviders.has(prefix)
    || ctx.nodePrefixes.has(prefix) || ctx.noAuthPrefixes.has(prefix) || ctx.noAuthPrefixes.has(providerId);
  if (!routable) {
    return {
      model: m, state: "dead", category: "no_connection",
      label: "No active connection", reason: `No active connection for '${prefix}'`,
    };
  }
  return { model: m, state: "probe" };
}

/** @param {{ ok:boolean, status?:number, error?:string, latencyMs?:number }} ping */
export function classifyProbe(model, ping) {
  if (ping?.ok) {
    return {
      model, state: "alive", category: "alive", label: "OK",
      latencyMs: ping.latencyMs || 0, reason: null,
    };
  }
  const status = ping?.status || 0;
  const detail = ping?.error || "Probe failed";
  const reason = status && !/^HTTP\s+\d{3}/i.test(detail) ? `HTTP ${status}: ${detail}` : detail;
  const failure = classifyFailure(status, detail);
  return {
    model,
    state: failure.dead ? "dead" : "error",
    category: failure.category,
    label: failure.label,
    status,
    reason,
  };
}
