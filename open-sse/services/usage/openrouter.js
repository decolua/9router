/**
 * OpenRouter usage — GET https://openrouter.ai/api/v1/key (+ /api/v1/credits when paid)
 * Auth: Bearer <apiKey>
 * Docs: https://openrouter.ai/docs/api_reference/limits
 *
 * Response data distinguishes:
 *   - credits: total_credits / total_usage (USD balance) — from /api/v1/credits (paid accounts)
 *   - free_model_daily_requests: { used, limit, remaining } (free-model requests per UTC day)
 *   - effective_budget: { limit_usd, spend_usd, remaining_usd, resets_at } (in-flight budget)
 * Each counter is its own quota entry in `quotas`, with a displayName for the UI
 * and an internal `key` so the dashboard can localize the label.
 */

import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { parseResetTime } from "./shared.js";

import { dbg } from "../../utils/debugLog.js";

const KEY_URL = "https://openrouter.ai/api/v1/key";
const CREDITS_URL = "https://openrouter.ai/api/v1/credits";

const authHeaders = (apiKey) => ({
  Authorization: `Bearer ${apiKey.trim()}`,
  Accept: "application/json",
});

/**
 * Next UTC midnight (daily reset for free credits).
 */
const nextUtcMidnight = () => {
  const now = new Date();
  const tomorrow = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  return tomorrow.toISOString();
};

/**
 * Fetch with debug logging via shared dbg utility.
 */
async function fetchLogged(url, apiKey, label) {
  dbg("openrouter-usage", `calling ${label} for account`);
  const res = await proxyAwareFetch(url, { method: "GET", headers: authHeaders(apiKey) });
  return res;
}

/**
 * @param {string|null|undefined} apiKey
 * @param {object|null} proxyOptions
 */
export async function getOpenRouterUsage(apiKey = null, proxyOptions = null) {
  if (!apiKey || typeof apiKey !== "string" || !apiKey.trim()) {
    return { message: "OpenRouter API key not available. Add a key to view usage." };
  }

  let keyRes;
  try {
    keyRes = await fetchLogged(KEY_URL, apiKey, "/api/v1/key");
  } catch (error) {
    return {
      plan: "OpenRouter",
      message: `Unable to fetch OpenRouter usage right now. (${error.message})`,
      quotas: {},
    };
  }

  if (keyRes.status === 401 || keyRes.status === 403) {
    return { plan: "OpenRouter", message: "OpenRouter authentication failed. Check the API key." };
  }

  if (!keyRes.ok) {
    const errText = await keyRes.text().catch(() => "");
    return {
      plan: "OpenRouter",
      message: `OpenRouter usage API error (${keyRes.status})${errText ? `: ${errText.slice(0, 120)}` : ""}`,
    };
  }

  const keyData = await keyRes.json().catch(() => null);
  if (!keyData || typeof keyData !== "object" || !keyData.data) {
    return { message: "OpenRouter usage response was not JSON." };
  }

  const key = keyData.data;
  dbg("openrouter-usage", `raw /key response for account ${key.label || key.organization_id || "unknown"}: ${JSON.stringify(key, null, 2)}`);

  const isFreeTier = Boolean(key.is_free_tier);
  const quotas = {};

  // Credits first when paid account (dedicated /api/v1/credits fetch)
  if (!isFreeTier) {
    let creditsRes;
    try {
      creditsRes = await fetchLogged(CREDITS_URL, apiKey, "/api/v1/credits");
    } catch (error) {
      creditsRes = null;
    }

    if (creditsRes && creditsRes.ok) {
      const creditsData = await creditsRes.json().catch(() => null);
      if (creditsData) {
        dbg("openrouter-usage", `raw /credits response for account ${key.label || key.organization_id || "unknown"}: ${JSON.stringify(creditsData, null, 2)}`);
      }
      // Expected shape: { data: { total_credits: number, total_usage: number } } (USD)
      const cd = creditsData && creditsData.data ? creditsData.data : creditsData;
      if (cd && typeof cd === "object") {
        const total = Number(cd.total_credits ?? cd.balance ?? cd.credit_balance ?? cd.limit ?? 0);
        const used = Number(cd.total_usage ?? cd.used ?? cd.spent ?? cd.usage ?? 0);
        const remaining = Number(cd.remaining ?? cd.credit_balance ?? Math.max(0, total - used));
        quotas.credits = {
          name: "Credits",
          unit: "USD",
          used,
          total: Number.isFinite(total) ? total : 0,
          resetAt: null,
        };
      }
    }

    // Effective in-flight budget ({ limit_usd, spend_usd, remaining_usd, resets_at })
    const budget = key.effective_budget;
    if (budget && typeof budget === "object") {
      quotas.budget = {
        name: "Budget",
        unit: "USD",
        used: Number(budget.spend_usd || 0),
        total: Number(budget.limit_usd),
        resetAt: budget.resets_at ? parseResetTime(budget.resets_at) : null,
      };
    }
  }

  // Free-model daily requests counter ({ used, limit })
  // Always displayed for free tier (only relevant quota when is_free_tier=true).
  // Reset is daily (UTC midnight) for free credits.
  const fr = key.free_model_daily_requests;
  if (fr && typeof fr === "object") {
    const limit = Number(fr?.limit);
    const used = Number(fr?.used || 0);
    quotas.free_requests = {
      name: "Free requests",
      unit: "requests",
      used,
      total: Number.isFinite(limit) ? limit : 0,
      resetAt: nextUtcMidnight(),
    };
  }

  return {
    plan: "OpenRouter",
    quotas,
  };
}
