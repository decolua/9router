export const ROUTING_DEFAULTS = { strategy: "reset", resetWindow: "limiting", reserve: 20, ttlSeconds: 60 };
export const STRATEGIES = ["reset", "quota"];
export const RESET_WINDOWS = ["limiting", "session", "weekly"];
export const POOLS = ["shared", "selected", "unassigned"];
export const MAX_BORROWS = 4;
const SMART_RESET_WINDOWS = new Map([
  ["codex", RESET_WINDOWS],
  ["kiro", ["limiting"]],
]);

export function smartResetWindows(provider) {
  return SMART_RESET_WINDOWS.get(provider) || [];
}

export function supportsSmartFallback(provider) {
  return SMART_RESET_WINDOWS.has(provider);
}

export class RoutingError extends Error {}

function requireValid(condition, message) {
  if (!condition) throw new RoutingError(message);
}

function validIds(ids) {
  return Array.isArray(ids) && ids.length > 0 && new Set(ids).size === ids.length &&
    ids.every(id => typeof id === "string" && id.trim() === id && id.length > 0);
}

const percent = n => Number.isFinite(n) && n >= 0 && n <= 100;

export function validDefaults(d) {
  return STRATEGIES.includes(d?.strategy) && RESET_WINDOWS.includes(d.resetWindow) && percent(d.reserve) &&
    Number.isInteger(d.ttlSeconds) && d.ttlSeconds >= 1 && d.ttlSeconds <= 3600;
}

export function validSharing(s) {
  return ["legacy", "private", "shared", "selected"].includes(s?.mode) &&
    (s.reserve === undefined || percent(s.reserve)) &&
    (s.mode === "selected" ? validIds(s.keyIds) : s.keyIds === undefined);
}

// A missing column on a legacy key is the only implicit grant. Invalid JSON or
// a broken rule invalidates the entire policy, never just the affected provider.
export function validateRouting(policy, ownsConnection, knownProvider) {
  if (policy?.mode === "inherit" && Object.keys(policy).length === 1) return policy;
  const rules = policy?.providers;
  requireValid(policy?.mode === "restricted" && Array.isArray(rules) && validIds(rules.map(r => r?.provider)),
    "Select at least one provider and list each provider only once.");
  for (const rule of rules) {
    const { provider, mode, primary, pool, accounts, strategy, resetWindow } = rule;
    requireValid(!knownProvider || knownProvider(provider), `Unknown provider: ${provider}`);
    requireValid(["provider", "strict", "smart"].includes(mode), "Invalid routing mode.");
    if (mode === "provider") {
      requireValid(primary === undefined, "Provider mode cannot have an assignment.");
    } else {
      requireValid(validIds(primary), `Choose distinct primary accounts for ${provider}.`);
    }
    if (mode === "smart") {
      requireValid(supportsSmartFallback(provider) && POOLS.includes(pool), "Choose a fallback pool for a supported provider.");
      requireValid(strategy === undefined || STRATEGIES.includes(strategy), "Invalid strategy.");
      requireValid(resetWindow === undefined || smartResetWindows(provider).includes(resetWindow), "Invalid reset window for this provider.");
      requireValid(pool === "selected" ? validIds(accounts) && accounts.every(id => !primary.includes(id)) : accounts === undefined,
        "Select distinct fallback accounts outside the primary list.");
    } else {
      requireValid([pool, accounts, strategy, resetWindow].every(v => v === undefined), "Unexpected fallback options.");
    }
    if (ownsConnection) {
      for (const id of [...(primary || []), ...(accounts || [])]) {
        requireValid(ownsConnection(provider, id), `Account missing or outside ${provider}.`);
      }
    }
  }
  return policy;
}

export function readRouting(raw) {
  if (raw == null) return { mode: "inherit" };
  try { return validateRouting(JSON.parse(raw)); } catch { return { mode: "invalid" }; }
}

// null = forbidden, undefined = use normal provider selection.
export function providerRule(policy, provider) {
  if (policy === undefined || policy?.mode === "inherit") return undefined;
  return policy?.mode === "restricted" ? policy.providers.find(r => r.provider === provider) ?? null : null;
}
