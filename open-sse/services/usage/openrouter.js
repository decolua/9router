/**
 * OpenRouter usage — GET https://openrouter.ai/api/v1/key (+ /api/v1/credits when paid)
 * Auth: Bearer <apiKey>
 * Docs: https://openrouter.ai/docs/api_reference/limits
 *
 * Response data distinguishes:
 *   - credits: total_credits / total_usage (USD balance) — from /api/v1/credits (paid accounts)
 *   - free_model_daily_requests: { used, limit, remaining } (free-model requests per UTC day)
 *   - effective_budget: { limit_usd, spend_usd, remaining_usd, resets_at } (in-flight budget)
 * Each counter is its own quota entry in `quotas`.
 */

import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { parseResetTime } from "./shared.js";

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
 * Fetch through the connection's proxy config when present.
 */
async function fetchUsage(url, apiKey, proxyOptions) {
  return proxyAwareFetch(url, { method: "GET", headers: authHeaders(apiKey) }, proxyOptions);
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
    keyRes = await fetchUsage(KEY_URL, apiKey, proxyOptions);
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

  const isFreeTier = Boolean(key.is_free_tier);
  const quotas = {};

  // Credits first when paid account (dedicated /api/v1/credits fetch)
  if (!isFreeTier) {
    let creditsRes;
    try {
      creditsRes = await fetchUsage(CREDITS_URL, apiKey, proxyOptions);
    } catch (error) {
      creditsRes = null;
    }

    if (creditsRes && creditsRes.ok) {
      const creditsData = await creditsRes.json().catch(() => null);
      // Expected shape: { data: { total_credits: number, total_usage: number } } (USD)
      const cd = creditsData && creditsData.data ? creditsData.data : creditsData;
      if (cd && typeof cd === "object") {
        const total = Number(cd.total_credits ?? cd.balance ?? cd.credit_balance ?? cd.limit ?? 0);
        const used = Number(cd.total_usage ?? cd.used ?? cd.spent ?? cd.usage ?? 0);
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

  // Free-model daily requests counter ({ used, limit }), reported for free and paid keys.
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
