// loopling video jobs — https://loopling.ai/developers/docs
//
// OpenRouter's shape: creation POSTs to the collection root, polls GET /{id}, response
// bodies pass through verbatim. Two additions to a creation:
//  - Idempotency-Key, the client's own or a new one per call. loopling makes one job per
//    key, so a POST the transport sends again is still one video and one charge.
//  - metadata.client, which names this app and nothing about the user.
import { randomUUID } from "node:crypto";

export default {
  buildRequest({ config, action, requestId, rawBody, idempotencyKey, token }) {
    const base = config.baseUrl.replace(/\/$/, "");
    const headers = { Accept: "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) };

    if (requestId) {
      return { method: "GET", url: `${base}/${encodeURIComponent(requestId)}`, headers };
    }
    if (action !== "generations") {
      return { error: `loopling video supports 'generations' only (got '${action}')` };
    }

    let body;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return { error: "loopling video requires a JSON body" };
    }
    return {
      method: "POST",
      url: base,
      headers: { ...headers, "Content-Type": "application/json", "Idempotency-Key": idempotencyKey || randomUUID() },
      body: JSON.stringify({ ...body, metadata: { client: "9router", ...body.metadata } }),
    };
  },
};
