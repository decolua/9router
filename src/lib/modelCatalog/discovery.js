import { REGISTRY_MODEL_ENDPOINTS } from "@/shared/utils/selectableModels";
import { AI_PROVIDERS } from "@/shared/constants/providers";
import { FILTERS } from "@/app/api/providers/suggested-models/filters.js";
import { buildKimiHeaders } from "open-sse/config/appConstants.js";
import { isKimiPlatformApiKey, KIMI_PLATFORM_MODELS_URL } from "open-sse/services/kimi.js";
import { resolveCopilotModels } from "open-sse/services/copilotModels.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { ZED_HOSTED_CONFIG } from "@/lib/oauth/constants/oauth";
import { checkAndRefreshToken, updateProviderCredentials } from "@/sse/services/tokenRefresh";
import { PROVIDERS, resolveOllamaLocalHost, resolveXiaomiTokenplanBaseUrl } from "open-sse/config/providers.js";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { ANTIGRAVITY_IDE_BASE_URL, ANTIGRAVITY_IDE_USER_AGENT, ANTIGRAVITY_IDE_VERSION } from "open-sse/providers/shared.js";
import { resolveKiroModels } from "open-sse/services/kiroModels.js";
import { resolveKimchiModels } from "open-sse/services/kimchiModels.js";
import { resolveQoderModels, routableQoderModels } from "open-sse/services/qoderModels.js";
import { resolveGrokCliModels } from "open-sse/services/grokCliModels.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { resolveCursorModels } from "open-sse/services/cursorModels.js";
import { resolveZedModels } from "open-sse/shared/zedAuth.js";
import { resolveClineModels, resolveClinepassModels } from "open-sse/services/clinepassModels.js";
import { NOUS_MODELS_URL, normalizeNousModels } from "open-sse/services/nous.js";
import { resolveCommandCodeModels } from "open-sse/services/commandcodeModels.js";
import { resolveMiniMaxModels } from "open-sse/services/minimaxModels.js";
import { resolveCodeBuddyModels } from "open-sse/services/codebuddyModels.js";
import { installCodeBuddyMetadataSource } from "open-sse/providers/codebuddyMetadataOverride.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import codexProvider from "open-sse/providers/registry/codex.js";

/**
 * Fill in what the provider omitted, in the field names the pickers already read.
 *
 * Live catalogs are inconsistent: commandcode reports isVL / isReasoning /
 * contextLength, cursor and zed report almost nothing. Consumers that seed a
 * model's capabilities (CLI-tool cards) otherwise fall back to a text-only,
 * non-reasoning default for every live model. The local registry already knows
 * most of it, so only fill gaps and never overwrite what the provider said.
 */
export const withModelCapabilities = (provider, models) => {
  if (!Array.isArray(models)) return [];

  return models.map((model) => {
    const id = model?.id || model?.slug || model?.model;
    if (!id) return model;

    const caps = getCapabilitiesForModel(provider, id);
    const levels = getThinkingLevels(provider, id);

    return {
      ...model,
      contextLength: model.contextLength ?? caps.contextWindow,
      // MiniMax advertises its own output limit per model; without it the
      // generic rule hides the value the catalogue reports.
      ...(provider === "minimax" ? { maxOutputTokens: model.maxOutputTokens ?? caps.maxOutput } : {}),
      isVL: model.isVL ?? caps.vision,
      isReasoning: model.isReasoning ?? caps.reasoning,
      ...(Array.isArray(levels) && levels.length > 0 ? { thinking_levels: levels } : {}),
    };
  });
};

const GEMINI_CLI_MODELS_URL = "https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels";

// Model discovery must identify as the same Codex CLI version as inference.
const CODEX_MODELS_URL = `https://chatgpt.com/backend-api/codex/models?client_version=${codexProvider.transport.cliVersion}`;

const parseOpenAIStyleModels = (data) => {
  if (Array.isArray(data)) return data;
  return data?.data || data?.models || data?.results || [];
};

