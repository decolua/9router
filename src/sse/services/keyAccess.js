import { parseModelReference, formatModelReference } from "open-sse/utils/modelReference.js";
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

/**
 * The client key, read from the same places and in the same order as the
 * middleware (src/dashboardGuard.js) reads the key it authorizes a remote
 * /v1 call with: Bearer, x-api-key, x-goog-api-key, ?key=. Handlers' own
 * extractApiKey() only reads the first two, so using it here would let a
 * restricted key sent as x-goog-api-key look like "no key" (= unrestricted).
 */
export function extractClientApiKey(request) {
  const headers = request?.headers;
  if (!headers?.get) return null;
  const auth = headers.get("Authorization");
  if (auth?.startsWith("Bearer ")) return auth.slice(7);
  const xApiKey = headers.get("x-api-key");
  if (xApiKey) return xApiKey;
  const googKey = headers.get("x-goog-api-key");
  if (googKey) return googKey;
  try {
    return new URL(request.url).searchParams.get("key") || null;
  } catch {
    return null;
  }
}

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
  const denied = await checkKeyLimits(record);
  const restricted = !!record.access?.restricted;
  if (!restricted && !denied) return null;
  return {
    keyId: record.id,
    keyName: record.name || record.id,
    restricted,
    denied,
    allow: record.access?.allow || [],
    requestConnectionId: request?.headers?.get("x-connection-id")?.trim() || null,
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
    if (info?.provider && info.model) {
      models.add(formatModelReference(canonicalModel(info.provider, info.model), info.connectionId));
    }
    const reference = parseModelReference(entry);
    if (!reference.model.includes("/")) providers.add(formatModelReference(lower(resolveProviderId(reference.model)), reference.connectionId));
  }
  ctx._sets = { combos, models, providers };
  return ctx._sets;
}

async function isModelStringAllowed(ctx, requested) {
  const sets = await getAllowSets(ctx);
  const info = await getModelInfo(requested);
  // provider null ⇔ an existing combo with no members (routes nowhere).
  if (!info?.provider) return sets.combos.has(lower(requested));
  const canonical = canonicalModel(info.provider, info.model);
  const connectionId = info.connectionId || ctx.requestConnectionId;
  return sets.models.has(canonical) || (connectionId && sets.models.has(formatModelReference(canonical, connectionId)));
}

export function keyAccessDeniedResponse(ctx, requested) {
  log.warn("AUTH", `key-access: key "${ctx.keyName}" denied "${requested}"`);
  return errorResponse(HTTP_STATUS.FORBIDDEN, keyAccessDeniedMessage(requested));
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
export async function enforceKeyAccessResolved(ctx, requested, provider, model, connectionId = null) {
  if (!ctx) return null;
  if (ctx.denied) return ctx.denied;
  if (!ctx.restricted) return null;
  const label = requested || (provider ? `${provider}/${model ?? ""}` : "");
  if (!provider || !model) return keyAccessDeniedResponse(ctx, label);
  const sets = await getAllowSets(ctx);
  const resolved = requested ? await getModelInfo(requested) : null;
  const canonical = canonicalModel(provider, model);
  const account = connectionId || resolved?.connectionId || ctx.requestConnectionId;
  return sets.models.has(canonical) || (account && sets.models.has(formatModelReference(canonical, account)))
    ? null : keyAccessDeniedResponse(ctx, label);
}

/**
 * Gate for search/fetch, where the provider IS the model.
 * @param {string[]|null} comboModels - routing's own combo resolution for `requested`
 */
export async function enforceKeyAccessProvider(ctx, requested, comboModels) {
  if (!ctx) return null;
  if (ctx.denied) return ctx.denied;
  if (!ctx.restricted) return null;
  if (typeof requested !== "string" || !requested) return keyAccessDeniedResponse(ctx, String(requested ?? ""));
  const sets = await getAllowSets(ctx);
  const reference = parseModelReference(requested);
  const provider = lower(resolveProviderId(reference.model));
  const account = reference.connectionId || ctx.requestConnectionId;
  const allowed = comboModels
    ? sets.combos.has(lower(requested))
    : sets.providers.has(provider) || (account && sets.providers.has(formatModelReference(provider, account)));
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
  if (!ctx?.restricted || !Array.isArray(list)) return list;
  const sets = await getAllowSets(ctx);
  const out = [];
  for (const entry of list) {
    if (!entry?.id) continue;
    if (entry.owned_by === KEY_ACCESS_COMBO_OWNER) {
      if (sets.combos.has(lower(entry.id))) out.push(entry);
      continue;
    }
    const info = await getModelInfo(entry.id);
    if (!info?.provider) continue;
    if (KEY_ACCESS_PROVIDER_AS_MODEL_KINDS.includes(entry.kind)) {
      if (sets.providers.has(lower(info.provider))) out.push(entry);
      continue;
    }
    const canonical = canonicalModel(info.provider, info.model);
    if (sets.models.has(canonical)) out.push(entry);
    else for (const rule of sets.models) {
      if (rule.startsWith(`${canonical}@`)) out.push({ ...entry, id: formatModelReference(entry.id, rule.slice(canonical.length + 1)) });
    }
  }
  return out;
}

/** Candidate constraints are checked by the selector on every retry. null means any account. */
export async function getAllowedConnectionIds(ctx, provider, model) {
  if (!ctx) return null;
  const { models } = await getAllowSets(ctx);
  const canonical = canonicalModel(provider, model);
  if (models.has(canonical)) return null;
  return new Set([...models].filter(rule => rule.startsWith(`${canonical}@`)).map(rule => rule.slice(canonical.length + 1)));
}

/** Polling has no model payload. Restrict it to accounts explicitly accessible for this provider. */
export async function getProviderAllowedConnectionIds(ctx, provider) {
  if (!ctx) return null;
  const { models } = await getAllowSets(ctx);
  const prefix = `${lower(provider)}/`;
  const ids = new Set();
  for (const rule of models) {
    if (!rule.startsWith(prefix)) continue;
    const info = await getModelInfo(rule);
    if (!info.connectionId) return null;
    ids.add(info.connectionId);
  }
  return ids;
}

export async function getAllowedProviderConnectionIds(ctx, provider) {
  if (!ctx) return null;
  const { providers } = await getAllowSets(ctx);
  const canonical = lower(provider);
  if (providers.has(canonical)) return null;
  return new Set([...providers].filter(rule => rule.startsWith(`${canonical}@`)).map(rule => rule.slice(canonical.length + 1)));
}
