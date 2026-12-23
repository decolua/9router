/**
 * GitHub Copilot usage handler
 */

import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { PROVIDER_OAUTH } from "../../providers/index.js";
import { U, parseResetTime } from "./shared.js";
import { enterpriseApiUrl, rejectEnterpriseRelay } from "../githubEnterprise.js";

// GitHub API config — single source from registry oauth block
const GITHUB_CONFIG = {
  apiVersion: PROVIDER_OAUTH.github?.apiVersion,
  userAgent: PROVIDER_OAUTH.github?.userAgent,
};

/**
 * GitHub Copilot Usage
 * Uses GitHub accessToken (not copilotToken) to call copilot_internal/user API
 */
export async function getGitHubUsage(accessToken, providerSpecificData, proxyOptions = null, options = {}) {
  try {
    if (!accessToken) {
      throw new Error("No GitHub access token available. Please re-authorize the connection.");
    }

    // copilot_internal/user API requires GitHub OAuth token, not copilotToken
    const enterprise = options.enterprise === true;
    if (enterprise) rejectEnterpriseRelay(proxyOptions);
    if (enterprise && !U("github-enterprise").path) throw new Error("Enterprise quota path is not configured");
    const url = enterprise
      ? `${enterpriseApiUrl(providerSpecificData?.enterpriseUrl)}${U("github-enterprise").path}`
      : U("github").url;
    const response = await proxyAwareFetch(url, {
      headers: {
        "Authorization": `token ${accessToken}`,
        "Accept": "application/json",
        "X-GitHub-Api-Version": GITHUB_CONFIG.apiVersion,
        "User-Agent": GITHUB_CONFIG.userAgent,
        "Editor-Version": "vscode/1.100.0",
        "Editor-Plugin-Version": "copilot-chat/0.26.7",
      },
      ...(enterprise ? { redirect: "error", strictTls: true } : {}),
    }, proxyOptions);

    if (!response.ok) {
      const error = enterprise ? `HTTP ${response.status}` : await response.text();
      throw new Error(`GitHub API error: ${error}`);
    }

    const data = await response.json();

    // Handle different response formats (paid vs free)
    if (data.quota_snapshots) {
      // Paid plan format
      const snapshots = data.quota_snapshots;
      const resetAt = parseResetTime(data.quota_reset_date);

      if (enterprise) {
        const quotas = {};
        for (const name of ["chat", "completions", "premium_interactions"]) {
          const snapshot = snapshots[name];
          if (snapshot == null) continue;
          if (typeof snapshot !== "object" || (snapshot.unlimited !== true &&
              (!Number.isFinite(snapshot.entitlement) || !Number.isFinite(snapshot.remaining)))) {
            throw new Error(`Invalid Enterprise quota snapshot: ${name}`);
          }
          const total = Number.isFinite(snapshot.entitlement) ? snapshot.entitlement : 0;
          const remaining = Number.isFinite(snapshot.remaining) ? snapshot.remaining : total;
          quotas[name] = { used: total - remaining, total, remaining, unlimited: snapshot.unlimited === true, resetAt };
        }
        if (!Object.keys(quotas).length) return { message: "Enterprise Copilot did not return quota data." };
        return { plan: data.copilot_plan, resetDate: data.quota_reset_date, quotas };
      }

      return {
        plan: data.copilot_plan,
        resetDate: data.quota_reset_date,
        quotas: {
          chat: { ...formatGitHubQuotaSnapshot(snapshots.chat), resetAt },
          completions: { ...formatGitHubQuotaSnapshot(snapshots.completions), resetAt },
          premium_interactions: { ...formatGitHubQuotaSnapshot(snapshots.premium_interactions), resetAt },
        },
      };
    } else if (data.monthly_quotas || data.limited_user_quotas) {
      // Free/limited plan format
      const monthlyQuotas = data.monthly_quotas || {};
      const usedQuotas = data.limited_user_quotas || {};
      const resetAt = parseResetTime(data.limited_user_reset_date);

      if (enterprise) {
        const quotas = {};
        for (const name of ["chat", "completions"]) {
          if (monthlyQuotas[name] === undefined && usedQuotas[name] === undefined) continue;
          if (!Number.isFinite(monthlyQuotas[name]) || !Number.isFinite(usedQuotas[name])) {
            throw new Error(`Invalid Enterprise quota: ${name}`);
          }
          quotas[name] = { used: usedQuotas[name], total: monthlyQuotas[name], unlimited: false, resetAt };
        }
        if (!Object.keys(quotas).length) return { message: "Enterprise Copilot did not return quota data." };
        return { plan: data.copilot_plan || data.access_type_sku, resetDate: data.limited_user_reset_date, quotas };
      }

      return {
        plan: data.copilot_plan || data.access_type_sku,
        resetDate: data.limited_user_reset_date,
        quotas: {
          chat: {
            used: usedQuotas.chat || 0,
            total: monthlyQuotas.chat || 0,
            unlimited: false,
            resetAt,
          },
          completions: {
            used: usedQuotas.completions || 0,
            total: monthlyQuotas.completions || 0,
            unlimited: false,
            resetAt,
          },
        },
      };
    }

    return { message: enterprise
      ? "Enterprise Copilot did not return quota data."
      : "GitHub Copilot connected. Unable to parse quota data." };
  } catch (error) {
    throw new Error(`Failed to fetch GitHub usage: ${error.message}`);
  }
}

function formatGitHubQuotaSnapshot(quota) {
  if (!quota) return { used: 0, total: 0, unlimited: true };

  return {
    used: quota.entitlement - quota.remaining,
    total: quota.entitlement,
    remaining: quota.remaining,
    unlimited: quota.unlimited || false,
  };
}
