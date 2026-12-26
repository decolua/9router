// ChatGPT Web usage / account plan status handler.
//
// Queries GET https://chatgpt.com/api/auth/session via Chrome TLS impersonation
// (without fabricating remaining percentage numbers that ChatGPT Web does not expose).

import { probeChatGptAccount } from "../../executors/chatgpt-web.js";

/**
 * Inspect signed-in plan & billing state for a chatgpt-web cookie connection.
 * @param {object} connection
 * @param {object|null} proxyOptions
 */
export async function getChatGptWebUsage(connection, proxyOptions = null) {
  const credential = connection?.apiKey || connection?.cookie || connection?.accessToken || "";
  if (!credential || typeof credential !== "string" || !credential.trim()) {
    return { message: "ChatGPT Web session cookie missing." };
  }

  try {
    const probe = await probeChatGptAccount(credential, {
      proxyOptions,
      connectionId: connection?.id || connection?.connectionId || "",
      signal: AbortSignal.timeout(12_000),
    });

    if (!probe.valid) {
      return {
        plan: "ChatGPT Web",
        message: probe.error || "ChatGPT Web session invalid or expired.",
      };
    }

    const plan = probe.planLabel || "ChatGPT Web";
    if (probe.isDelinquent) {
      return {
        plan,
        message: `${plan} active, but account reports payment attention (isDelinquent=true).`,
      };
    }

    return {
      plan,
      message: `${plan} session active${probe.email ? ` (${probe.email})` : ""}. ChatGPT Web does not report numeric remaining message allowance via /api/auth/session.`,
    };
  } catch (err) {
    return {
      plan: "ChatGPT Web",
      message: `ChatGPT Web status probe error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