const parseGeminiCliModels = (data) => {
  if (Array.isArray(data?.models)) {
    return data.models
      .map((item) => {
        const id = item?.id || item?.model || item?.name;
        if (!id) return null;
        return { id, name: item?.displayName || item?.name || id };
      })
      .filter(Boolean);
  }

  if (data?.models && typeof data.models === "object") {
    return Object.entries(data.models)
      .filter(([, info]) => !info?.isInternal)
      .map(([id, info]) => ({
        id,
        name: info?.displayName || info?.name || id,
      }));
  }

  return [];
};

const appendCodexReviewModels = (models) => models.flatMap((model) => {
  const id = model?.id || model?.slug || model?.model || model?.name;
  if (typeof id !== "string" || model.visibility === "hide" || model.disabled) return [];
  const name = model?.display_name || model?.displayName || model?.name || id;
  const normalized = { ...model, id, name };
  const isChatModel = !nonChatKind(model, id);
  if (!isChatModel || id.endsWith("-review")) return [normalized];
  return [
    normalized,
    {
      ...normalized,
      id: `${id}-review`,
      name: `${name} Review`,
      upstreamModelId: id,
      quotaFamily: "review",
    },
  ];
});

const parseCodexModels = (data) => appendCodexReviewModels(parseOpenAIStyleModels(data));

const createOpenAIModelsConfig = (url) => ({
  url,
  method: "GET",
  headers: { "Content-Type": "application/json" },
  authHeader: "Authorization",
  authPrefix: "Bearer ",
  parseResponse: parseOpenAIStyleModels
});

const getStaticProviderModels = (providerId) =>
  getModelsByProviderId(providerId).map((model) => ({
    ...model,
    id: model.id,
    name: model.name || model.id,
  }));

const REQUEST_TIMEOUT_MS = 15_000;
const DIRECT_RESOLVERS = new Set(["github", "kiro", "cline", "clinepass", "cursor", "zed"]);

async function catalogProxy(connection) {
  const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
  if (proxy?.source === "error") throw new Error("Could not resolve connection proxy");
  return proxy;
}

async function fetchCatalog(connection, url, options) {
  const proxy = await catalogProxy(connection);
  const init = { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...options };
  if (proxy?.connectionProxyEnabled || proxy?.vercelRelayUrl || proxy?.strictProxy) {
    return proxyAwareFetch(url, init, proxy);
  }
  return fetch(url, init);
}

