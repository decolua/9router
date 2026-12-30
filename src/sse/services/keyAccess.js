// Per-API-key access control for the /v1/* inference keys.
//
// Two modes per key: UNRESTRICTED (default — exactly today's behaviour) or
// RESTRICTED, where the key may call ONLY the combos and models in its allow
// list. No wildcards, no deny mode. Matching is exact and case-insensitive, on
// RESOLVED identities, so every spelling that routes to the same target is
// treated the same and no spelling can route somewhere the list does not name:
//
//   * a request that routes as a combo (getComboModels — the lookup routing
//     itself uses) is allowed iff that combo's name is listed;
//   * a request that routes to a model is allowed iff its resolved
//     `providerId/model` equals the resolved `providerId/model` of a listed
//     model entry. So `cx/gpt-5`, `codex/gpt-5` and an alias that points there
//     are one target; a raw string that merely looks like a listed entry but
//     routes elsewhere (e.g. `MAIN` when the combo is `Main`, which routes to
//     `openai/MAIN`) is not;
//   * search/fetch (provider IS the model) are allowed iff the resolved
//     provider id is listed, or the request is a listed combo.
//
// An allowed combo grants its members when they are reached THROUGH that combo
// (the check runs once, on the requested target, before combo expansion). It
// does not grant calling a member directly by name — that needs its own entry.
// The check runs before any credential lookup, so a denied request never
// touches a provider account.
//
// The same context enforces per-key limits on ANY key (restricted or not): an
// expired key gets 401, a key over its USD/token limit gets 429. Both carry
// x-should-retry:false so SDK clients do not hammer a hard limit.
import { getApiKeyByKey, getApiKeyPeriodUsage } from "@/lib/db/repos/apiKeysRepo.js";
import { isKeyExpired, keyLimitStatus, formatLimitAmount } from "@/shared/utils/keyLimits.js";
import { getCombos } from "@/lib/db/repos/combosRepo.js";
import { getModelInfo, getComboModels } from "./model.js";
import { resolveProviderId } from "@/shared/constants/providers.js";
import { providerRule } from "@/shared/utils/accountRouting.js";
import { extractClientApiKey } from "./clientKey.js";
export { extractClientApiKey };
import {
  KEY_ACCESS_COMBO_OWNER,
  KEY_ACCESS_PROVIDER_AS_MODEL_KINDS,
  keyAccessDeniedMessage,
} from "@/shared/constants/keyAccess.js";
import { errorResponse } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import * as log from "../utils/logger.js";

const lower = (s) => String(s).toLowerCase();
const canonicalModel = (provider, model) => lower(`${provider}/${model}`);

// OpenAI-compatible error body that Anthropic SDKs also parse (`type: "error"`).
function keyLimitResponse(status, type, code, message, retryAfterSec) {
  const headers = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "x-should-retry": "false" };
  if (retryAfterSec) headers["retry-after"] = String(retryAfterSec);
  return new Response(JSON.stringify({ type: "error", error: { type, code, message } }), { status, headers });
}

/** 401 when the key is expired, 429 when it is over its limit, else null. */
export async function checkKeyLimits(record, now = new Date()) {
  const name = record.name || record.id;
  if (isKeyExpired(record, now)) {
    log.warn("AUTH", `key-limits: key "${name}" expired at ${record.expiresAt}`);
    return keyLimitResponse(HTTP_STATUS.UNAUTHORIZED, "authentication_error", "key_expired",
      `API key "${name}" expired at ${record.expiresAt}.`);
  }
  if (!record.limit) return null;
  const status = keyLimitStatus(record, await getApiKeyPeriodUsage(record.key, record.limit.reset, now), now);
  if (!status.blocked) return null;
  const { type, value, reset } = record.limit;
  const period = reset === "never" ? "total" : reset;
  const used = formatLimitAmount(type, status.used);
  log.warn("AUTH", `key-limits: key "${name}" used ${used} of its ${period} limit ${formatLimitAmount(type, value)}`);
  const tail = status.resetsAt ? ` Resets at ${status.resetsAt}.` : " Raise the limit in the dashboard to continue.";
  const retryAfterSec = status.resetsAt ? Math.max(1, Math.ceil((new Date(status.resetsAt) - now) / 1000)) : null;
  return keyLimitResponse(HTTP_STATUS.RATE_LIMITED, "rate_limit_error", "quota_exceeded",
    `API key "${name}" reached its ${period} limit of ${formatLimitAmount(type, value)} (${used} used).${tail}`, retryAfterSec);
}

