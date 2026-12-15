// Meta AI (WhatsApp) executor — proxies chat completions to the wa-metaai
// sidecar (whatsmeow bridge with native bot-JID support). One virtual model:
// "meta-ai" (Llama-powered bot; the model choice belongs to the bot itself).
// Replies arrive as WhatsApp messages, so latency is seconds, not millis —
// the probe budget treats this provider as slow-fallback.
import { BaseExecutor } from "./base.js";
import { ensureSidecar } from "../../src/lib/wameta/sidecar.js";

export class WametaExecutor extends BaseExecutor {
  constructor() {
    super("wameta", {
      id: "wameta",
      baseUrl: "http://127.0.0.1:8790/v1/chat/completions",
    });
  }

  async execute({ model, body, stream, signal, log, proxyOptions = null }) {
    void model;
    void proxyOptions; // local sidecar: proxy hops never help
    const ensure = await ensureSidecar({ log });
    if (!ensure.running) {
      return {
        response: new Response(JSON.stringify({
          error: { message: `Meta AI sidecar not running: ${ensure.error || "unknown"}`, type: "upstream_error" },
        }), { status: 502, headers: { "Content-Type": "application/json" } }),
        url: ensure.base,
        headers: {},
        transformedBody: body,
      };
    }
    const url = `${ensure.base}/v1/chat/completions`;
    // The bridge speaks to a single bot chat: always force the virtual model id.
    const transformedBody = { ...body, model: "meta-ai", stream: !!stream };
    const headers = { ...this.buildHeaders({}, stream) };
    delete headers.Authorization;
    delete headers["x-api-key"];

    log?.debug?.("FETCH", `WAMETA → ${url} | stream=${!!stream}`);
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(transformedBody),
      signal,
    });
    return { response, url, headers, transformedBody };
  }
}

export default WametaExecutor;
