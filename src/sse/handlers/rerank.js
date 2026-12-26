import { getSettings } from "@/lib/localDb";
import { FETCH_CONNECT_TIMEOUT_MS, HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import cohere from "open-sse/providers/registry/cohere.js";
import voyage from "open-sse/providers/registry/voyage-ai.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { getProviderCredentials, isValidApiKey } from "../services/auth.js";
import { enforceKeyAccessResolved, extractClientApiKey, getKeyAccessContext } from "../services/keyAccess.js";
import { getModelInfo } from "../services/model.js";

const configs = new Map([
  [cohere.id, cohere.rerankConfig],
  [voyage.id, voyage.rerankConfig],
]);
const noStore = { "Cache-Control": "no-store" };

export async function handleRerank(request) {
  const key = extractClientApiKey(request);
  if ((await getSettings()).requireApiKey && !await isValidApiKey(key)) {
    return errorResponse(HTTP_STATUS.UNAUTHORIZED, "An active 9Router API key is required", noStore);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body", noStore);
  }
  if (typeof body?.model !== "string" || !body.model.trim() ||
      typeof body.query !== "string" || !body.query.trim() ||
      !Array.isArray(body.documents) || !body.documents.length ||
      !body.documents.every((document) => typeof document === "string")) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Rerank requires a model, a query and a non-empty array of document strings", noStore);
  }

  const { model: requestedModel, query, documents, ...options } = body;
  const { provider, model } = await getModelInfo(requestedModel);
  const config = configs.get(provider);
  if (!config || !/^rerank-[a-z0-9][a-z0-9.-]*$/.test(model)) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Use a Cohere or Voyage AI rerank model", noStore);
  }

  const denied = await enforceKeyAccessResolved(await getKeyAccessContext(request), requestedModel, provider, model);
  if (denied) return denied;

  if (Object.keys(options).some((option) => !config.options.includes(option))) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Unsupported option for the selected rerank provider", noStore);
  }

  const credentials = await getProviderCredentials(provider, null, model);
  if (credentials?.allRateLimited) {
    return unavailableResponse(HTTP_STATUS.RATE_LIMITED, "Rerank provider connections are temporarily unavailable",
      credentials.retryAfter, credentials.retryAfterHuman, { ...noStore, "Access-Control-Allow-Origin": "*" });
  }
  if (!credentials?.apiKey) {
    return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, `No API key configured for ${provider}`, noStore);
  }

  const headers = new Headers({
    Authorization: `Bearer ${credentials.apiKey}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  });
  for (const name of config.forwardHeaders || []) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  const timeout = AbortSignal.timeout(FETCH_CONNECT_TIMEOUT_MS);
  try {
    const upstream = await proxyAwareFetch(config.baseUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ model, query, documents, ...options }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([request.signal, timeout]),
    }, { ...credentials.providerSpecificData, proxyPoolId: credentials.providerSpecificData?.connectionProxyPoolId });

    if (!upstream.ok) {
      const retryAfter = upstream.headers.get("Retry-After");
      await upstream.body?.cancel().catch(() => {});
      const status = upstream.status >= 400 ? upstream.status : HTTP_STATUS.BAD_GATEWAY;
      return errorResponse(status, `${provider} rejected the rerank request`, {
        ...noStore,
        ...(retryAfter && { "Retry-After": retryAfter }),
      });
    }

    const result = await upstream.json();
    if (!Array.isArray(result?.[config.resultKey])) {
      return errorResponse(HTTP_STATUS.BAD_GATEWAY, `${provider} returned an invalid rerank response`, noStore);
    }
    return Response.json(result, { headers: { ...noStore, "Access-Control-Allow-Origin": "*" } });
  } catch {
    return timeout.aborted
      ? errorResponse(HTTP_STATUS.GATEWAY_TIMEOUT, `${provider} rerank request timed out`, noStore)
      : errorResponse(HTTP_STATUS.BAD_GATEWAY, `Could not complete the ${provider} rerank request`, noStore);
  }
}
