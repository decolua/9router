import { getSettings } from "@/lib/localDb";
import openai from "open-sse/providers/registry/openai.js";
import { FETCH_CONNECT_TIMEOUT_MS, HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { getProviderCredentials, isValidApiKey } from "../services/auth.js";
import { enforceKeyAccessResolved, extractClientApiKey, getKeyAccessContext } from "../services/keyAccess.js";

const { baseUrl, defaultModel, models } = openai.moderationConfig;
const noStore = { "Cache-Control": "no-store" };

function isImageUrl(value) {
  if (typeof value !== "string") return false;
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:" ||
      (protocol === "data:" && /^data:image\/[^;,]+;base64,.+/i.test(value));
  } catch {
    return false;
  }
}

function isModerationInput(input) {
  if (typeof input === "string") return true;
  if (!Array.isArray(input) || !input.length) return false;
  return input.every((item) => typeof item === "string") || input.every((item) => (
    item?.type === "text" && typeof item.text === "string" ||
    item?.type === "image_url" && isImageUrl(item.image_url?.url)
  ));
}

export async function handleModeration(request) {
  const key = extractClientApiKey(request);
  if ((await getSettings()).requireApiKey && !await isValidApiKey(key)) {
    return errorResponse(HTTP_STATUS.UNAUTHORIZED, "An active 9Router API key is required", noStore);
  }

  let body;
  try { body = await request.json(); } catch {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body", noStore);
  }
  if (!isModerationInput(body?.input)) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Expected input text, an array of strings, or an array of text and image objects", noStore);
  }

  const requestedModel = body.model === undefined ? defaultModel : body.model;
  const model = typeof requestedModel === "string" ? requestedModel.replace(/^openai\//, "") : null;
  if (!models.includes(model)) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Unknown OpenAI moderation model", noStore);
  }
  const denied = await enforceKeyAccessResolved(await getKeyAccessContext(request), requestedModel, openai.id, model);
  if (denied) return denied;

  const credentials = await getProviderCredentials(openai.id, null, model);
  if (credentials?.allRateLimited) {
    return unavailableResponse(HTTP_STATUS.RATE_LIMITED, "OpenAI moderation connections are temporarily unavailable",
      credentials.retryAfter, credentials.retryAfterHuman, { ...noStore, "Access-Control-Allow-Origin": "*" });
  }
  if (!credentials?.apiKey) {
    return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, "Configure an OpenAI API key in 9Router", noStore);
  }

  try {
    // Image URLs are passed to OpenAI. 9Router never retrieves the input image.
    const response = await proxyAwareFetch(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${credentials.apiKey}` },
      body: JSON.stringify({ model, input: body.input }),
      redirect: "error",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(FETCH_CONNECT_TIMEOUT_MS)]),
    }, { ...credentials.providerSpecificData, proxyPoolId: credentials.providerSpecificData?.connectionProxyPoolId });

    const headers = { ...noStore };
    for (const name of ["retry-after", "x-request-id"]) {
      const value = response.headers.get(name);
      if (value) headers[name] = value;
    }
    if (!response.ok) {
      await response.body?.cancel();
      return errorResponse(response.status >= 400 ? response.status : HTTP_STATUS.BAD_GATEWAY,
        "OpenAI moderation request failed", headers);
    }
    if (!response.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
      await response.body?.cancel();
      return errorResponse(HTTP_STATUS.BAD_GATEWAY, "OpenAI moderation returned an unexpected response", headers);
    }
    return new Response(response.body, {
      status: response.status,
      headers: { ...headers, "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
    });
  } catch {
    return errorResponse(HTTP_STATUS.BAD_GATEWAY, "OpenAI moderation endpoint unavailable", noStore);
  }
}