/**
 * Access context for the request's key, or null when the request is
 * unrestricted and within limits (no key, unknown key, or an unrestricted key
 * that is neither expired nor over its limit). `denied` is the limit Response
 * every enforce* gate returns first. Keys are only authenticated elsewhere
 * (middleware / requireApiKey); this decides what an identified key may call.
 */
export async function getKeyAccessContext(request) {
  const apiKey = extractClientApiKey(request);
  if (!apiKey) return null;
  const record = await getApiKeyByKey(apiKey);
  if (!record) return null;
  const denied = record.isActive === false ? errorResponse(401, "Inactive API key") : await checkKeyLimits(record);
  const restricted = !!record.access?.restricted;
  if (!restricted && !denied && !record.routing && !record.limit) return null;
  return {
    keyId: record.id,
    routing: record.routing,
    borrowed: new Set(),
    signal: request.signal,
    // Reject a changed policy mid-request: the original alias/combo grant
    // cannot safely be reused with the new allow list.
    async revalidate() {
      const current = await getApiKeyByKey(apiKey);
      if (!current || current.isActive === false || current.id !== record.id) return errorResponse(401, "Invalid API key");
      if (JSON.stringify(current.access) !== JSON.stringify(record.access) ||
          JSON.stringify(current.routing) !== JSON.stringify(record.routing)) return errorResponse(403, "Key policy changed");
      return checkKeyLimits(current);
    },
    keyName: record.name || record.id,
    restricted,
    denied,
    allow: record.access?.allow || [],
    _sets: null,
  };
}

// Resolve the allow list once per request: combo names, resolved model ids,
// and resolved provider ids (for provider-as-model kinds).
async function getAllowSets(ctx) {
  if (ctx._sets) return ctx._sets;
  const comboNames = new Set((await getCombos()).map((c) => lower(c.name)));
  const combos = new Set();
  const models = new Set();
  const providers = new Set();
  for (const entry of ctx.allow) {
    const key = lower(entry);
    if (comboNames.has(key)) {
      combos.add(key);
      continue;
    }
    const info = await getModelInfo(entry);
    if (info?.provider && info.model) models.add(canonicalModel(info.provider, info.model));
    if (!entry.includes("/")) providers.add(lower(resolveProviderId(entry)));
  }
  ctx._sets = { combos, models, providers };
  return ctx._sets;
}

async function isModelStringAllowed(ctx, requested) {
  const sets = await getAllowSets(ctx);
  const info = await getModelInfo(requested);
  // provider null ⇔ an existing combo with no members (routes nowhere).
  if (!info?.provider) return sets.combos.has(lower(requested));
  return sets.models.has(canonicalModel(info.provider, info.model));
}

export function keyAccessDeniedResponse(ctx, requested) {
  log.warn("AUTH", `key-access: key "${ctx.keyName}" denied "${requested}"`);
  return errorResponse(HTTP_STATUS.FORBIDDEN, keyAccessDeniedMessage(requested));
}

export function enforceProviderRouting(ctx, provider) {
  if (ctx?.denied) return ctx.denied;
  return ctx && providerRule(ctx.routing, resolveProviderId(provider)) === null
    ? keyAccessDeniedResponse(ctx, provider) : null;
}

export async function isRestrictedKeyModelAllowed(ctx, requested) {
  if (typeof requested !== "string" || !requested) return false;
  const sets = await getAllowSets(ctx);
  const comboModels = await getComboModels(requested);
  return comboModels ? sets.combos.has(lower(requested)) : isModelStringAllowed(ctx, requested);
}

/**
 * Gate for endpoints whose `model` may be a combo or a model (chat, image, tts).
 * Call with the requested string BEFORE combo expansion.
 * @returns {Promise<Response|null>} a 403 Response, or null when allowed.
 */
export async function enforceKeyAccess(ctx, requested) {
  if (!ctx) return null;
  if (ctx.denied) return ctx.denied;
  if (!ctx.restricted) return null;
  return await isRestrictedKeyModelAllowed(ctx, requested)
    ? null
    : keyAccessDeniedResponse(ctx, String(requested ?? ""));
}

