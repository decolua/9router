/**
 * RouterPlus usage — quota windows from GET /v1/usage/t3code.
 * Auth: Bearer <apiKey>
 *
 * Live-verified 2027-01-02 with a real tm_vk_* key:
 *   {
 *     "version": 1,
 *     "accounts": [{
 *       "id": "routerplus",
 *       "label": "RouterPlus (first key)",
 *       "windows": [
 *         { "id": "pass", "kind": "monthly", "label": "Pass, $117.11 left",
 *           "usedPercent": 6.3, "resetsAt": "2027-02-01T15:08:55.000Z" },
 *         { "id": "pass-first-day", "kind": "other", "label": "First 24 hours, $17.11 left",
 *           "usedPercent": 31.53, "resetsAt": "2027-01-02T15:08:55.000Z" }
 *       ]
 *     }]
 *   }
 *
 * The endpoint reports each limit as `usedPercent` plus a human label carrying
 * the dollars left. Derive the dollar total from those two values so the
 * dashboard shows real USD amounts, and fall back to a 0-100 percent row when
 * the label carries no amount.
 */

import { fetchWithTimeout, parseResetTime, toFiniteNumber, U } from "./shared.js";

const USAGE_URL = U("routerplus").url;
const PLAN = "RouterPlus";

const WINDOW_NAMES = {
  pass: "Pass",
  "pass-first-day": "First 24h",
  "key-limit": "Key limit",
  "key-monthly-cap": "Key monthly cap",
  "org-monthly-cap": "Org monthly cap",
  credit: "Credit",
};

function round2(value) {
  return Math.round(value * 100) / 100;
}

function parseRemainingUsd(label) {
  if (typeof label !== "string") return null;
  const match = label.match(/\$([\d,]+(?:\.\d+)?)\s+left/i);
  if (!match) return null;
  const value = Number(match[1].replace(/,/g, ""));
  return Number.isFinite(value) ? value : null;
}

function windowQuota(window) {
  if (!window || typeof window !== "object") return null;
  const usedPercent = Math.max(0, Math.min(100, toFiniteNumber(window.usedPercent, 0)));
  const remainingPercentage = round2(100 - usedPercent);
  const remainingUsd = parseRemainingUsd(window.label);
  let used = usedPercent;
  let total = 100;
  let unit;
  if (remainingUsd !== null && usedPercent < 100) {
    const totalUsd = usedPercent === 0 ? remainingUsd : remainingUsd / (1 - usedPercent / 100);
    total = round2(totalUsd);
    used = round2(Math.max(0, total - remainingUsd));
    unit = "USD";
  }
  return {
    used,
    total,
    remainingPercentage,
    resetAt: parseResetTime(window.resetsAt),
    unlimited: false,
    ...(unit ? { unit } : {}),
  };
}

function accountWindows(data) {
  const account = Array.isArray(data?.accounts) ? data.accounts[0] : null;
  return Array.isArray(account?.windows) ? account.windows : [];
}

/**
 * @param {string|null|undefined} apiKey
 * @param {object|null} proxyOptions
 */
export async function getRouterPlusUsage(apiKey, proxyOptions = null) {
  if (!apiKey || typeof apiKey !== "string" || !apiKey.trim()) {
    return { message: "RouterPlus API key not available. Add a key to view usage." };
  }

  try {
    const response = await fetchWithTimeout(
      USAGE_URL,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiKey.trim()}`,
          Accept: "application/json",
        },
      },
      10000,
      proxyOptions,
    );

    if (response.status === 401 || response.status === 403) {
      return { plan: PLAN, message: "RouterPlus authentication failed. Check the API key." };
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      return {
        plan: PLAN,
        message: `RouterPlus usage API error (${response.status})${errText ? `: ${errText.slice(0, 120)}` : ""}`,
      };
    }

    const data = await response.json().catch(() => null);
    if (!data || typeof data !== "object") {
      return { plan: PLAN, message: "RouterPlus usage response was not JSON." };
    }

    const quotas = {};
    for (const window of accountWindows(data)) {
      const quota = windowQuota(window);
      if (!quota) continue;
      const id = typeof window.id === "string" && window.id
        ? window.id
        : `window-${Object.keys(quotas).length + 1}`;
      quotas[WINDOW_NAMES[id] || id] = quota;
    }

    if (Object.keys(quotas).length === 0) {
      return {
        plan: PLAN,
        message: "RouterPlus connected. No quota windows reported for this key.",
        quotas: {},
      };
    }

    return { plan: PLAN, quotas };
  } catch (error) {
    return { plan: PLAN, message: `RouterPlus error: ${error.message}` };
  }
}
