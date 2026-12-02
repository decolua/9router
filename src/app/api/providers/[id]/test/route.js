import "open-sse/index.js";
import { NextResponse } from "next/server";
import { getProviderConnectionById } from "@/models";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { getSettings } from "@/lib/localDb";
import {
  AI_PROVIDERS,
  isAnthropicCompatibleProvider,
  isOpenAICompatibleProvider,
  resolveProviderId,
} from "@/shared/constants/providers.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { FORMATS } from "open-sse/translator/formats.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { checkAndRefreshToken, updateProviderCredentials } from "@/sse/services/tokenRefresh.js";
import { testSingleConnection } from "./testUtils.js";

const MAX_MODEL_LEN = 200;
const MODEL_SMOKE_PROMPT = "Reply with OK.";
const MODEL_SMOKE_MAX_TOKENS = 16;
const SILENT_LOG = { debug() {}, info() {}, warn() {}, error() {} };

function fixedStatusError(status) {
  switch (status) {
    case 400: return "Upstream rejected model test request";
    case 401: return "Authentication failed for this connection";
    case 403: return "Access forbidden for this connection or model";
    case 404: return "Model or endpoint not found";
    case 408: return "Model test request timed out";
    case 429: return "Rate limit or quota exceeded";
    case 499: return "Model test request aborted";
    case 502:
    case 503:
    case 504: return "Upstream provider unavailable";
    default:
      if (status >= 500) return "Upstream provider error";
      if (status >= 400) return "Upstream request failed";
      return "Model test failed";
  }
}

async function parseOptionalModel(request) {
  let rawText = "";
  try {
    rawText = await request.text();
  } catch {
    return { error: "Failed to read request body" };
  }
  if (!rawText || !rawText.trim()) return { model: null };

  let body;
  try {
    body = JSON.parse(rawText);
  } catch {
    return { error: "Malformed JSON body" };
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Request body must be a JSON object" };
  }
  const keys = Object.keys(body);
  if (keys.length === 0) return { model: null };
  if (keys.some((k) => k !== "model")) {
    return { error: "Only optional 'model' field is supported" };
  }
  if (body.model === undefined || body.model === null) return { model: null };
  if (typeof body.model !== "string") {
    return { error: "Field 'model' must be a non-empty string" };
  }
  const model = body.model.trim();
  if (!model || model.length > MAX_MODEL_LEN || /[\r\n\t\x00-\x1f\s]/.test(model)) {
    return { error: "Invalid model identifier" };
  }
  return { model };
}

function hasConnectionCredentials(connection, provider) {
  const meta = AI_PROVIDERS[provider];
  if (meta?.noAuth) return true;

  const psd = connection.providerSpecificData || {};
  if (meta?.credentialForm === "aws") {
    return Boolean(psd.profile || (connection.apiKey && psd.accessKeyId));
  }
  if (isOpenAICompatibleProvider(provider) || isAnthropicCompatibleProvider(provider)) {
    return Boolean(psd.baseUrl);
  }
  if (connection.authType === "apikey" || connection.authType === "cookie") {
    if (connection.apiKey || connection.accessToken) return true;
    const opt = meta?.apiKeyOptionalWith;
    if (typeof opt === "string" && psd[opt]) return true;
    if (Array.isArray(opt) && opt.some((k) => psd[k])) return true;
    return Boolean(psd.serviceAccountJson || psd.personalToken);
  }
  return Boolean(connection.accessToken || connection.refreshToken || connection.idToken || psd.copilotToken);
}

function hasChatTextOutput(payload) {
  const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
  const msg = choice?.message;
  if (typeof msg?.content === "string" && msg.content.trim().length > 0) return true;
  if (Array.isArray(msg?.content) && msg.content.some((p) => typeof p?.text === "string" && p.text.trim().length > 0)) return true;
  if (typeof msg?.reasoning_content === "string" && msg.reasoning_content.trim().length > 0) return true;
  return typeof choice?.text === "string" && choice.text.trim().length > 0;
}

