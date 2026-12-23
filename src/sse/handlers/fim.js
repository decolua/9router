import { getSettings } from "@/lib/localDb";
import { saveRequestUsage } from "@/lib/usageDb.js";
import { FETCH_CONNECT_TIMEOUT_MS, HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import mistral from "open-sse/providers/registry/mistral.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { parseSSELine } from "open-sse/utils/streamHelpers.js";
import { clearAccountError, getProviderCredentials, isValidApiKey, markAccountUnavailable } from "../services/auth.js";
import { enforceKeyAccessResolved, extractClientApiKey, getKeyAccessContext } from "../services/keyAccess.js";

const { baseUrl, defaultModel } = mistral.fimConfig;
const headers = { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" };
const options = ["prompt", "suffix", "max_tokens", "min_tokens", "temperature", "top_p", "stop",
  "random_seed", "stream", "prompt_cache_key"];

function recordUsage(context, usage) {
  if (!usage || usage.estimated) return;
  const { prompt_tokens, completion_tokens } = usage;
  if (![prompt_tokens, completion_tokens].every((n) => Number.isSafeInteger(n) && n >= 0)) return;
  const tokens = { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens };
  saveRequestUsage({ ...context, tokens, status: "success" }).catch(() => {});
}

// Inspect complete data lines for the final usage report. Preserve the original
// bytes, including split UTF-8 characters, comments and the [DONE] marker.
function trackStream(context) {
  const decoder = new TextDecoder();
  let pending = "";
  let usage;
  function inspect(line) {
    if (!line.startsWith("data:")) return;
    const chunk = parseSSELine(line);
    if (chunk?.usage) usage = chunk.usage;
  }
  return new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
      pending = lines.pop();
      for (const line of lines) inspect(line);
      if (pending.length > 1024 * 1024) pending = "";
    },
    flush() {
      inspect(pending + decoder.decode());
      recordUsage(context, usage);
    },
  });
}

export async function handleFim(request) {
  const apiKey = extractClientApiKey(request);
  if ((await getSettings()).requireApiKey && !await isValidApiKey(apiKey)) {
    return errorResponse(HTTP_STATUS.UNAUTHORIZED, "An active 9Router API key is required", headers);
  }
  let body;
  try { body = await request.json(); } catch {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body", headers);
  }
  if (typeof body?.prompt !== "string" || (body.suffix != null && typeof body.suffix !== "string") ||
      (body.stream !== undefined && typeof body.stream !== "boolean")) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Expected a string prompt, optional string suffix and boolean stream", headers);
  }
  const requested = body.model === undefined ? defaultModel : body.model;
  const provider = mistral.id;
  if (requested !== defaultModel && requested !== `${provider}/${defaultModel}`) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, `Use ${provider}/${defaultModel} for FIM completions`, headers);
  }
  const denied = await enforceKeyAccessResolved(await getKeyAccessContext(request), requested, provider, defaultModel);
  if (denied) return denied;

  const payload = { model: defaultModel };
  for (const field of options) if (Object.hasOwn(body, field)) payload[field] = body[field];
  const type = body.stream ? "text/event-stream" : "application/json";
  const excluded = new Set();
  let failure;
  while (!request.signal.aborted) {
    const account = await getProviderCredentials(provider, excluded, defaultModel);
    if (account?.allRateLimited) {
      return failure ?? unavailableResponse(HTTP_STATUS.RATE_LIMITED, "Mistral connections are temporarily unavailable",
        account.retryAfter, account.retryAfterHuman, headers);
    }
    if (!account?.apiKey || excluded.has(account.connectionId)) {
      return failure ?? errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, "Configure a Mistral API key in 9Router", headers);
    }

    const { connectionId, providerSpecificData } = account;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), FETCH_CONNECT_TIMEOUT_MS);
    timer.unref();
    try {
      const response = await proxyAwareFetch(baseUrl, {
        method: "POST", redirect: "error", cache: "no-store",
        headers: { Authorization: `Bearer ${account.apiKey}`, "Content-Type": "application/json", Accept: type },
        body: JSON.stringify(payload), signal: AbortSignal.any([request.signal, deadline.signal]),
      }, { ...providerSpecificData, proxyPoolId: providerSpecificData?.connectionProxyPoolId });
      clearTimeout(timer);
      const resultHeaders = { ...headers };
      for (const name of ["x-request-id", "retry-after"]) {
        const value = response.headers.get(name);
        if (value) resultHeaders[name] = value;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        const status = response.status >= 400 ? response.status : HTTP_STATUS.BAD_GATEWAY;
        const message = "Mistral FIM request failed";
        failure = errorResponse(status, message, resultHeaders);
        if (![401, 403, 429].includes(status) && status < 500) return failure;
        const { shouldFallback } = await markAccountUnavailable(connectionId, status, message, provider, defaultModel);
        if (!shouldFallback) return failure;
        excluded.add(connectionId);
        continue;
      }

      if (!response.body || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== type) {
        await response.body?.cancel().catch(() => {});
        return errorResponse(HTTP_STATUS.BAD_GATEWAY, "Unexpected Mistral FIM response", headers);
      }
      const context = { provider, model: defaultModel, connectionId, apiKey, endpoint: new URL(request.url).pathname };
      const result = { headers: { ...resultHeaders, "Content-Type": type } };
      if (body.stream) {
        await clearAccountError(connectionId, account, defaultModel);
        return new Response(response.body.pipeThrough(trackStream(context)), result);
      }
      const json = await response.json();
      if (!Array.isArray(json?.choices)) return errorResponse(HTTP_STATUS.BAD_GATEWAY, "Invalid Mistral FIM completion", headers);
      await clearAccountError(connectionId, account, defaultModel);
      recordUsage(context, json.usage);
      return Response.json(json, result);
    } catch {
      return deadline.signal.aborted
        ? errorResponse(HTTP_STATUS.GATEWAY_TIMEOUT, "Mistral FIM request timed out", headers)
        : errorResponse(HTTP_STATUS.BAD_GATEWAY, "Mistral FIM endpoint unavailable", headers);
    } finally {
      clearTimeout(timer);
    }
  }
  return errorResponse(HTTP_STATUS.REQUEST_TIMEOUT, "FIM request cancelled", headers);
}
