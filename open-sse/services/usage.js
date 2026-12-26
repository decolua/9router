/**
 * Usage Fetcher - Get usage data from provider APIs
 */

import { getGitHubUsage } from "./usage/github.js";
import { getGeminiUsage, getAntigravityUsage } from "./usage/google.js";
import { getClaudeUsage, consumeClaudeResetGrant } from "./usage/claude.js";
import { getCodexUsage, consumeCodexRateLimitResetCredit, getCodexRateLimitResetCredits } from "./usage/codex.js";

// Re-exported for codexQuotaRecovery, which probes the live usage endpoint
// before trusting a persisted model lock.
export { getCodexUsage };
export { getAdcodeUsage } from "./usage/adcode.js";
export { getChatGptWebUsage } from "./usage/chatgpt-web.js";
export { getNousUsage } from "./usage/nous.js";
export { getGlmResetCards, redeemGlmResetCard, getGlmClaimablePlans, claimGlmPlan, getGlmBalance, checkAndClaimZcodeStartPlan } from "./usage/glm.js";
export { ZCODE_START_PLAN_ID } from "./usage/glm.js";

export { consumeCodexRateLimitResetCredit, getCodexRateLimitResetCredits, consumeClaudeResetGrant };
import { getKiroUsage } from "./usage/kiro.js";
import { getMiniMaxUsage } from "./usage/minimax.js";
import { getMiniMaxCodeUsage } from "./minimaxCodeUsage.js";
import { getCodeBuddyCnUsage, getCodeBuddyIntlUsage } from "./usage/codebuddy-cn.js";
import { getGrokCliUsage } from "./usage/grok-cli.js";
import { getKimiUsage } from "./usage/kimi.js";
import { getDeepseekUsage } from "./usage/deepseek.js";
import { getOpenCodeGoUsage } from "./usage/opencode-go.js";
import { getOpenCodeZenUsage } from "./usage/opencode-zen.js";
import { getGroqUsage } from "./usage/groq.js";
import { getZedUsage } from "./usage/zed.js";
import { getXiaomiMimoUsage } from "./usage/xiaomi-mimo.js";
import { getCursorUsage } from "./usage/cursor.js";
import { resolveQoderCredentials } from "./qoderModels.js";
import { getGlmUsage } from "./usage/glm.js";
import { getFreePiUsage } from "./usage/freepi.js";
import { getAwsQuickUsage } from "./usage/aws-quick.js";
import { getJetBrainsUsage } from "./usage/jetbrains.js";
import { getCommandCodeUsage } from "./usage/commandcode.js";
import { getClinepassUsage } from "./usage/clinepass.js";
import { getSyntheticUsage } from "./usage/synthetic.js";
import { getDeepRelayUsage } from "./usage/deeprelay.js";
import { getOpenDesignUsage } from "./usage/opendesign.js";
import { getCustomCreditsUsage, isCustomQuotaProvider } from "./usage/customCredits.js";
import {
  getIflowUsage,
  getOllamaUsage,
  getVercelAiGatewayUsage,
  getQoderUsage,
} from "./usage/misc.js";

/**
 * Get usage data for a provider connection
 * @param {Object} connection - Provider connection with accessToken
 * @returns {Object} Usage data with quotas
 */