/**
 * Gate for endpoints that resolve a single provider/model themselves
 * (embeddings, stt, systemone, video, Gemini-native TTS). A missing model
 * (e.g. a multipart video body we do not parse) is denied for restricted keys:
 * an unverifiable target is not an allowed one.
 */
export async function enforceKeyAccessResolved(ctx, requested, provider, model) {
  if (!ctx) return null;
  const denied = enforceProviderRouting(ctx, provider);
  if (denied) return denied;
  if (!ctx.restricted) return null;
  const label = requested || (provider ? `${provider}/${model ?? ""}` : "");
  if (!provider || !model) return keyAccessDeniedResponse(ctx, label);
  const sets = await getAllowSets(ctx);
  return sets.models.has(canonicalModel(provider, model)) ? null : keyAccessDeniedResponse(ctx, label);
}

/**
 * Gate for search/fetch, where the provider IS the model.
 * @param {string[]|null} comboModels - routing's own combo resolution for `requested`
 */
export async function enforceKeyAccessProvider(ctx, requested, comboModels) {
  if (!ctx) return null;
  if (ctx.denied) return ctx.denied;
  const denied = !comboModels && enforceProviderRouting(ctx, requested);
  if (denied) return denied;
  if (!ctx.restricted) return null;
  if (typeof requested !== "string" || !requested) return keyAccessDeniedResponse(ctx, String(requested ?? ""));
  const sets = await getAllowSets(ctx);
  const allowed = comboModels
    ? sets.combos.has(lower(requested))
    : sets.providers.has(lower(resolveProviderId(requested)));
  return allowed ? null : keyAccessDeniedResponse(ctx, requested);
}

/**
 * Capacity-adapter models are appended by the gateway, not chosen by the
 * client. For a restricted key keep only the adapter models the key may call
 * directly; the original targets (already gated) are always kept. Dropping a
 * model just shortens the fallback list, so combo failover is unaffected.
 */
export async function filterAdapterModels(ctx, augmented, original) {
  if (!ctx?.restricted || !Array.isArray(augmented)) return augmented;
  const keep = new Set(original || []);
  const out = [];
  for (const m of augmented) {
    if (keep.has(m) || await isModelStringAllowed(ctx, m)) out.push(m);
    else log.info("AUTH", `key-access: key "${ctx.keyName}" skips adapter model "${m}" (not allowed)`);
  }
  return out;
}

/** /v1/models: a restricted key sees only the combos and models it may call. */
export async function filterModelsListForKey(ctx, list) {
  if ((!ctx?.restricted && (!ctx?.routing || ctx.routing.mode === "inherit")) || !Array.isArray(list)) return list;
  const sets = ctx.restricted ? await getAllowSets(ctx) : null;
  const out = [];
  for (const entry of list) {
    if (!entry?.id) continue;
    if (entry.owned_by === KEY_ACCESS_COMBO_OWNER) {
      if ((!sets || sets.combos.has(lower(entry.id))) && await comboHasProvider(ctx, entry.id, new Set())) out.push(entry);
      continue;
    }
    const info = await getModelInfo(entry.id);
    if (!info?.provider) continue;
    if (providerRule(ctx.routing, resolveProviderId(info.provider)) === null) continue;
    if (!sets) { out.push(entry); continue; }
    if (KEY_ACCESS_PROVIDER_AS_MODEL_KINDS.includes(entry.kind)) {
      if (sets.providers.has(lower(info.provider))) out.push(entry);
      continue;
    }
    if (sets.models.has(canonicalModel(info.provider, info.model))) out.push(entry);
  }
  return out;
}

async function comboHasProvider(ctx, name, seen) {
  if (!ctx.routing || ctx.routing.mode === "inherit") return true;
  if (seen.has(name)) return false;
  seen.add(name);
  const members = await getComboModels(name);
  if (!members) {
    const info = await getModelInfo(name);
    return !!info?.provider && providerRule(ctx.routing, resolveProviderId(info.provider)) !== null;
  }
  for (const m of members) if (await comboHasProvider(ctx, m, seen)) return true;
  return false;
}
