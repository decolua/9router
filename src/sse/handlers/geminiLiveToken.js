import { getApiKeyByKey } from "@/lib/localDb";
import { checkKeyLimits, extractClientApiKey } from "../services/keyAccess.js";
import { getRealtimeProviderAccess } from "../services/realtimeAccess.js";
import { registerGeminiLiveToken } from "../services/geminiLiveTokens.js";

const TOKEN_URL = "https://generativelanguage.googleapis.com/v1beta/auth_tokens";
const DEFAULT_TOKEN_TTL = 30 * 60_000;
const MAX_TOKEN_TTL = 20 * 60 * 60_000;
const tokenResponseHeaders = { "Cache-Control": "no-store" };
const requestFields = new Map([
  ["bidiGenerateContentSetup", "bidiGenerateContentSetup"], ["bidi_generate_content_setup", "bidiGenerateContentSetup"],
  ["expireTime", "expireTime"], ["expire_time", "expireTime"],
  ["newSessionExpireTime", "newSessionExpireTime"], ["new_session_expire_time", "newSessionExpireTime"],
  ["fieldMask", "fieldMask"], ["field_mask", "fieldMask"], ["uses", "uses"],
]);

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function errorResponse(status, message) {
  return Response.json({ error: { code: status, message } }, { status, headers: tokenResponseHeaders });
}

function expiresAt(time, now, defaultTtl) {
  if (time === undefined) return now + defaultTtl;
  if (typeof time !== "string") return null;
  const timestamp = Date.parse(time);
  return timestamp > now && timestamp < now + MAX_TOKEN_TTL ? timestamp : null;
}

function parseTokenConfig(value, now) {
  if (!isObject(value)) return null;
  const config = {};
  for (const [key, fieldValue] of Object.entries(value)) {
    const field = requestFields.get(key);
    if (!field || Object.hasOwn(config, field)) return null;
    config[field] = fieldValue;
  }

  const setup = config.bidiGenerateContentSetup;
  const model = typeof setup?.model === "string" ? setup.model.replace(/^models\//, "") : "";
  if (!isObject(setup) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}$/.test(model)) return null;
  config.bidiGenerateContentSetup = { ...setup, model: `models/${model}` };

  if (config.uses !== undefined && (!Number.isInteger(config.uses) || config.uses < 0 || config.uses > 2 ** 31 - 1)) return null;
  const expiration = expiresAt(config.expireTime, now, DEFAULT_TOKEN_TTL);
  if (!expiration) return null;
  const newSessionExpiration = expiresAt(config.newSessionExpireTime, now, Math.min(60_000, expiration - now));
  if (!expiration || !newSessionExpiration || newSessionExpiration > expiration) return null;
  config.expireTime = new Date(expiration).toISOString();
  config.newSessionExpireTime = new Date(newSessionExpiration).toISOString();

  // An empty mask locks the whole setup. A partial mask must lock the model too.
  if (config.fieldMask !== undefined) {
    if (typeof config.fieldMask !== "string") return null;
    const fields = config.fieldMask.trim() ? config.fieldMask.split(",").map((field) => field.trim()) : [];
    if (fields.some((field) => !/^[A-Za-z][A-Za-z0-9_.]*$/.test(field))) return null;
    config.fieldMask = fields.length ? [...new Set(["model", ...fields])].join(",") : "";
  }
  return { config, model, expiresAt: expiration };
}

export async function createGeminiLiveToken(request) {
  const key = await getApiKeyByKey(extractClientApiKey(request));
  if (!key?.isActive) return errorResponse(401, "An active 9Router API key is required");
  const denied = await checkKeyLimits(key);
  if (denied) {
    denied.headers.set("Cache-Control", "no-store");
    return denied;
  }

  let value;
  try { value = await request.json(); } catch { return errorResponse(400, "Expected a JSON token request"); }
  const tokenRequest = parseTokenConfig(value, Date.now());
  if (!tokenRequest) return errorResponse(400, "Expected a valid token configuration with bidiGenerateContentSetup.model");
  const { config, model, expiresAt } = tokenRequest;
  const access = await getRealtimeProviderAccess(request, "gemini", model);
  if (access.status === 403) return errorResponse(403, "API key cannot access this model");
  if (access.status) return errorResponse(access.status, "Gemini connection unavailable");

  try {
    const response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": access.apiKey },
      body: JSON.stringify(config),
      redirect: "error",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return errorResponse(response.status, "Gemini could not create an ephemeral token");
    }
    const { name } = await response.json();
    if (!registerGeminiLiveToken(name, { keyId: key.id, connectionId: access.connectionId, model, expiresAt })) {
      return errorResponse(502, "Gemini did not return a usable ephemeral token");
    }
    return Response.json({ name }, { status: response.status, headers: tokenResponseHeaders });
  } catch {
    return errorResponse(502, "Gemini token endpoint unavailable");
  }
}
