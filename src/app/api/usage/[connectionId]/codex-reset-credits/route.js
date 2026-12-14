// Ensure proxyFetch is loaded to patch globalThis.fetch
import "open-sse/index.js";

import { getProviderConnectionById, updateProviderConnection } from "@/lib/localDb";
import { consumeCodexRateLimitResetCredit, getCodexRateLimitResetCredits } from "open-sse/services/usage.js";
import { buildClearModelLocksUpdate } from "open-sse/services/accountFallback.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { refreshAndUpdateCredentials } from "../route.js";

const AUTH_EXPIRED_PATTERNS = ["token expired", "expired token", "token_expired", "authentication", "unauthorized", "401", "re-authorize"];

function isAuthExpiredResult(result) {
  if (result?.status === 401) return true;
  const values = [result?.message, result?.code, result?.raw?.detail, result?.raw?.error]
    .filter(Boolean)
    .map((value) => String(value).toLowerCase());
  return values.some((value) => AUTH_EXPIRED_PATTERNS.some((pattern) => value.includes(pattern)));
}

function getResponseForConsumeResult(result, redeemRequestId) {
  if (result.ok) {
    return Response.json({
      code: result.code,
      reset: true,
      windows_reset: result.windowsReset,
      redeemRequestId,
      credit: result.raw?.credit || null,
    });
  }

  if (result.noCredit) {
    return Response.json({
      code: "no_credit",
      reset: false,
      windows_reset: result.windowsReset,
      message: "The selected Codex reset credit is no longer available. Review the reset credit list before trying again.",
    }, { status: 409 });
  }

  return Response.json({
    code: result.code || "unknown_response",
    reset: false,
    windows_reset: result.windowsReset,
    message: result.message || "Codex reset credit consume returned an unexpected response.",
  }, { status: result.status >= 400 && result.status < 500 ? result.status : 502 });
}

async function clearLocalRateLimitLocks(connection) {
  // A consumed reset credit frees every Codex window. The stored model locks
  // still carry the old resets_at and would keep rejecting requests until then.
  await updateProviderConnection(connection.id, {
    testStatus: "active",
    ...buildClearModelLocksUpdate(connection),
  });
}

async function getCodexConnection(connectionId) {
  const connection = await getProviderConnectionById(connectionId);
  if (!connection) {
    return { response: Response.json({ error: "Connection not found" }, { status: 404 }) };
  }

  if (connection.provider !== "codex") {
    return { response: Response.json({ error: "Codex reset credits are only available for Codex connections." }, { status: 400 }) };
  }

  const isOAuth = connection.authType === "oauth";
  const isAccessToken = connection.authType === "access_token";
  if (!isOAuth && !isAccessToken) {
    return { response: Response.json({ error: "Codex reset credits require an OAuth or access-token connection." }, { status: 400 }) };
  }

  const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData);
  const proxyOptions = {
    connectionProxyEnabled: proxyConfig.connectionProxyEnabled === true,
    connectionProxyUrl: proxyConfig.connectionProxyUrl || "",
    connectionNoProxy: proxyConfig.connectionNoProxy || "",
    vercelRelayUrl: proxyConfig.vercelRelayUrl || "",
    strictProxy: false,
  };

  return { connection, isOAuth, proxyOptions };
}

async function refreshCodexConnection(connection, proxyOptions) {
  try {
    const result = await refreshAndUpdateCredentials(connection, false, proxyOptions);
    return { connection: result.connection };
  } catch (refreshError) {
    console.error("[Codex Reset Credits API] Credential refresh failed:", refreshError);
    return { response: Response.json({ error: `Credential refresh failed: ${refreshError.message}` }, { status: 401 }) };
  }
}

