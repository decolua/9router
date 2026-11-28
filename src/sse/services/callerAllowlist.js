// Caller allowlist for the model-discovery endpoints.
//
// /v1/models and friends are cheap but they leak the full catalog to anyone who
// can reach the port, including callers that hold no usable key. Operators can
// restrict who may enumerate the catalog without restricting inference.
//
// Settings (`settings` row, JSON blob):
//   modelListAllowlist: string[]  — API keys (or apiKey ids/names) allowed to list
//                                   models. Empty/absent = everyone (historical).
//   modelListAllowlistEnforce: bool — when true, non-listed callers get 403
//                                   instead of the catalog being trimmed.
//
// Keys are matched on the resolved apiKey record when available, else on the raw
// Authorization token so a not-yet-registered key can still be granted access.

function normalizeEntry(value) {
  return String(value || "").trim();
}

function extractBearer(request) {
  const header = request?.headers?.get?.("authorization") || request?.headers?.get?.("x-api-key") || "";
  if (!header) return null;
  return header.replace(/^Bearer\s+/i, "").trim() || null;
}

export function isCallerAllowed(request, settings, apiKeyRecord = null) {
  const list = Array.isArray(settings?.modelListAllowlist)
    ? settings.modelListAllowlist.map(normalizeEntry).filter(Boolean)
    : [];
  if (!list.length) return true;

  const token = extractBearer(request);
  if (!token) return false;
  if (list.includes(token)) return true;
  const key = apiKeyRecord?.key || token;
  if (key && list.includes(key)) return true;
  if (apiKeyRecord?.id && list.includes(String(apiKeyRecord.id))) return true;
  if (apiKeyRecord?.name && list.includes(apiKeyRecord.name)) return true;
  return false;
}

/** 403 response body used when enforce is on, or null when the caller passes. */
export function callerAllowlistDenial(request, settings, apiKeyRecord = null) {
  if (!settings?.modelListAllowlistEnforce) return null;
  if (isCallerAllowed(request, settings, apiKeyRecord)) return null;
  return {
    error: {
      message: "This API key is not allowed to list models.",
      type: "permission_error",
      code: "model_list_forbidden",
    },
  };
}

export default { isCallerAllowed, callerAllowlistDenial };