async function testConnectionModel(id, model) {
  try {
    const connection = await getProviderConnectionById(id);
    if (!connection) {
      return NextResponse.json({ valid: false, model, status: 404, error: "Connection not found" }, { status: 404 });
    }

    const provider = resolveProviderId(connection.provider);
    if (!provider) {
      return NextResponse.json({ valid: false, model, status: 400, error: "Connection missing provider" }, { status: 400 });
    }

    if (!hasConnectionCredentials(connection, provider)) {
      return NextResponse.json({ valid: false, model, status: 400, error: "Connection missing credentials" }, { status: 400 });
    }

    const resolvedProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
    const credentials = {
      ...connection,
      connectionId: connection.id,
      connectionName: connection.displayName || connection.name || connection.email || connection.id,
      copilotToken: connection.providerSpecificData?.copilotToken,
      providerSpecificData: {
        ...(connection.providerSpecificData || {}),
        connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
        connectionProxyUrl: resolvedProxy.connectionProxyUrl,
        connectionNoProxy: resolvedProxy.connectionNoProxy,
        connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
        vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
        strictProxy: resolvedProxy.strictProxy === true,
      },
      _connection: connection,
    };

    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => {});
      }
    }

    const settings = await getSettings();
    const smokeBody = {
      model: `${provider}/${model}`,
      messages: [{ role: "user", content: MODEL_SMOKE_PROMPT }],
      max_tokens: MODEL_SMOKE_MAX_TOKENS,
      stream: false,
    };

    // ponytail: minimal non-stream chat probe; skips token savers/pxpipe and avoids status/cooldown writes.
    const result = await handleChatCore({
      body: smokeBody,
      modelInfo: { provider, model },
      credentials: refreshedCredentials,
      log: SILENT_LOG,
      connectionId: credentials.connectionId,
      sourceFormatOverride: FORMATS.OPENAI,
      providerOverrides: (settings.providerOverrides || {})[provider] || null,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
        });
      },
    });

    if (!result?.success || !result.response?.ok) {
      const status = Number.isInteger(result?.status)
        ? result.status
        : (Number.isInteger(result?.response?.status) ? result.response.status : 502);
      return NextResponse.json({
        valid: false,
        model,
        status,
        error: fixedStatusError(status),
      });
    }

    const status = Number.isInteger(result.response.status) ? result.response.status : 200;
    let payload = null;
    try {
      payload = await result.response.json();
    } catch {
      return NextResponse.json({
        valid: false,
        model,
        status,
        error: "Upstream returned non-JSON chat response",
      });
    }

    if (!payload || typeof payload !== "object" || payload.error) {
      return NextResponse.json({
        valid: false,
        model,
        status,
        error: "Upstream returned error payload",
      });
    }

    if (!hasChatTextOutput(payload)) {
      return NextResponse.json({
        valid: false,
        model,
        status,
        error: "Model returned empty chat output",
      });
    }

    return NextResponse.json({
      valid: true,
      model,
      status,
      error: null,
    });
  } catch {
    return NextResponse.json({ valid: false, model, status: 500, error: "Model test failed" }, { status: 500 });
  }
}

// POST /api/providers/[id]/test - Test connection (legacy) or pinned model inference smoke test
export async function POST(request, { params }) {
  try {
    const { id } = await params;
    const parsed = await parseOptionalModel(request);
    if (parsed.error) {
      return NextResponse.json({ valid: false, model: null, status: 400, error: parsed.error }, { status: 400 });
    }

    if (parsed.model) {
      return await testConnectionModel(id, parsed.model);
    }

    const result = await testSingleConnection(id);

    if (result.error === "Connection not found") {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    return NextResponse.json({
      valid: result.valid,
      error: result.error,
      refreshed: result.refreshed || false,
    });
  } catch (error) {
    console.log("Error testing connection:", error);
    return NextResponse.json({ error: "Test failed" }, { status: 500 });
  }
}
