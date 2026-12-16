import { createErrorResult, parseUpstreamError, formatProviderError } from "../utils/error.js";
import { HTTP_STATUS, FETCH_CONNECT_TIMEOUT_MS } from "../config/runtimeConfig.js";
import { PROVIDER_MEDIA } from "../providers/index.js";
import { getModelMeta, getModelUpstreamId } from "../config/providerModels.js";
import { generateSessionId } from "../executors/opencode-zen.js";
import patchedFetch, { proxyAwareFetch } from "../utils/proxyFetch.js";

const OPENCODE_PROVIDERS = new Set(["opencode", "opencode-zen"]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate System One request payload at the trust boundary.
 * Decision models (Clef, Jev, Drex) take `questions`; extraction models such as
 * Cloudflare `@cf/cloudflare/clairic` declare `payloadShape: "fields"` and take
 * `fields` instead. Unregistered custom models accept either map shape.
 */
export function validateSystemonePayload(body, provider, model, customPayloadShape = null) {
  if (!body || body.state === undefined || body.state === null) {
    return "Missing required field: state";
  }
  const meta = provider && model ? getModelMeta(provider, model) : null;
  const shape = customPayloadShape || meta?.payloadShape || (meta ? "questions" : null);
  if (shape === "fields") {
    if (!isPlainObject(body.fields)) {
      return "Missing required field: fields";
    }
    return null;
  }
  if (shape === "questions") {
    if (!isPlainObject(body.questions)) {
      return "Missing required field: questions";
    }
    return null;
  }
  if (!isPlainObject(body.questions) && !isPlainObject(body.fields)) {
    return "Missing required field: questions";
  }
  return null;
}

/**
 * Resolve the System One URL. A saved host override is joined with the registry
 * `path` (e.g. "/v1/systemone") without doubling a "/v1" or "/v1/systemone" the
 * user already included. Without `path`, the override is used as a full URL.
 */
export function buildSystemoneUrl(override, cfg) {
  const base = override?.trim();
  if (!base) return cfg?.baseUrl;
  if (!cfg?.path) return base;
  const host = base.replace(/\/+$/, "");
  const path = cfg.path.replace(/\/+$/, "");
  if (host.endsWith(path)) return host;
  const prefix = path.slice(0, path.lastIndexOf("/"));
  if (prefix && host.endsWith(prefix)) return host + path.slice(prefix.length);
  return host + path;
}

/**
 * Core System One (Jev) handler — native decision payload pass-through.
 * URL/headers come from the registry's systemoneConfig; body and JSON response
 * are forwarded untouched (decision models have no chat translation layer), except that
 * Cloudflare's { result } envelope is unwrapped.
 *
 * @returns {Promise<{ success: boolean, response: Response, usage?: object, status?: number, error?: string }>}
 */
export async function handleSystemoneCore({
  body,
  modelInfo,
  credentials,
  log,
  onRequestSuccess,
  signal = null,
  timeoutMs = FETCH_CONNECT_TIMEOUT_MS,
  fetchImpl = null,
}) {
  const { provider, model, upstreamModelId: customUpstreamModelId, payloadShape: customPayloadShape } = modelInfo;
  const cfg = PROVIDER_MEDIA[provider]?.systemoneConfig;
  let targetUrl = buildSystemoneUrl(credentials?.providerSpecificData?.baseUrl, cfg);
  if (!targetUrl) {
    return createErrorResult(
      HTTP_STATUS.BAD_REQUEST,
      `Provider '${provider}' does not support System One.`
    );
  }
  // Cloudflare-style endpoints embed the account and model in the path.
  if (targetUrl.includes("{accountId}")) {
    const accountId = credentials?.providerSpecificData?.accountId;
    if (!accountId) {
      return createErrorResult(
        HTTP_STATUS.BAD_REQUEST,
        `Provider '${provider}' requires accountId in providerSpecificData.`
      );
    }
    targetUrl = targetUrl.replace("{accountId}", accountId);
  }
  if (targetUrl.includes("{model}")) {
    targetUrl = targetUrl.replace(/\{model\}/g, model);
  }

  // Validate input at the trust boundary; field/question schema details are upstream's job.
  const payloadError = validateSystemonePayload(body, provider, model, customPayloadShape);
  if (payloadError) {
    return createErrorResult(HTTP_STATUS.BAD_REQUEST, payloadError);
  }

  // noAuth free lanes carry accessToken "public" from the credential stub.
  const token = credentials?.apiKey || credentials?.accessToken;
  const headers = {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(cfg.headers || {}),
    // Zen lanes expect the official client session header; other providers don't need it.
    ...(OPENCODE_PROVIDERS.has(provider) ? { "x-opencode-session": generateSessionId() } : {}),
  };
  // Cloudflare validates the body model as a short selector (e.g. "clef", "clef-omni", "clairic"), not the full id.
  const customSelector = typeof customUpstreamModelId === "string" && customUpstreamModelId.trim()
    ? customUpstreamModelId.trim()
    : null;
  const requestBody = { ...body, model: customSelector || getModelUpstreamId(provider, model) || model };

  log?.debug?.("SYSTEMONE", `${provider.toUpperCase()} | ${model}`);

  const proxyOptions = {
    connectionProxyEnabled: credentials?.providerSpecificData?.connectionProxyEnabled === true,
    connectionProxyUrl: credentials?.providerSpecificData?.connectionProxyUrl || "",
    connectionNoProxy: credentials?.providerSpecificData?.connectionNoProxy || "",
    vercelRelayUrl: credentials?.providerSpecificData?.vercelRelayUrl || "",
    proxyPoolId: credentials?.providerSpecificData?.connectionProxyPoolId || null,
    strictProxy: credentials?.providerSpecificData?.strictProxy === true,
  };
  const hasProxyOptions = Boolean(
    proxyOptions.connectionProxyEnabled ||
    proxyOptions.connectionProxyUrl ||
    proxyOptions.vercelRelayUrl ||
    proxyOptions.proxyPoolId ||
    proxyOptions.strictProxy
  );
  const executeFetch = (url, init) => {
    if (typeof fetchImpl === "function") {
      return fetchImpl(url, init, proxyOptions);
    }
    if (hasProxyOptions || globalThis.fetch === patchedFetch) {
      return proxyAwareFetch(url, init, proxyOptions);
    }
    return globalThis.fetch(url, init);
  };

  const controller = new AbortController();
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : FETCH_CONNECT_TIMEOUT_MS;
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`System One request timed out after ${effectiveTimeoutMs}ms`));
  }, effectiveTimeoutMs);

  const onParentAbort = () => {
    controller.abort(signal?.reason || new Error("System One request aborted"));
  };
  if (signal) {
    if (signal.aborted) {
      onParentAbort();
    } else {
      signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  let responseBody;
  try {
    let providerResponse;
    try {
      providerResponse = await executeFetch(targetUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(requestBody),
        redirect: "manual",
        signal: controller.signal,
      });
    } catch (error) {
      const isAborted = timedOut || error?.name === "AbortError" || error?.name === "TimeoutError" || controller.signal.aborted;
      const errorType = isAborted ? (timedOut ? "TIMEOUT" : "ABORTED") : "SOCKET_ERROR";
      const status = isAborted ? 504 : HTTP_STATUS.BAD_GATEWAY;
      const errMsg = formatProviderError(error, provider, model, status);
      log?.debug?.("SYSTEMONE", `Fetch error (${errorType}): ${errMsg}`);
      return { ...createErrorResult(status, errMsg), errorType };
    }

    if (providerResponse.status >= 300 && providerResponse.status < 400) {
      await providerResponse.body?.cancel?.().catch(() => {});
      const location = providerResponse.headers?.get?.("location") || null;
      log?.debug?.("SYSTEMONE", `Redirect ${providerResponse.status} -> ${location || "unknown"}`);
      return {
        ...createErrorResult(providerResponse.status, `Unexpected redirect (${providerResponse.status}) from ${provider}`),
        errorType: "REDIRECT_302",
        location,
      };
    }

    if (!providerResponse.ok) {
      try {
        const { statusCode, message } = await parseUpstreamError(providerResponse);
        const errMsg = formatProviderError(new Error(message), provider, model, statusCode);
        log?.debug?.("SYSTEMONE", `Provider error: ${errMsg}`);
        return createErrorResult(statusCode, errMsg);
      } catch (error) {
        if (timedOut || error?.name === "AbortError" || error?.name === "TimeoutError" || controller.signal.aborted) {
          const errorType = timedOut ? "TIMEOUT" : "ABORTED";
          return { ...createErrorResult(504, formatProviderError(error, provider, model, 504)), errorType };
        }
        return createErrorResult(providerResponse.status || HTTP_STATUS.BAD_GATEWAY, `Upstream error (${providerResponse.status}) from ${provider}`);
      }
    }

    try {
      responseBody = await providerResponse.json();
    } catch (error) {
      if (timedOut || error?.name === "AbortError" || error?.name === "TimeoutError" || controller.signal.aborted) {
        const errorType = timedOut ? "TIMEOUT" : "ABORTED";
        return { ...createErrorResult(504, formatProviderError(error, provider, model, 504)), errorType };
      }
      return createErrorResult(HTTP_STATUS.BAD_GATEWAY, `Invalid JSON response from ${provider}`);
    }
  } finally {
    clearTimeout(timeoutId);
    if (signal) {
      signal.removeEventListener("abort", onParentAbort);
    }
  }

  // Cloudflare's REST API wraps the answer as { result: {...}, success, errors, messages }.
  // Callers speak System One, so hand them the inner result like any other provider's.
  if (
    responseBody?.result &&
    typeof responseBody.result === "object" &&
    !Array.isArray(responseBody.result) &&
    ((responseBody.result.answers && !responseBody.answers) ||
      (responseBody.result.values && !responseBody.values))
  ) {
    responseBody = responseBody.result;
  }

  if (onRequestSuccess) await onRequestSuccess();

  const usage = responseBody?.usage;
  return {
    success: true,
    usage: usage
      ? { prompt_tokens: usage.input_tokens || 0, completion_tokens: usage.output_tokens || 0 }
      : null,
    response: new Response(JSON.stringify(responseBody), {
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      },
    }),
  };
}
