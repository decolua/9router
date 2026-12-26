import {
  ADCODE_USAGE_URL,
  buildAdcodeUsageHeaders,
  resolveAdcodeIdToken,
} from "../../executors/adcode.js";
import { fetchWithTimeout, parseResetTime, toFiniteNumber } from "./shared.js";

/**
 * Fetch live ADCode / Tagflow quota pools (5h session credits, weekly credits, free tokens).
 * @param {object} connection
 * @param {object|null} proxyOptions
 */
export async function getAdcodeUsage(connection, proxyOptions = null) {
  let idToken;
  try {
    idToken = await resolveAdcodeIdToken(connection, proxyOptions);
  } catch (error) {
    return { plan: "ADCode Free", message: error?.message || "ADCode token invalid or missing." };
  }

  let res = await fetchWithTimeout(
    ADCODE_USAGE_URL,
    {
      method: "GET",
      headers: buildAdcodeUsageHeaders(idToken),
    },
    10_000,
    proxyOptions,
  );

  // One forced refresh if cached idToken expired server-side.
  if (res.status === 401) {
    await res.body?.cancel?.().catch(() => {});
    try {
      idToken = await resolveAdcodeIdToken(connection, proxyOptions, { forceRefresh: true });
      res = await fetchWithTimeout(
        ADCODE_USAGE_URL,
        {
          method: "GET",
          headers: buildAdcodeUsageHeaders(idToken),
        },
        10_000,
        proxyOptions,
      );
    } catch (error) {
      return { plan: "ADCode Free", message: error?.message || "ADCode token refresh failed." };
    }
  }

  const body = await res.json().catch(() => ({}));
  if (res.status === 401 || res.status === 403) {
    const code = body?.error?.code;
    return {
      plan: "ADCode Free",
      message:
        code === "verify-account"
          ? "ADCode account requires email/Google verification."
          : body?.error?.message || `ADCode auth failed (${res.status})`,
    };
  }
  if (!res.ok) {
    return { plan: "ADCode Free", message: body?.error?.message || `ADCode usage API error (${res.status})` };
  }

  const quotas = {};
  const session = body?.credits?.session;
  if (session && typeof session === "object") {
    const limit = toFiniteNumber(session.limit, 0);
    const used = toFiniteNumber(session.used, 0);
    const remaining = toFiniteNumber(session.remaining, Math.max(0, limit - used));
    if (limit > 0) {
      quotas["Session (5h)"] = {
        used,
        total: limit,
        remaining,
        unlimited: false,
        resetAt: parseResetTime(session.resetsAt),
      };
    }
  }

  const weekly = body?.credits?.weekly;
  if (weekly && typeof weekly === "object") {
    const limit = toFiniteNumber(weekly.limit, 0);
    const used = toFiniteNumber(weekly.used, 0);
    const remaining = toFiniteNumber(weekly.remaining, Math.max(0, limit - used));
    if (limit > 0) {
      quotas.Weekly = {
        used,
        total: limit,
        remaining,
        unlimited: false,
        resetAt: parseResetTime(weekly.resetsAt),
      };
    }
  }

  const freeTokens = body?.tokens?.free;
  if (freeTokens && typeof freeTokens === "object") {
    const limit = toFiniteNumber(freeTokens.limit, 0);
    const used = toFiniteNumber(freeTokens.used, 0);
    const remaining = toFiniteNumber(freeTokens.remaining, Math.max(0, limit - used));
    if (limit > 0) {
      quotas["Free Tokens"] = {
        used,
        total: limit,
        remaining,
        unlimited: false,
        resetAt: parseResetTime(freeTokens.resetsAt),
      };
    }
  }

  const promoName = body?.wallet?.promo?.name;
  const plan = promoName ? `ADCode Free (${promoName} promo)` : "ADCode Free";
  if (body?.blocked) {
    return { plan, quotas, message: "Account is currently blocked by ADCode." };
  }
  return { plan, quotas };
}
