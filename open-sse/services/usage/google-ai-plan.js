/**
 * Google AI Ultra plan usage — one monthly allowance shared by every plan model.
 *
 *   GET https://generativelanguage.googleapis.com/v1alpha/models/{model}:getUsagePerUserQuota
 *   Auth: Bearer <accessToken> (per-user quota scope)
 *
 * Response: { quotaItems: [{ type, resetTime, remainingPercentage }] }.
 * Proto3 JSON omits a spent allowance, so a missing percentage means 0% left.
 * Models outside the plan answer 400 "not supported for per-user quota" — skipped.
 */

import { getModelsByProviderId } from "../../config/providerModels.js";
import { GOOGLE_AI_PLAN_USER_AGENT } from "../../providers/registry/google-ai-plan.js";
import { fetchWithTimeout, parseResetTime, toFiniteNumber, U } from "./shared.js";

const PROVIDER = "google-ai-plan";
const PLAN = "Google AI Ultra";
const QUOTA_METHOD = ":getUsagePerUserQuota";
const REQUEST_TIMEOUT_MS = 10000;
// Percent-based rows, matching the Gemini/Antigravity normalized base
const TOTAL = 100;

function clampPercent(value) {
  return Math.max(0, Math.min(100, toFiniteNumber(value, 0)));
}

/** One quota row per quotaItems entry; non-token buckets keep their type in the key. */
function quotaRows(model, body) {
  const items = Array.isArray(body?.quotaItems) ? body.quotaItems : [];
  return items
    .filter((item) => item && typeof item === "object")
    .map((item) => {
      const remaining = clampPercent(item.remainingPercentage);
      const type = typeof item.type === "string" ? item.type.toLowerCase() : "";
      const named = type && type !== "tokens";
      return [
        named ? `${model.id}:${type}` : model.id,
        {
          name: named ? `${model.name} (${type})` : model.name,
          used: TOTAL - remaining,
          total: TOTAL,
          remaining,
          remainingPercentage: remaining,
          resetAt: parseResetTime(item.resetTime),
          unlimited: false,
        },
      ];
    });
}

export async function getGoogleAiPlanUsage(accessToken, proxyOptions = null) {
  if (!accessToken) {
    return { plan: PLAN, message: "Google AI Ultra access token not available." };
  }

  const quotaBaseUrl = U(PROVIDER).quotaBaseUrl;
  const models = getModelsByProviderId(PROVIDER);
  if (!quotaBaseUrl || models.length === 0) {
    return { plan: PLAN, message: "Google AI Ultra quota endpoint is not configured." };
  }

  const results = await Promise.all(
    models.map(async (model) => {
      try {
        const response = await fetchWithTimeout(
          `${quotaBaseUrl}/${encodeURIComponent(model.id)}${QUOTA_METHOD}`,
          {
            method: "GET",
            headers: {
              Accept: "application/json",
              Authorization: `Bearer ${accessToken}`,
              "User-Agent": GOOGLE_AI_PLAN_USER_AGENT,
            },
          },
          REQUEST_TIMEOUT_MS,
          proxyOptions,
        );
        if (!response.ok) return { status: response.status, rows: [] };
        const body = await response.json().catch(() => null);
        return { status: 0, rows: quotaRows(model, body) };
      } catch {
        return { status: 0, rows: [] };
      }
    }),
  );

  const rows = results.flatMap((result) => result.rows);
  if (rows.length > 0) {
    return { plan: PLAN, quotas: Object.fromEntries(rows) };
  }

  if (results.some((result) => result.status === 401)) {
    return { plan: PLAN, message: "Google AI Ultra authentication failed. Reconnect the account." };
  }
  const failed = results.find((result) => result.status !== 0);
  if (failed?.status === 403) {
    return { plan: PLAN, message: "This Google account doesn't have an eligible Google AI Ultra plan." };
  }
  return {
    plan: PLAN,
    message: failed
      ? `Google AI Ultra quota error (${failed.status}).`
      : "Google AI Ultra returned no quota data.",
  };
}
