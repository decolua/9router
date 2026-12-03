import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { getProviderCredentials } from "@/sse/services/auth.js";
import { checkAndRefreshToken } from "@/sse/services/tokenRefresh.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy.js";
import { getDisabledModels } from "@/lib/disabledModelsDb";

const UPSTREAM = "https://chatgpt.com/backend-api/read-aloud/synthesize";
const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
const MAX_CHARS = 4096;

class SpeechError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function readAudio(body, signal) {
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_AUDIO_BYTES) throw new SpeechError(502, "Codex Read Aloud audio exceeds size limit");
      chunks.push(value);
    }
    if (!size) throw new SpeechError(502, "Codex Read Aloud returned empty audio");
    return Buffer.concat(chunks, size);
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

// Experimental, undocumented ChatGPT endpoint; not the OpenAI audio API.
export async function handleCodexSpeech(body, request) {
  try {
    if (Object.keys(body).some((field) => !["model", "input"].includes(field)) || new URL(request.url).searchParams.has("response_format")) {
      throw new SpeechError(400, "Codex Read Aloud accepts only model and input");
    }
    const text = typeof body.input === "string" ? body.input.replace(/\s+/gu, " ").trim() : "";
    if (!text || Array.from(text).length > MAX_CHARS) throw new SpeechError(400, `input must be 1-${MAX_CHARS} characters`);
    const disabled = await getDisabledModels();
    if (disabled.cx?.includes("speak") || disabled.codex?.includes("speak")) throw new SpeechError(404, "Codex Read Aloud is disabled");
    let credentials = await getProviderCredentials("codex", null, "speak");
    if (credentials?.allRateLimited) throw new SpeechError(429, "Codex Read Aloud is rate limited");
    if (credentials?.authType !== "oauth") throw new SpeechError(503, "An eligible Codex OAuth account is required");
    const proxy = await resolveConnectionProxyConfig(credentials._connection?.providerSpecificData || credentials.providerSpecificData);
    if (proxy.source === "error") throw new SpeechError(503, "Account proxy is unavailable");
    // The shared refresh path does not accept account proxy settings. Avoid
    // silently sending OAuth credentials directly when a proxy is configured.
    if (!proxy.connectionProxyEnabled && !proxy.proxyPoolId && !proxy.vercelRelayUrl) {
      credentials = await checkAndRefreshToken("codex", credentials);
    }
    if (!credentials?.accessToken) throw new SpeechError(503, "Codex OAuth has no access token");
    const data = credentials.providerSpecificData || {};
    const accountId = data.workspaceId || data.chatgptAccountId || data.accountId;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(55_000)]);
    const upstream = await proxyAwareFetch(UPSTREAM, {
      method: "POST", redirect: "error", signal,
      headers: { Authorization: `Bearer ${credentials.accessToken}`, "Content-Type": "application/json", ...(accountId ? { "ChatGPT-Account-Id": accountId } : {}) },
      body: JSON.stringify({ text }),
    }, proxy);
    if (!upstream.ok) {
      await upstream.body?.cancel();
      throw new SpeechError(upstream.status === 429 ? 429 : 502, `Codex Read Aloud upstream returned HTTP ${upstream.status}`);
    }
    const contentType = upstream.headers.get("content-type") || "audio/aac";
    if (!upstream.body || !/^audio\//i.test(contentType)) {
      await upstream.body?.cancel();
      throw new SpeechError(502, "Codex Read Aloud upstream did not return audio");
    }
    const audio = await readAudio(upstream.body, signal);
    return new Response(audio, { headers: { "Cache-Control": "no-store", "Content-Type": contentType } });
  } catch (error) {
    const timedOut = error.name === "AbortError" || error.name === "TimeoutError";
    const status = error instanceof SpeechError ? error.status : timedOut ? 504 : 502;
    const message = error instanceof SpeechError ? error.message : timedOut ? "Codex Read Aloud timed out" : "Codex Read Aloud request failed";
    return Response.json({ error: { message, type: status < 500 ? "invalid_request_error" : "server_error" } }, { status, headers: { "Cache-Control": "no-store" } });
  }
}