// Qoder shares one resolver across intl (qoder) and CN (qoder-cn); the
// credentials carry the connection's provider so qoderModels picks the right
// region's catalog endpoint, and the ids keep the provider prefix.
function buildQoderModelsResolver(providerId) {
  return {
    customResolver: async (connection) => {
      const credentials = {
        provider: providerId,
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
        refreshToken: connection.refreshToken,
        email: connection.email,
        displayName: connection.displayName,
        providerSpecificData: connection.providerSpecificData || {},
      };
      let warning;
      try {
        const result = await resolveQoderModels(credentials, {
          forceRefresh: true,
          proxyOptions: await catalogProxy(connection),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (result?.models?.length) {
          return {
            routable: routableQoderModels(result).map((m) => m.id),
            models: result.models.map((m) => ({
              id: m.id,
              name: m.name,
              contextLength: m.contextLength,
              isVL: m.isVL,
              isReasoning: m.isReasoning,
              maxOutputTokens: m.maxOutputTokens,
              description: m.description,
            })),
          };
        }
        warning = "Qoder returned no models; falling back to static catalog.";
      } catch (error) {
        warning = "Failed to fetch Qoder models.";
        console.warn("Failed to fetch Qoder models", error.name);
      }
      return { models: [], warning };
    },
  };
}

function buildCodeBuddyModelsResolver(providerId) {
  return {
    customResolver: async (connection) => {
      installCodeBuddyMetadataSource();
      let warning;
      try {
        const result = await resolveCodeBuddyModels(connection, providerId, {
          fetchImpl: (url, init) => fetchCatalog(connection, url, init),
          forceRefresh: true,
          log: console,
          onCredentialsRefreshed: async (refreshed) => {
            await updateProviderCredentials(connection.id, {
              ...refreshed,
              existingProviderSpecificData: connection.providerSpecificData || {},
            });
            if (refreshed.accessToken) connection.accessToken = refreshed.accessToken;
            if (refreshed.refreshToken) connection.refreshToken = refreshed.refreshToken;
          },
        });
        if (result?.models?.length) return result;
        warning = "CodeBuddy returned no models; falling back to static catalog.";
      } catch (error) {
        warning = "Failed to fetch CodeBuddy models.";
        console.warn("Failed to fetch CodeBuddy models", error.name);
      }
      return { models: [], warning };
    },
  };
}

// Per-connection only: self-hosted servers need not share a model catalog.
// Only probe the sibling of the configured OpenAI transcription endpoint.
function selfHostedSttModelsUrl(conn) {
  const endpoint = conn.providerSpecificData?.baseUrl || AI_PROVIDERS["selfhosted-stt"].sttConfig.baseUrl;
  if (typeof endpoint !== "string" || !/^https?:\/\//i.test(endpoint) || !URL.canParse(endpoint)) return null;
  const url = new URL(endpoint);
  if (url.username || url.password || url.search || url.hash) return null;
  const path = url.pathname.replace(/\/+$/, "");
  if (!path.endsWith("/v1/audio/transcriptions")) return null;
  url.pathname = path.slice(0, -"/audio/transcriptions".length) + "/models";
  return url.href;
}

// Provider models endpoints configuration
const PROVIDER_MODELS_CONFIG = {
  ...Object.fromEntries(REGISTRY_MODEL_ENDPOINTS.map((id) => [
    id, createOpenAIModelsConfig(PROVIDERS[id]?.validateUrl),
  ])),
  blackbox: createOpenAIModelsConfig("https://api.blackbox.ai/v1/models"),
  "alitp-intl": createOpenAIModelsConfig("https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/models"),
  "xiaomi-tokenplan": createOpenAIModelsConfig((conn) => `${resolveXiaomiTokenplanBaseUrl(conn)}/models`),
  glm: createOpenAIModelsConfig("https://api.z.ai/api/paas/v4/models"),
  "glm-cn": createOpenAIModelsConfig("https://open.bigmodel.cn/api/coding/paas/v4/models"),
  kimi: (conn) => {
    if (isKimiPlatformApiKey(conn.apiKey)) return createOpenAIModelsConfig(KIMI_PLATFORM_MODELS_URL);
    const coding = createOpenAIModelsConfig("https://api.kimi.com/coding/v1/models");
    return conn.apiKey
      ? { ...coding, authHeader: "x-api-key", authPrefix: "" }
      : { ...coding, headers: buildKimiHeaders(conn.providerSpecificData?.deviceId) };
  },
  ...Object.fromEntries(["minimax-code", "minimax-code-global", "opencode-go", "opencode-zen", "kilocode"].map((id) => {
    const { url, type } = AI_PROVIDERS[id]?.modelsFetcher || {};
    return [id, {
      ...createOpenAIModelsConfig(url),
      public: true,
      parseResponse: type === "minimax-code" ? (data) => FILTERS[type](data?.data ?? data?.models ?? data) : parseOpenAIStyleModels,
    }];
  })),
  "muse": {
    url: "https://api.meta.ai/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json", "x-api-version": "1.0.0" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || [],
  },
  // OAuth (sk-ant-oat) token: Bearer + oauth beta header. Live list lets new
  // Claude models show up without waiting for a 9router release.
  claude: {
    url: "https://api.anthropic.com/v1/models?limit=1000",
    method: "GET",
    headers: {
      "Anthropic-Version": "2023-06-01",
      "Anthropic-Beta": "oauth-2025-04-20",
      "Content-Type": "application/json"
    },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => (data.data || []).map((m) => ({ id: m.id, name: m.display_name || m.id }))
  },
  gemini: {
    url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authQuery: "key", // Use query param for API key
    parseResponse: (data) => (data.models || [])
      .filter((m) => m.supportedGenerationMethods?.includes("generateContent") !== false)
      .map((m) => ({ id: m.name?.replace(/^models\//, ""), name: m.displayName,
        contextLength: m.inputTokenLimit, maxOutputTokens: m.outputTokenLimit }))
  },
  codex: {
    ...createOpenAIModelsConfig(CODEX_MODELS_URL),
    headers: { Accept: "application/json", originator: "codex_cli_rs" },
    parseResponse: parseCodexModels,
  },
  antigravity: {
    url: `${ANTIGRAVITY_IDE_BASE_URL}/v1internal:fetchAvailableModels`,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": ANTIGRAVITY_IDE_USER_AGENT,
      "X-Client-Name": "antigravity",
      "X-Client-Version": ANTIGRAVITY_IDE_VERSION,
    },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    body: {},
    parseResponse: (data) => Object.entries(data?.models || {})
      .filter(([id, info]) => !info?.isInternal && !id.includes("-disabled") && !id.startsWith("tab_"))
      .map(([id, info]) => ({
        id,
        name: info?.displayName || id,
        contextLength: info?.maxTokens,
        maxOutputTokens: info?.maxOutputTokens,
        isVL: !!info?.supportsImages,
        isReasoning: !!info?.supportsThinking,
      }))
  },
  github: {
    customResolver: async (conn) => (await resolveCopilotModels(conn, {
      forceRefresh: true,
      log: console,
      onCredentialsRefreshed: (refreshed) => updateProviderCredentials(conn.id, {
        ...refreshed, existingProviderSpecificData: conn.providerSpecificData || {},
      }),
    })) ?? { models: [], warning: "Copilot returned no models." },
  },
  "selfhosted-stt": (conn) => ({
    ...createOpenAIModelsConfig(selfHostedSttModelsUrl),
    // Never send a stored credential to an implicit localhost fallback.
    public: !conn.providerSpecificData?.baseUrl,
  }),
  openai: createOpenAIModelsConfig("https://api.openai.com/v1/models"),
  openrouter: createOpenAIModelsConfig("https://openrouter.ai/api/v1/models"),
  nous: {
    ...createOpenAIModelsConfig(NOUS_MODELS_URL),
    parseResponse: normalizeNousModels,
  },
  commandcode: {
    customResolver: async (conn) => {
      const result = await resolveCommandCodeModels((url, init) => fetchCatalog(conn, url, init));
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("commandcode"),
        warning: "CommandCode returned no live models; falling back to static catalog.",
      };
    },
  },
  minimax: {
    customResolver: async (conn) => (await resolveMiniMaxModels(conn, (url, init) => fetchCatalog(conn, url, init), true)) ?? {
      models: getStaticProviderModels("minimax"),
      warning: "MiniMax returned no live models; falling back to static catalog.",
    },
  },
  anthropic: {
    url: "https://api.anthropic.com/v1/models?limit=1000",
    method: "GET",
    headers: {
      "Anthropic-Version": "2023-06-01",
      "Content-Type": "application/json"
    },
    authHeader: "x-api-key",
    parseResponse: (data) => data.data || []
  },

  alicode: {
    url: "https://coding.dashscope.aliyuncs.com/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || []
  },
  "alicode-intl": {
    url: "https://coding-intl.dashscope.aliyuncs.com/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || []
  },
  "alims-intl": {
    url: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || []
  },
  "volcengine-ark": createOpenAIModelsConfig("https://ark.cn-beijing.volces.com/api/coding/v3/models"),
  byteplus: createOpenAIModelsConfig("https://ark.ap-southeast.bytepluses.com/api/coding/v3/models"),

  // OpenAI-compatible API key providers
  deepseek: createOpenAIModelsConfig("https://api.deepseek.com/models"),
  groq: createOpenAIModelsConfig("https://api.groq.com/openai/v1/models"),
  xai: createOpenAIModelsConfig("https://api.x.ai/v1/models"),
  mistral: createOpenAIModelsConfig("https://api.mistral.ai/v1/models"),
  perplexity: createOpenAIModelsConfig(PROVIDERS.perplexity?.validateUrl),
  "perplexity-agent": createOpenAIModelsConfig("https://api.perplexity.ai/v1/models"),
  together: createOpenAIModelsConfig("https://api.together.xyz/v1/models"),
  fireworks: createOpenAIModelsConfig("https://api.fireworks.ai/inference/v1/models"),
  cerebras: createOpenAIModelsConfig("https://api.cerebras.ai/v1/models"),
  cohere: createOpenAIModelsConfig("https://api.cohere.ai/v1/models"),
  nebius: createOpenAIModelsConfig("https://api.studio.nebius.ai/v1/models"),
  siliconflow: createOpenAIModelsConfig("https://api.siliconflow.com/v1/models"),
  hyperbolic: createOpenAIModelsConfig("https://api.hyperbolic.xyz/v1/models"),
  ollama: createOpenAIModelsConfig("https://ollama.com/api/tags"),
  // ollama-local: url resolved dynamically below via providerSpecificData.baseUrl
  nanobanana: createOpenAIModelsConfig("https://api.nanobananaapi.ai/v1/models"),
  chutes: createOpenAIModelsConfig("https://llm.chutes.ai/v1/models"),
  nvidia: createOpenAIModelsConfig("https://integrate.api.nvidia.com/v1/models"),
  synthetic: createOpenAIModelsConfig("https://api.synthetic.new/openai/v1/models"),
  assemblyai: createOpenAIModelsConfig("https://api.assemblyai.com/v1/models"),
  "vercel-ai-gateway": createOpenAIModelsConfig("https://ai-gateway.vercel.sh/v1/models"),
  // OpenAI-compatible aggregators.
  tokenharbor: createOpenAIModelsConfig("https://tokenharbor.ai/v1/models"),
  dahl: createOpenAIModelsConfig("https://inference.dahl.global/v1/models"),
  atria: createOpenAIModelsConfig("https://api.atria-asi.ai/v1/models"),
  agnes: createOpenAIModelsConfig("https://apihub.agnes-ai.com/v1/models"),
  bai: createOpenAIModelsConfig("https://api.b.ai/v1/models"),
  kimchi: {
    customResolver: async (connection) => {
      const result = await resolveKimchiModels({
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
        providerSpecificData: connection.providerSpecificData || {},
      }, { forceRefresh: true, log: console, proxyOptions: await catalogProxy(connection) });
      if (result?.models?.length) {
        return { models: result.models };
      }
      return {
        models: getStaticProviderModels("kimchi"),
        warning: "Kimchi returned no live models; falling back to static catalog.",
      };
    }
  },
  cursor: {
    customResolver: async (connection) => {
      const result = await resolveCursorModels({
        accessToken: connection.accessToken,
        providerSpecificData: connection.providerSpecificData || {},
      }, { forceRefresh: true, log: console });
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("cursor"),
        warning: "Cursor returned no live models; falling back to static catalog.",
      };
    },
  },
  // Zed has no static catalog by design (live /models only) — same cursor
  // direct pattern: resolve with the connection's own credentials (never
  // exposed to the browser), return rich metadata, drop disabled entries.
  // Empty/failure yields an explicit warning, never a silent zero list.
  zed: {
    customResolver: async (connection) => {
      try {
        const result = await resolveZedModels({
          accessToken: connection.accessToken,
          providerSpecificData: connection.providerSpecificData || {},
        }, { config: ZED_HOSTED_CONFIG, forceRefresh: true, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        const models = (result?.models || [])
          .filter((m) => m && !m.isDisabled)
          .map((m) => ({
            id: m.id,
            name: m.name || m.id,
            provider: m.provider,
            contextLength: m.contextLength,
            contextLengthInMaxMode: m.contextLengthInMaxMode,
            maxOutputTokens: m.maxOutputTokens,
            supportsTools: m.supportsTools,
            supportsImages: m.supportsImages,
            supportsThinking: m.supportsThinking,
            supportsDisablingThinking: m.supportsDisablingThinking,
            supportsFastMode: m.supportsFastMode,
            supportsServerSideCompaction: m.supportsServerSideCompaction,
            supportedEffortLevels: m.supportedEffortLevels || [],
            supportsStreamingTools: m.supportsStreamingTools,
            supportsParallelToolCalls: m.supportsParallelToolCalls,
          }));
        if (models.length > 0) return { models };
        return { models: [], warning: "Zed returned no live models." };
      } catch (error) {
        console.warn("Failed to fetch Zed models", error.name);
        return { models: [], warning: "Failed to fetch Zed models." };
      }
    },
  },

  // Cline/ClinePass share api.cline.bot/api/v1/models. The service layer already
  // handles Bearer-vs-`workos:` auth and swallows failures into null, so these follow
  // the cursor direct pattern (no refreshFn) and only differ in filtering:
  // cline returns the whole catalog verbatim, clinepass keeps cline-pass/* only.
  cline: {
    customResolver: async (connection) => {
      const result = await resolveClineModels({
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
      });
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("cline"),
        warning: "Cline returned no live models; falling back to static catalog.",
      };
    },
  },
  clinepass: {
    customResolver: async (connection) => {
      const result = await resolveClinepassModels({
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
      });
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("clinepass"),
        warning: "ClinePass returned no live models; falling back to static catalog.",
      };
    },
  },

  // Custom resolvers (non-OpenAI-shaped APIs / token-refresh flows)
  kiro: {
    customResolver: async (connection) => {
      const credentials = {
        accessToken: connection.accessToken,
        refreshToken: connection.refreshToken,
        providerSpecificData: connection.providerSpecificData || {}
      };
      let warning;
      try {
        const result = await resolveKiroModels(credentials, {
          forceRefresh: true,
          log: console,
          onCredentialsRefreshed: async (refreshed) => {
            if (refreshed?.accessToken) {
              await updateProviderCredentials(connection.id, {
                accessToken: refreshed.accessToken,
                refreshToken: refreshed.refreshToken || connection.refreshToken,
                expiresIn: refreshed.expiresIn,
              });
              connection.accessToken = refreshed.accessToken;
              if (refreshed.refreshToken) connection.refreshToken = refreshed.refreshToken;
            }
          }
        });
        if (result?.models?.length) {
          return {
            models: result.models.map((m) => ({
              id: m.id,
              name: m.name,
              upstreamModelId: m.upstreamModelId,
              contextLength: m.contextLength,
              rateMultiplier: m.rateMultiplier,
              capabilities: m.capabilities,
              description: m.description
            }))
          };
        }
        warning = "Kiro returned no models; falling back to static catalog.";
      } catch (error) {
        warning = "Failed to fetch Kiro models.";
        console.warn("Failed to fetch Kiro models", error.name);
      }
      return { models: [], warning };
    }
  },
  qoder: buildQoderModelsResolver("qoder"),
  "qoder-cn": buildQoderModelsResolver("qoder-cn"),
  "codebuddy-cn": buildCodeBuddyModelsResolver("codebuddy-cn"),
  "codebuddy-intl": buildCodeBuddyModelsResolver("codebuddy-intl"),
  "gemini-cli": {
    ...createOpenAIModelsConfig(GEMINI_CLI_MODELS_URL),
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "google-api-nodejs-client/9.15.1",
      "X-Goog-Api-Client": "google-cloud-sdk vscode_cloudshelleditor/0.1",
    },
    body: (conn) => ({ project: conn.projectId || conn.providerSpecificData?.projectId }),
    parseResponse: parseGeminiCliModels,
  },
  "grok-cli": {
    customResolver: async (connection) => {
      const result = await resolveGrokCliModels({
        ...connection,
        connectionId: connection.id,
      }, {
        log: console,
        proxyOptions: await catalogProxy(connection),
        fetchFn: (url, init) => fetchCatalog(connection, url, init),
        onCredentialsRefreshed: async (refreshed) => {
          await updateProviderCredentials(connection.id, {
            ...refreshed,
            existingProviderSpecificData: connection.providerSpecificData || {},
          });
        },
      });
      if (result.models.length) return result;
      return {
        models: getStaticProviderModels("grok-cli"),
        warning: "Grok CLI returned no live models.",
      };
    },
  },
  "ollama-local": {
    customResolver: async (connection) => {
      const url = `${resolveOllamaLocalHost(connection)}/api/tags`;
      const response = await fetchCatalog(connection, url, {
        method: "GET",
        headers: { "Content-Type": "application/json" }
      });
      if (!response.ok) {
        return { error: `Failed to fetch models: ${response.status}`, status: response.status };
      }
      const data = await response.json();
      return { models: parseOpenAIStyleModels(data) };
    }
  }
};


