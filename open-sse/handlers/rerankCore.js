import { createErrorResult, parseUpstreamError, formatProviderError } from "../utils/error.js";
import { HTTP_STATUS, FETCH_CONNECT_TIMEOUT_MS } from "../config/runtimeConfig.js";
import { PROVIDER_MEDIA } from "../providers/index.js";
import { getModelUpstreamId } from "../config/providerModels.js";
import { buildCompatibleEndpointUrl, mergeCustomHeaders } from "../utils/compatibleHeaders.js";

/**
 * Validate Rerank request payload (`POST /v1/rerank`).
 */
export function validateRerankPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return "Invalid JSON object body";
  }
  if (typeof body.query !== "string" || body.query.trim().length === 0) {
    return "Missing required field: query";
  }
  if (!Array.isArray(body.documents) || body.documents.length === 0) {
    return "Missing required field: documents (must be a non-empty array)";
  }
  return null;
}

/**
 * Core Rerank handler — forwards Cohere/LiteLLM/Jina rerank payloads to
 * `POST /v1/rerank` on compatible provider nodes (e.g. LiteLLM) or providers
 * declaring `rerankConfig`.
 *
 * @returns {Promise<{ success: boolean, response: Response, usage?: object, status?: number, error?: string }>}
 */
export async function handleRerankCore({
  body,
  modelInfo,
  credentials,
  log,
  onRequestSuccess,
}) {
  const { provider, model, upstreamModelId: customUpstreamModelId } = modelInfo;
  const cfg = PROVIDER_MEDIA[provider]?.rerankConfig;
  const isCompatNode = typeof provider === "string" && provider.startsWith("openai-compatible-");
  const targetUrl = cfg?.baseUrl
    ? (buildCompatibleEndpointUrl(credentials?.providerSpecificData?.baseUrl || cfg.baseUrl, cfg.path || "/rerank"))
    : (isCompatNode ? buildCompatibleEndpointUrl(credentials?.providerSpecificData?.baseUrl, "/rerank") : null);

  if (!targetUrl) {
    return createErrorResult(
      HTTP_STATUS.BAD_REQUEST,
      `Provider '${provider}' does not support Rerank API.`
    );
  }

  const payloadError = validateRerankPayload(body);
  if (payloadError) {
    return createErrorResult(HTTP_STATUS.BAD_REQUEST, payloadError);
  }

  const token = credentials?.apiKey || credentials?.accessToken;
  const headers = {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(cfg?.headers || {}),
  };
  mergeCustomHeaders(headers, provider, credentials);

  const customSelector = typeof customUpstreamModelId === "string" && customUpstreamModelId.trim()
    ? customUpstreamModelId.trim()
    : null;
  const requestBody = {
    ...body,
    model: customSelector || getModelUpstreamId(provider, model) || model,
  };

  log?.debug?.("RERANK", `${provider.toUpperCase()} | ${model} -> ${targetUrl} | docs=${body.documents.length}`);

  let providerResponse;
  try {
    providerResponse = await fetch(targetUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(requestBody),
      ...(typeof AbortSignal?.timeout === "function"
        ? { signal: AbortSignal.timeout(FETCH_CONNECT_TIMEOUT_MS) }
        : {}),
    });
  } catch (error) {
    const errMsg = formatProviderError(error, provider, model, HTTP_STATUS.BAD_GATEWAY);
    log?.debug?.("RERANK", `Fetch error: ${errMsg}`);
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, errMsg);
  }

  if (!providerResponse.ok) {
    const { statusCode, message } = await parseUpstreamError(providerResponse);
    const errMsg = formatProviderError(new Error(message), provider, model, statusCode);
    log?.debug?.("RERANK", `Provider error: ${errMsg}`);
    return createErrorResult(statusCode, errMsg);
  }

  let responseBody;
  try {
    responseBody = await providerResponse.json();
  } catch {
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, `Invalid JSON response from ${provider}`);
  }

  if (onRequestSuccess) await onRequestSuccess();

  const metaTokens = responseBody?.meta?.tokens;
  const usage = responseBody?.usage || (metaTokens ? { prompt_tokens: metaTokens.input_tokens || 0, completion_tokens: metaTokens.output_tokens || 0 } : null);
  return {
    success: true,
    usage: usage
      ? {
          prompt_tokens: usage.prompt_tokens ?? usage.input_tokens ?? 0,
          completion_tokens: usage.completion_tokens ?? usage.output_tokens ?? 0,
        }
      : null,
    response: new Response(JSON.stringify(responseBody), {
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      },
    }),
  };
}
