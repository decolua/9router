// Kilo Free executor — anonymous OpenAI-compatible passthrough to the Kilo
// Gateway. No auth header at all: the gateway serves :free models (and the
// kilo-auto/* routers) without credentials (verified live 2026-12-14).
import { BaseExecutor } from "./base.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";

export class KiloFreeExecutor extends BaseExecutor {
  constructor() {
    super("kfree", {
      id: "kfree",
      baseUrl: "https://api.kilo.ai/api/gateway/chat/completions",
      noAuth: true,
    });
  }

  async execute({ model, body, stream, signal, log, proxyOptions = null }) {
    const url = this.buildUrl();
    // Route the exact model id the caller asked for (prefix already stripped
    // by the pipeline). The gateway auto-routes kilo-auto/* itself.
    const transformedBody = { ...body, model };
    const headers = { ...this.buildHeaders({}, stream) };
    delete headers.Authorization;
    delete headers["x-api-key"];

    log?.debug?.("FETCH", `KILO-FREE → ${url} | model=${model}`);
    const response = await proxyAwareFetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(transformedBody),
      signal,
    }, proxyOptions);

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      log?.info?.("KILO-FREE", `upstream ${response.status}: ${text.slice(0, 200)}`);
      // Surface a readable error; a drained body would break passthrough.
      return {
        response: new Response(JSON.stringify({
          error: { message: `Kilo Gateway ${response.status}: ${text.slice(0, 300) || "(no body)"}`, type: "upstream_error" },
        }), { status: response.status, headers: { "Content-Type": "application/json" } }),
        url,
        headers,
        transformedBody,
      };
    }
    return { response, url, headers, transformedBody };
  }
}

export default KiloFreeExecutor;