const REFRESHABLE = new Set(["claude", "codex", "antigravity", "gemini-cli", "kimi", "xai"]);
const MODEL_FIELDS = [
  "upstreamModelId", "quotaFamily", "contextLength", "maxOutputTokens", "rateMultiplier", "description",
  "isVL", "isReasoning", "provider", "contextLengthInMaxMode", "supportsTools", "supportsImages",
  "supportsThinking", "supportsDisablingThinking", "supportsFastMode", "supportsServerSideCompaction",
  "supportedEffortLevels", "supportsStreamingTools", "supportsParallelToolCalls",
];

function nonChatKind(model, id) {
  const type = model.kind || model.type;
  if (["image", "embedding", "stt", "tts", "video", "systemone", "imageToText"].includes(type)) return type;
  if (/embed/i.test(id)) return "embedding";
  if (/^(whisper|gpt-.*-transcribe)/i.test(id)) return "stt";
  if (/^(tts-|gpt-.*-tts)/i.test(id)) return "tts";
  if (/^(gpt-image|dall-e|imagen-|flux-)|-image(-preview)?$/i.test(id)) return "image";
  return null;
}

function normalizeCatalog(provider, rows) {
  const known = new Map(getModelsByProviderId(provider).map((m) => [m.id, m]));
  const models = new Map();
  for (const row of rows) {
    const m = typeof row === "string" ? { id: row } : row;
    const raw = m?.id ?? m?.slug ?? m?.model ?? m?.name;
    if (typeof raw !== "string" || !raw.trim() || m.isDisabled || m.disabled || m.hidden) continue;
    const id = raw.trim();
    if (models.has(id) || /[\x00-\x1f]/.test(id)) continue;
    const original = known.get(id);
    let kind = original?.kind || original?.type || nonChatKind(m, id);
    const outputs = m.architecture?.output_modalities;
    if (!kind && Array.isArray(outputs) && !outputs.includes("text")) continue;
    if (!kind && /^(rerank|moderation|audio|realtime|fine-tuning)$/.test(m.type)) continue;
    if (!original && /^(omni-moderation|text-moderation|sora-|gpt-.*-realtime)/i.test(id)) continue;
    if (provider === "selfhosted-stt") {
      // OpenAI rows often omit the task. Do not relabel other services on mixed servers.
      const task = m.kind || (m.type !== "model" && m.type) || kind;
      if (task && !/^(stt|asr|transcription|speech-to-text)$/i.test(task)) continue;
      kind = "stt";
    }
    const name = [m.display_name, m.displayName, m.name, original?.name].find((v) => typeof v === "string" && v.trim());
    const model = { id, name: name || id };
    if (m.isFree === true) model.isFree = true;
    if (kind) model.kind = kind;
    for (const key of MODEL_FIELDS) {
      const value = m[key];
      if (["string", "number", "boolean"].includes(typeof value)) model[key] = value;
      if (key === "supportedEffortLevels" && Array.isArray(value)) model[key] = value.filter((v) => typeof v === "string");
    }
    if (provider === "nous") model.upstreamModelId = id;
    if (provider === "kiro" || provider === "kimchi") model.capabilities = m.capabilities;
    if (provider === "zed" && m.supportsTools) model.capabilities = { tools: true };
    model.isVL ??= m.supportsImages;
    model.isReasoning ??= m.supportsThinking ?? m.supportsReasoning;
    model.contextLength ??= m.context_length ?? m.context_window ?? m.maxInputTokens ?? m.limit?.context;
    model.maxOutputTokens ??= m.max_output_tokens ?? m.top_provider?.max_completion_tokens ?? m.limit?.output;
    if (typeof model.isVL !== "boolean") delete model.isVL;
    if (typeof model.isReasoning !== "boolean") delete model.isReasoning;
    if (!Number.isFinite(model.contextLength) || model.contextLength <= 0) delete model.contextLength;
    if (!Number.isFinite(model.maxOutputTokens) || model.maxOutputTokens <= 0) delete model.maxOutputTokens;
    models.set(id, model);
  }
  return withModelCapabilities(provider, [...models.values()]);
}