async function loadResetCredits(connection, isOAuth, proxyOptions) {
  try {
    const result = await getCodexRateLimitResetCredits(connection.accessToken, proxyOptions, connection.providerSpecificData);
    return { connection, result };
  } catch (error) {
    if (!isOAuth || !connection.refreshToken || !isAuthExpiredResult(error)) throw error;
    const refreshed = await refreshAndUpdateCredentials(connection, true, proxyOptions);
    const result = await getCodexRateLimitResetCredits(
      refreshed.connection.accessToken, proxyOptions, refreshed.connection.providerSpecificData,
    );
    return { connection: refreshed.connection, result };
  }
}

function getEarliestExpiringCreditId(credits) {
  const now = Date.now();
  let earliest = Infinity;
  let creditId;
  for (const credit of credits) {
    const expiry = Date.parse(credit.expiresAt);
    if (credit.status === "available" && credit.id && expiry > now && expiry < earliest) {
      earliest = expiry;
      creditId = credit.id;
    }
  }
  return creditId;
}

export async function GET(_request, { params }) {
  let connection;
  try {
    const { connectionId } = await params;
    const resolved = await getCodexConnection(connectionId);
    if (resolved.response) return resolved.response;
    ({ connection } = resolved);
    const { isOAuth, proxyOptions } = resolved;

    if (isOAuth) {
      const refreshed = await refreshCodexConnection(connection, proxyOptions);
      if (refreshed.response) return refreshed.response;
      connection = refreshed.connection;
    }

    const { result } = await loadResetCredits(connection, isOAuth, proxyOptions);
    return Response.json(result);
  } catch (error) {
    const provider = connection?.provider ?? "unknown";
    console.warn(`[Codex Reset Credits] ${provider}: ${error.message}`);
    return Response.json({ error: error.message }, { status: 500 });
  }
}

export async function POST(_request, { params }) {
  let connection;
  try {
    const { connectionId } = await params;
    const resolved = await getCodexConnection(connectionId);
    if (resolved.response) return resolved.response;
    ({ connection } = resolved);
    const { isOAuth, proxyOptions } = resolved;

    if (isOAuth) {
      const refreshed = await refreshCodexConnection(connection, proxyOptions);
      if (refreshed.response) return refreshed.response;
      connection = refreshed.connection;
    }

    const loaded = await loadResetCredits(connection, isOAuth, proxyOptions);
    connection = loaded.connection;
    const creditId = getEarliestExpiringCreditId(loaded.result.credits);
    if (!creditId) {
      return Response.json({
        code: "no_credit",
        reset: false,
        windows_reset: 0,
        message: loaded.result.availableCount > 0
          ? "No available Codex reset credit has a usable ID and expiration. Review the reset credit list."
          : "No Codex reset credits available.",
      }, { status: 409 });
    }

    // The request ID and selected credit stay the same on an authentication retry.
    const redeemRequestId = crypto.randomUUID();
    const consume = (conn) => consumeCodexRateLimitResetCredit(conn.accessToken, redeemRequestId, proxyOptions, {
      creditId, providerSpecificData: conn.providerSpecificData,
    });
    let consumeResult = await consume(connection);

    if (isOAuth && !consumeResult.noCredit && isAuthExpiredResult(consumeResult) && connection.refreshToken) {
      try {
        const retryResult = await refreshAndUpdateCredentials(connection, true, proxyOptions);
        connection = retryResult.connection;
        consumeResult = await consume(connection);
      } catch (retryError) {
        console.warn(`[Codex Reset Credits] force refresh failed: ${retryError.message}`);
      }
    }

    if (consumeResult.ok) {
      try {
        await clearLocalRateLimitLocks(connection);
      } catch (error) {
        console.warn(`[Codex Reset Credits] failed to clear local locks: ${error.message}`);
      }
    }

    return getResponseForConsumeResult(consumeResult, redeemRequestId);
  } catch (error) {
    const provider = connection?.provider ?? "unknown";
    console.warn(`[Codex Reset Credits] ${provider}: ${error.message}`);
    return Response.json({ error: error.message }, { status: 500 });
  }
}
