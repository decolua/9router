import { getSettings } from "@/lib/localDb";
import { FETCH_CONNECT_TIMEOUT_MS } from "open-sse/config/runtimeConfig.js";
import { errorResponse } from "open-sse/utils/error.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { clearAccountError, getProviderCredentials, isValidApiKey, markAccountUnavailable } from "./auth.js";
import { enforceKeyAccessResolved, extractClientApiKey, getKeyAccessContext } from "./keyAccess.js";

const headers = { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" };
export const nativeError = (status, message) => errorResponse(status, message, headers);

export function nativeOptions() {
  return new Response(null, { headers: {
    ...headers, "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "*",
  } });
}

// Callers supply a fixed provider endpoint and a validated payload. Neither
// client headers nor query parameters are copied to the provider.
export async function nativeModelRequest(request, provider, prepare) {
  const key = extractClientApiKey(request);
  if ((await getSettings()).requireApiKey && (!key || !await isValidApiKey(key))) {
    return nativeError(401, "An active 9Router API key is required");
  }
  let spec;
  try {
    spec = await prepare();
  } catch {
    return nativeError(400, "Invalid request body");
  }
  if (spec instanceof Response) return spec;
  const { model, requested, url, body, authorize, accept } = spec;
  const denied = await enforceKeyAccessResolved(await getKeyAccessContext(request), requested, provider, model);
  if (denied) return denied;

  const excluded = new Set();
  let failure;
  while (!request.signal.aborted) {
    const account = await getProviderCredentials(provider, excluded, model);
    if (!account || account.allRateLimited || excluded.has(account.connectionId)) {
      return failure ?? nativeError(account?.allRateLimited ? 429 : 503, "No available " + provider + " connection");
    }
    const auth = authorize(account);
    if (!auth) return nativeError(503, "Missing " + provider + " credentials");
    const route = account.providerSpecificData;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), FETCH_CONNECT_TIMEOUT_MS);
    try {
      const result = await proxyAwareFetch(url, {
        method: "POST", redirect: "error", cache: "no-store", body,
        headers: typeof body === "string" ? { ...auth, "Content-Type": "application/json" } : auth,
        signal: AbortSignal.any([request.signal, timeout.signal]),
      }, { ...route, proxyPoolId: route?.connectionProxyPoolId });
      if (!result.ok) {
        await result.body?.cancel().catch(() => {});
        const status = result.status >= 400 ? result.status : 502;
        const message = provider + " request failed";
        failure = nativeError(status, message);
        const retry = result.headers.get("retry-after");
        if (retry) failure.headers.set("Retry-After", retry);
        if (![401, 403, 429].includes(status) && status < 500) return failure;
        const fallback = await markAccountUnavailable(account.connectionId, status, message, provider, model);
        if (!fallback.shouldFallback) return failure;
        excluded.add(account.connectionId);
        continue;
      }

      const type = result.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
      const response = await accept(result, type, headers);
      if (!response) {
        await result.body?.cancel().catch(() => {});
        return nativeError(502, "Unexpected " + provider + " response");
      }
      await clearAccountError(account.connectionId, account, model);
      return response;
    } catch {
      return nativeError(request.signal.aborted ? 499 : timeout.signal.aborted ? 504 : 502, provider + " request interrupted");
    } finally {
      clearTimeout(timer);
    }
  }
  return nativeError(499, "Request cancelled");
}
