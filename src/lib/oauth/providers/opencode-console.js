import { OPENCODE_CONSOLE_CONFIG } from "../constants/oauth.js";

// OpenCode Console device sign-in (RFC 8628) — the same flow the official CLI
// runs for both OpenCode Go and OpenCode Zen. The minted access token is the
// bearer for inference; the refresh token keeps the connection alive.
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

function serverOf(config) {
  return String(config.server || "https://opencode.ai/console").replace(/\/+$/, "");
}

// Console answers relative verification paths ("/console/device?...").
function absoluteUrl(value, server) {
  if (!value || typeof value !== "string") return value;
  try {
    return new URL(value, `${server}/`).href;
  } catch {
    return value;
  }
}

async function readJson(response) {
  return response.json().catch(() => null);
}

async function consoleUser(server, accessToken, path) {
  const response = await fetch(`${server}${path}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "User-Agent": OPENCODE_CONSOLE_CONFIG.userAgent,
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) return null;
  return readJson(response);
}

const opencodeConsole = {
  config: OPENCODE_CONSOLE_CONFIG,
  flowType: "device_code",
  requestDeviceCode: async (config) => {
    const server = serverOf(config);
    const response = await fetch(config.deviceCodeUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": config.userAgent,
      },
      body: JSON.stringify({ client_id: config.clientId, supports_org_scope: true }),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) {
      const error = await response.text().catch(() => "");
      throw new Error(`OpenCode device sign-in failed (HTTP ${response.status}): ${error.slice(0, 200)}`);
    }
    const data = await readJson(response);
    if (!data?.device_code) {
      throw new Error("OpenCode device sign-in response is missing device_code");
    }
    return {
      device_code: data.device_code,
      user_code: data.user_code,
      verification_uri: absoluteUrl(data.verification_uri, server),
      verification_uri_complete: absoluteUrl(data.verification_uri_complete || data.verification_uri, server),
      expires_in: data.expires_in || 600,
      interval: data.interval || 5,
    };
  },
  pollToken: async (config, deviceCode) => {
    const server = serverOf(config);
    let response;
    try {
      response = await fetch(config.tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": config.userAgent,
        },
        body: JSON.stringify({
          grant_type: DEVICE_GRANT,
          device_code: deviceCode,
          client_id: config.clientId,
        }),
        signal: AbortSignal.timeout(20000),
      });
    } catch (error) {
      return { ok: true, data: { error: "poll_failed", error_description: error.message } };
    }

    const data = await readJson(response);
    if (!response.ok || data?.error) {
      return {
        ok: true,
        data: {
          error: data?.error || `HTTP ${response.status}`,
          error_description: data?.error_description,
        },
      };
    }
    if (!data?.access_token) {
      return { ok: true, data: { error: "no_access_token", error_description: "No access token received" } };
    }

    // Identity and workspace enrich the label and the Go usage header; a failure
    // here must not discard an otherwise valid sign-in.
    const [user, orgs] = await Promise.all([
      consoleUser(server, data.access_token, "/api/user").catch(() => null),
      consoleUser(server, data.access_token, "/api/orgs").catch(() => null),
    ]);
    const list = Array.isArray(orgs) ? orgs : [];
    const org = data.org_id
      ? list.find((item) => item?.id === data.org_id)
      : [...list].sort((a, b) => String(a?.name).localeCompare(String(b?.name)) || String(a?.id).localeCompare(String(b?.id)))[0];

    return {
      ok: true,
      data: {
        ...data,
        _server: server,
        _userEmail: user?.email || null,
        _accountId: user?.id || null,
        _orgId: org?.id || null,
        _orgName: org?.name || null,
      },
    };
  },
  mapTokens: (tokens) => ({
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token || null,
    expiresIn: tokens.expires_in,
    email: tokens._userEmail || null,
    providerSpecificData: {
      authMethod: "oauth",
      server: tokens._server,
      ...(tokens._accountId ? { accountId: tokens._accountId } : {}),
      ...(tokens._orgId ? { orgId: tokens._orgId } : {}),
      ...(tokens._orgName ? { orgName: tokens._orgName } : {}),
    },
  }),
};

export default opencodeConsole;