// provider → usage handler (ctx carries every arg each handler needs)
const USAGE_HANDLERS = {
  github: (c) => getGitHubUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  "gc": (c) => getGeminiUsage(c.accessToken, c.providerDataWithProjectId, c.proxyOptions),
  antigravity: (c) => getAntigravityUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  claude: (c) => getClaudeUsage(c.accessToken, c.proxyOptions, { force: c.force }),
  codex: (c) => getCodexUsage(c.accessToken, c.proxyOptions),
  kiro: (c) => getKiroUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  qoder: (c) => getQoderUsageFor(c),
  "qdcn": (c) => getQoderUsageFor(c),
  iflow: (c) => getIflowUsage(c.accessToken),
  ollama: (c) => getOllamaUsage(c.apiKey, c.providerSpecificData, c.proxyOptions),
  // OAuth connections store the coding-plan key on accessToken (no apiKey)
  glm: (c) => getGlmUsage(c.apiKey || c.accessToken, c.provider, c.proxyOptions),
  "glmcn": (c) => getGlmUsage(c.apiKey || c.accessToken, c.provider, c.proxyOptions),
  minimax: (c) => getMiniMaxUsage(c.apiKey, c.provider, c.proxyOptions),
  "minimaxcn": (c) => getMiniMaxUsage(c.apiKey, c.provider, c.proxyOptions),
  // MiniMax Code (mcode) credits lane — signed account API + plan windows
  "mm": (c) => getMiniMaxCodeUsage(c),
  "mmg": (c) => getMiniMaxCodeUsage(c),
  "vercel": (c) => getVercelAiGatewayUsage(c.apiKey, c.proxyOptions),
  "cbcn": (c) => getCodeBuddyCnUsage(c.accessToken, c.apiKey, c.providerSpecificData, c.proxyOptions),
  "cbai": (c) => getCodeBuddyIntlUsage(c.accessToken, c.apiKey, c.providerSpecificData, c.proxyOptions),
  "gcli": (c) => getGrokCliUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  kimi: (c) => getKimiUsage(c.accessToken, c.apiKey, c.proxyOptions, c.providerSpecificData),
  "ocg": (c) => getOpenCodeGoUsage(c.apiKey, c.proxyOptions),
  "ocz": (c) => getOpenCodeZenUsage(c.apiKey, c.proxyOptions),
  deepseek: (c) => getDeepseekUsage(c.apiKey, c.proxyOptions),
  groq: (c) => getGroqUsage(c.apiKey, c.proxyOptions),
  zed: (c) => getZedUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  freepi: (c) => getFreePiUsage(c.accessToken || c.apiKey, c.proxyOptions),
  "aq": (c) => getAwsQuickUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  jetbrains: (c) => getJetBrainsUsage(c, c.proxyOptions),
  "mimo": (c) => getXiaomiMimoUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  commandcode: (c) => getCommandCodeUsage(c.apiKey, c.proxyOptions),
  cursor: (c) => getCursorUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  synthetic: (c) => getSyntheticUsage(c.apiKey, c.proxyOptions),
  deeprelay: (c) => getDeepRelayUsage(c.apiKey, c.proxyOptions),
  "odg": (c) => getOpenDesignUsage(c),
  clinepass: (c) => getClinepassUsage(c.accessToken, c.apiKey, c.proxyOptions),
};

// Qoder intl/CN share one usage path: PATs must be exchanged to a job token
// before the quota endpoint accepts them, and the quota URL comes from the
// provider's own registry usage block (region-correct via c.provider).
async function getQoderUsageFor(c) {
  const resolved = await resolveQoderCredentials(c, c.proxyOptions).catch(() => null);
  return getQoderUsage(resolved?.accessToken || c.accessToken, c.proxyOptions, c.provider || "qoder");
}

export async function getUsageForProvider(connection, proxyOptions = null, options = {}) {
  const { provider, accessToken, apiKey, providerSpecificData, projectId } = connection;
  const providerDataWithProjectId = {
    ...(providerSpecificData || {}),
    ...(projectId ? { projectId } : {}),
  };

  // Compatible providers use the standard /credits endpoint configured on the node.
  if (isCustomQuotaProvider(provider)) {
    return await getCustomCreditsUsage({
      provider,
      apiKey,
      providerSpecificData,
      proxyOptions,
      force: options.force === true,
    });
  }

  const handler = USAGE_HANDLERS[provider];
  if (!handler) return { message: `Usage API not implemented for ${provider}` };
  return await handler({
    provider,
    accessToken,
    apiKey,
    providerSpecificData,
    providerDataWithProjectId,
    proxyOptions,
    force: options.force === true,
  });
}
