/**
 * Refuseless credits — GET {baseUrl}/credits, Bearer <apiKey>.
 * The response is { balance, reserved, available, key_limit } in USD.
 *
 * Refuseless is normally added as a custom OpenAI-compatible node, so this
 * handler recognises the official endpoint on custom nodes in addition to
 * a registry provider id. That keeps the existing key, models and combos.
 */

import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { toFiniteNumber } from "./shared.js";

const BASE_URL = "https://api.refuseless.com/v1";

export function isRefuselessConnection(connection) {
  if (!connection) return false;
  const provider = String(connection.provider || "");
  if (provider !== "refuseless" && !provider.startsWith("openai-compatible-")) {
    return false;
  }
  const baseUrl = connection.providerSpecificData?.baseUrl || (provider === "refuseless" ? BASE_URL : "");
  return typeof baseUrl === "string" && baseUrl.trim().replace(/\/+$/, "") === BASE_URL;
}

export function parseRefuselessCredits(data) {
  const available = toFiniteNumber(data?.available, NaN);
  if (!Number.isFinite(available)) {
    throw new Error("Refuseless credits response had no available balance");
  }
  const balance = toFiniteNumber(data?.balance, available);
  const reserved = toFiniteNumber(data?.reserved, 0);
  const keyLimit = data?.key_limit === null || data?.key_limit === undefined
    ? null
    : toFiniteNumber(data.key_limit, null);
  return { available, balance, reserved, keyLimit };
}

/**
 * @param {object} c - usage dispatch context
 * @param {string} c.apiKey
 * @param {object|null} c.proxyOptions
 */
export async function getRefuselessUsage(c) {
  const apiKey = c?.apiKey;
  if (!apiKey || typeof apiKey !== "string" || !apiKey.trim()) {
    return { message: "Refuseless API key not available. Add a key to view credits." };
  }

  try {
    const response = await proxyAwareFetch(
      `${BASE_URL}/credits`,
      {
        method: "GET",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${apiKey.trim()}`,
          Accept: "application/json",
        },
      },
      c?.proxyOptions || null,
    );

    if (response.status === 401 || response.status === 403) {
      return { plan: "Refuseless", message: "Refuseless authentication failed. Check the API key." };
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      return {
        plan: "Refuseless",
        message: `Refuseless credits API error (${response.status})${text ? `: ${text.slice(0, 120)}` : ""}`,
      };
    }

    const data = await response.json().catch(() => null);
    if (!data || typeof data !== "object") {
      return { plan: "Refuseless", message: "Refuseless credits response was not JSON." };
    }

    const { available, balance, reserved, keyLimit } = parseRefuselessCredits(data);
    const details = [
      `Available $${available.toFixed(2)}`,
      `Balance $${balance.toFixed(2)}`,
      `Reserved $${reserved.toFixed(2)}`,
      keyLimit === null ? null : `Key limit $${keyLimit.toFixed(2)}`,
    ].filter(Boolean).join(" · ");

    return {
      plan: "Refuseless",
      quotas: {
        Credits: {
          used: 0,
          total: available,
          remainingPercentage: available > 0 ? 100 : 0,
          resetAt: null,
          unlimited: false,
          isCreditBalance: true,
          currency: "USD",
          available,
          balance,
          reserved,
          keyLimit,
          message: details,
        },
      },
    };
  } catch (error) {
    return { plan: "Refuseless", message: `Refuseless error: ${error.message}` };
  }
}
