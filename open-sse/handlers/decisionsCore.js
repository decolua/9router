import { createErrorResult, parseUpstreamError, formatProviderError } from "../utils/error.js";
import { HTTP_STATUS, FETCH_CONNECT_TIMEOUT_MS } from "../config/runtimeConfig.js";
import { PROVIDER_MEDIA } from "../providers/index.js";
import { getModelUpstreamId } from "../config/providerModels.js";
import { buildCompatibleEndpointUrl, mergeCustomHeaders } from "../utils/compatibleHeaders.js";

/**
 * Validate Decisions request payload at the trust boundary.
 * Supports both OpenAI Decisions (`{ input, predicate }`) and System One-over-`/decisions`
 * (`{ state, questions }` / `{ state, fields }`, e.g. Yupi / LiteLLM).
 */
export function validateDecisionsPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return "Invalid JSON object body";
  }
  const hasState = body.state !== undefined && body.state !== null;
  const hasInput = body.input !== undefined && body.input !== null;
  const hasQuestions =
    Boolean(body.questions) &&
    typeof body.questions === "object" &&
    (Array.isArray(body.questions) ? body.questions.length > 0 : Object.keys(body.questions).length > 0);
  const hasFields = Boolean(body.fields) && typeof body.fields === "object" && !Array.isArray(body.fields);
  const hasPredicate = typeof body.predicate === "string" && body.predicate.trim().length > 0;

  if (!hasState && !hasInput) {
    return "Missing required field: input or state";
  }
  if (!hasQuestions && !hasFields && !hasPredicate) {
    return "Missing required field: predicate, questions, or fields";
  }
  return null;
}

/**
 * Core Decisions handler — forwards decision payloads to `POST /v1/decisions`
 * on compatible provider nodes (e.g. LiteLLM, Yupi) or providers declaring
 * `decisionsConfig`.
 *
 * @returns {Promise<{ success: boolean, response: Response, usage?: object, status?: number, error?: string }>}
 */
export async function handleDecisionsCore({
  body,
  modelInfo,
  credentials,
  log,
  onRequestSuccess,
}) {
  const { provider, model, upstreamModelId: customUpstreamModelId } = modelInfo;
  const cfg = PROVIDER_MEDIA[provider]?.decisionsConfig;
  const isCompatNode = typeof provider === "string" && provider.startsWith("openai-compatible-");
  const targetUrl = cfg?.baseUrl
    ? (buildCompatibleEndpointUrl(credentials?.providerSpecificData?.baseUrl || cfg.baseUrl, cfg.path || "/decisions"))
    : (isCompatNode ? buildCompatibleEndpointUrl(credentials?.providerSpecificData?.baseUrl, "/decisions") : null);

  if (!targetUrl) {
    return createErrorResult(
      HTTP_STATUS.BAD_REQUEST,
      `Provider '${provider}' does not support Decisions API.`
    );
  }

  const payloadError = validateDecisionsPayload(body);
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

  log?.debug?.("DECISIONS", `${provider.toUpperCase()} | ${model} -> ${targetUrl}`);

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
    log?.debug?.("DECISIONS", `Fetch error: ${errMsg}`);
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, errMsg);
  }

  if (!providerResponse.ok) {
    const { statusCode, message } = await parseUpstreamError(providerResponse);
    const errMsg = formatProviderError(new Error(message), provider, model, statusCode);
    log?.debug?.("DECISIONS", `Provider error: ${errMsg}`);
    return createErrorResult(statusCode, errMsg);
  }

  let responseBody;
  try {
    responseBody = await providerResponse.json();
  } catch {
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, `Invalid JSON response from ${provider}`);
  }

  if (onRequestSuccess) await onRequestSuccess();

  const usage = responseBody?.usage || responseBody?.result?.usage;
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