async function requestModels(conn, config) {
  if (DIRECT_RESOLVERS.has(conn.provider) && (await catalogProxy(conn))?.strictProxy) {
    return { models: [], warning: "Model discovery does not support this strict proxy." };
  }
  if (config.customResolver) return config.customResolver(conn);
  const token = conn.apiKey || conn.accessToken;
  if (!config.public && !token) return { error: "No valid token found", status: 401 };
  let url = typeof config.url === "function" ? config.url(conn) : config.url;
  if (conn.provider === "llm7" && conn.providerSpecificData?.baseUrl) {
    url = conn.providerSpecificData.baseUrl.replace(/\/$/, "") + "/models";
  }
  if (!url) return { error: "Missing models endpoint", status: 400 };
  const headers = { ...config.headers };
  if (config.authQuery) {
    const target = new URL(url);
    target.searchParams.set(config.authQuery, token);
    url = target.toString();
  } else if (!config.public && config.authHeader) {
    headers[config.authHeader] = (config.authPrefix || "") + token;
  }
  if (conn.provider === "codex" && conn.providerSpecificData?.chatgptAccountId) {
    headers["ChatGPT-Account-Id"] = conn.providerSpecificData.chatgptAccountId;
  }
  const body = typeof config.body === "function" ? config.body(conn) : config.body;
  const response = await fetchCatalog(conn, url, { method: config.method, headers, body: JSON.stringify(body) });
  if (!response.ok) return { error: `Failed to fetch models: ${response.status}`, status: response.status };
  const data = await response.json();
  const models = config.parseResponse(data);
  if (!Array.isArray(models)) return { error: "Invalid models response", status: 502 };
  return { models: conn.provider === "api-airforce" ? FILTERS["airforce-free"](models) : models };
}

export async function discoverConnectionModels(conn) {
  const entry = Object.hasOwn(PROVIDER_MODELS_CONFIG, conn.provider) && PROVIDER_MODELS_CONFIG[conn.provider];
  const config = typeof entry === "function" ? entry(conn) : entry;
  if (!config) {
    return { error: "Model listing unavailable for this connection", status: 400 };
  }
  let result = await requestModels(conn, config);
  if (result.status === 401 && !conn.apiKey && conn.refreshToken && REFRESHABLE.has(conn.provider)) {
    const refreshed = await checkAndRefreshToken(conn.provider, conn, { force: true });
    if (refreshed.accessToken && refreshed.accessToken !== conn.accessToken) result = await requestModels(refreshed, config);
  }
  if (result.error) return result;
  const models = normalizeCatalog(conn.provider, result.models || []);
  return { models, warning: result.warning, routable: result.routable, metadata: result.metadata };
}
