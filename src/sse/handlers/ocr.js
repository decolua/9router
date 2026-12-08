import { getSettings } from "@/lib/localDb";
import mistral from "open-sse/providers/registry/mistral.js";
import { FETCH_CONNECT_TIMEOUT_MS, HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { getProviderCredentials, isValidApiKey } from "../services/auth.js";
import { enforceKeyAccessResolved, extractClientApiKey, getKeyAccessContext } from "../services/keyAccess.js";

const { baseUrl, defaultModel, models } = mistral.ocrConfig;
const noStore = { "Cache-Control": "no-store" };

function isOcrUrl(value, imageOnly) {
  if (typeof value !== "string") return false;
  try {
    const { protocol } = new URL(value);
    if (protocol === "http:" || protocol === "https:") return true;
    if (protocol !== "data:") return false;
    const prefix = imageOnly ? /^data:image\/[^;,]+;base64,.+/i : /^data:[^;,]+\/[^;,]+;base64,.+/i;
    return prefix.test(value);
  } catch {
    return false;
  }
}

function isOcrDocument(document) {
  if (!document || typeof document !== "object" || Array.isArray(document) || Object.hasOwn(document, "file_id")) return false;
  const { type, document_url: documentUrl, image_url: image } = document;
  if (documentUrl !== undefined && image !== undefined) return false;
  if (documentUrl !== undefined) return (type === undefined || type === "document_url") && isOcrUrl(documentUrl, false);
  const imageUrl = typeof image === "string" ? image : image?.url;
  return (type === undefined || type === "image_url") && isOcrUrl(imageUrl, true);
}

export async function handleOcr(request) {
  const key = extractClientApiKey(request);
  if ((await getSettings()).requireApiKey && !await isValidApiKey(key)) {
    return errorResponse(HTTP_STATUS.UNAUTHORIZED, "An active 9Router API key is required", noStore);
  }

  let body;
  try { body = await request.json(); } catch {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body", noStore);
  }
  if (!isOcrDocument(body?.document)) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Expected a document_url or image_url with an HTTP(S) URL or base64 data URL", noStore);
  }

  const requestedModel = body.model ?? defaultModel;
  const model = typeof requestedModel === "string" ? requestedModel.replace(/^mistral\//, "") : null;
  if (!models.includes(model)) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Unknown Mistral OCR model", noStore);
  }
  const denied = await enforceKeyAccessResolved(await getKeyAccessContext(request), requestedModel, mistral.id, model);
  if (denied) return denied;

  const credentials = await getProviderCredentials(mistral.id, null, model);
  if (credentials?.allRateLimited) {
    return unavailableResponse(HTTP_STATUS.RATE_LIMITED, "Mistral OCR connections are temporarily unavailable",
      credentials.retryAfter, credentials.retryAfterHuman, { ...noStore, "Access-Control-Allow-Origin": "*" });
  }
  if (!credentials?.apiKey) {
    return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, "Configure a Mistral API key in 9Router", noStore);
  }

  try {
    // Mistral retrieves the supplied document. The gateway only sends its native request body.
    const response = await proxyAwareFetch(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${credentials.apiKey}` },
      body: JSON.stringify({ ...body, model }),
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
        "Mistral OCR request failed", headers);
    }
    if (!response.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
      await response.body?.cancel();
      return errorResponse(HTTP_STATUS.BAD_GATEWAY, "Mistral OCR returned an unexpected response", headers);
    }
    return new Response(response.body, {
      status: response.status,
      headers: { ...headers, "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
    });
  } catch {
    return errorResponse(HTTP_STATUS.BAD_GATEWAY, "Mistral OCR endpoint unavailable", noStore);
  }
}
