import WebSocket from "ws";
import soniox from "../providers/registry/soniox.js";
import { createErrorResult } from "../utils/error.js";

export const sonioxModel = soniox.models[0].id;
export const socketOptions = { maxPayload: 2 * 1024 * 1024, perMessageDeflate: false, handshakeTimeout: 10000 };

export function requiresProxy(enabled, route = {}) {
  return Boolean(enabled || route.connectionProxyEnabled || route.connectionProxyPoolId || route.strictProxy ||
    route.vercelRelayUrl || route.baseUrl || process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.ALL_PROXY || process.env.all_proxy);
}

export function connectSoniox(key) {
  return new WebSocket(soniox.sttConfig.baseUrl, {
    ...socketOptions, headers: { Authorization: "Bearer " + key },
  });
}

// The file endpoint consumes final tokens only. Live clients receive the full
// token stream (including interim hypotheses) via the WebSocket endpoint.
export async function transcribeSonioxFile({ file, model, credentials, formData, signal, proxyOptions }, connect = connectSoniox) {
  if (model !== sonioxModel || !file?.size || typeof file.arrayBuffer !== "function") {
    return createErrorResult(400, "Expected a Soniox Realtime model and audio file");
  }
  if (file.size > 16 * 1024 * 1024) return createErrorResult(413, "Soniox upload exceeds 16 MiB");
  if (!credentials?.apiKey) return createErrorResult(401, "Missing Soniox key");
  if (requiresProxy(proxyOptions?.enabled, credentials.providerSpecificData)) {
    return createErrorResult(503, "Soniox requires a direct connection");
  }
  const bytes = Buffer.from(await file.arrayBuffer());
  const language = formData.get("language");
  return new Promise(resolve => {
    if (signal?.aborted) return resolve(createErrorResult(499, "Transcription cancelled"));
    const socket = connect(credentials.apiKey);
    let text = "";
    let closed = false;
    const abort = () => finish(499);
    const timer = setTimeout(() => finish(504), 120000);
    function finish(status) {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", abort);
      clearTimeout(timer);
      socket.close();
      resolve(status ? createErrorResult(status, "Soniox transcription interrupted") : {
        success: true, response: Response.json({ text }, { headers: { "Access-Control-Allow-Origin": "*" } }),
      });
    }
    signal?.addEventListener("abort", abort, { once: true });
    socket.on("error", () => finish(502));
    socket.on("close", () => finish(502));
    socket.on("open", () => {
      socket.send(JSON.stringify({ model, audio_format: "auto", ...(language && { language_hints: [language] }) }));
      for (let i = 0; i < bytes.length; i += 32768) socket.send(bytes.subarray(i, i + 32768));
      socket.send("");
    });
    socket.on("message", data => {
      try {
        const event = JSON.parse(data.toString());
        if (event.error_code) return finish(502);
        for (const token of event.tokens || []) {
          if (token.is_final && typeof token.text === "string" && !["<end>", "<fin>"].includes(token.text)) {
            text += token.text;
          }
        }
        if (event.finished) finish();
      } catch {
        finish(502);
      }
    });
  });
}
