// OpenDesign Go device sign-in.
//
// One sign-in returns BOTH credentials: the runtime key (`sk-amr-...`) for the
// model gateway and the control key (`vela_ctrl_...`) for quota reads. The web
// console only ever shows the runtime key, so this flow is the only way to get
// the control key. Keys do not expire and the vendor issues no refresh token.
const API_BASE = "https://amr-api.open-design.ai/api/v1";
// The control plane sits behind a CDN that rejects some default user agents.
const USER_AGENT = "open-design-cli/1.0.0";
const REQUEST_TIMEOUT_MS = 20_000;
// The control plane answers 502-504/520-524 in bursts under load; a device
// authorization is one-shot, so a transient failure must be retried in place.
const TRANSIENT_STATUS = new Set([502, 503, 504, 520, 521, 522, 523, 524]);
const REQUEST_ATTEMPTS = 3;
const RETRY_DELAY_MS = 500;
const DENIED_STATUS = new Set(["expired", "canceled", "cancelled", "denied", "rejected"]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function textOf(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function requestOnce(url, options = {}) {
  const headers = {
    accept: "application/json",
    "user-agent": USER_AGENT,
    ...(options.body === undefined ? {} : { "content-type": "application/json" }),
    ...(options.headers || {}),
  };
  const response = await fetch(url, {
    method: options.method || "GET",
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text().catch(() => "");
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { text };
    }
  }
  return { ok: response.ok, status: response.status, body };
}

async function requestJson(url, options = {}) {
  for (let attempt = 0; ; attempt += 1) {
    let answer;
    try {
      answer = await requestOnce(url, options);
    } catch (error) {
      if (attempt + 1 >= REQUEST_ATTEMPTS) throw error;
      await sleep(RETRY_DELAY_MS * (attempt + 1));
      continue;
    }
    if (!TRANSIENT_STATUS.has(answer.status) || attempt + 1 >= REQUEST_ATTEMPTS) {
      return answer;
    }
    await sleep(RETRY_DELAY_MS * (attempt + 1));
  }
}

function secondsUntil(iso) {
  const until = Date.parse(iso || "");
  if (!Number.isFinite(until)) return undefined;
  return Math.max(1, Math.round((until - Date.now()) / 1000));
}

// The token answer names the keys differently across the vendor's own clients;
// accept every shape seen so a rename does not strand a completed sign-in.
function runtimeKeyOf(data) {
  return textOf(data?.runtimeKey)
    || textOf(data?.apiKey)
    || textOf(data?.api_key)
    || textOf(data?.access_token)
    || textOf(data?.accessToken);
}

async function resolveWorkspaceId(controlKey) {
  try {
    const current = await requestJson(`${API_BASE}/workspaces/current`, {
      headers: { authorization: `Bearer ${controlKey}` },
    });
    if (current.ok) {
      const id = textOf(current.body?.activeWorkspaceId) || textOf(current.body?.workspaceId);
      if (id) return id;
    }
  } catch {
    // Fall through to the list route: /workspaces/current is undocumented too.
  }

  try {
    const list = await requestJson(`${API_BASE}/workspaces`, {
      headers: { authorization: `Bearer ${controlKey}` },
    });
    if (!list.ok) return undefined;
    const ids = (Array.isArray(list.body?.items) ? list.body.items : [])
      .map((item) => textOf(item?.workspaceId))
      .filter(Boolean);
    // Refuse to guess when the key sees several workspaces; the usage reader
    // surfaces the same rule and the connection can pin one explicitly.
    return ids.length === 1 ? ids[0] : undefined;
  } catch {
    return undefined;
  }
}

const opendesign = {
  config: {
    apiBase: API_BASE,
    userAgent: USER_AGENT,
  },
  flowType: "device_code",

  requestDeviceCode: async () => {
    const started = await requestJson(`${API_BASE}/cli/device-authorizations`, {
      method: "POST",
      body: {
        cliVersion: "9router",
        host: process.env.HOSTNAME || "9router",
        profile: "prod",
      },
    });
    if (!started.ok) {
      const detail = textOf(started.body?.error?.message) || textOf(started.body?.message);
      throw new Error(
        `OpenDesign sign-in failed (HTTP ${started.status})${detail ? `: ${detail}` : ""}`,
      );
    }

    const deviceId = textOf(started.body?.deviceId);
    const deviceSecret = textOf(started.body?.deviceSecret);
    const activationUrl = textOf(started.body?.activationUrl);
    if (!deviceId || !deviceSecret || !activationUrl) {
      throw new Error("OpenDesign sign-in response is missing device credentials");
    }

    const pollSeconds = Number(started.body?.pollIntervalSeconds);
    return {
      device_code: deviceId,
      user_code: textOf(started.body?.userCode),
      verification_uri: activationUrl,
      verification_uri_complete: activationUrl,
      expires_in: secondsUntil(started.body?.expiresAt) || 600,
      interval: Number.isFinite(pollSeconds) && pollSeconds > 0 ? pollSeconds : 2,
      // Short-lived secret that only signs the poll; the account keys never
      // travel to the client.
      _deviceSecret: deviceSecret,
    };
  },

  pollToken: async (config, deviceCode, codeVerifier, extraData) => {
    const deviceSecret = textOf(extraData?._deviceSecret);
    if (!deviceSecret) {
      return { ok: false, fatal: true, data: { error: "missing_device_secret" } };
    }

    let answer;
    try {
      answer = await requestJson(
        `${API_BASE}/cli/device-authorizations/${encodeURIComponent(deviceCode)}/token`,
        { method: "POST", body: { deviceSecret } },
      );
    } catch (error) {
      // A transient network failure must not end a sign-in the user may have
      // already approved; keep the caller polling.
      return { ok: true, data: { error: "authorization_pending" } };
    }

    const status = String(answer.body?.status || "").toLowerCase();
    const controlKey = textOf(answer.body?.controlKey);
    const runtimeKey = runtimeKeyOf(answer.body);

    if (answer.ok && runtimeKey) {
      return {
        ok: true,
        data: {
          access_token: runtimeKey,
          controlKey: controlKey || null,
          _userEmail: textOf(answer.body?.user?.email) || null,
        },
      };
    }

    // Control key without a runtime key would save a connection that cannot
    // serve a single request; surface it instead of polling until timeout.
    if (answer.ok && controlKey) {
      return { ok: false, fatal: true, data: { error: "no_runtime_key" } };
    }

    if (answer.status === 401 || answer.status === 404 || answer.status === 410 || DENIED_STATUS.has(status)) {
      // Map onto the names the OAuth modal already stops on.
      const denied = status === "denied" || status === "rejected";
      return {
        ok: false,
        data: {
          error: denied ? "access_denied" : "expired_token",
          error_description: textOf(answer.body?.message) || textOf(answer.body?.error?.message),
        },
      };
    }

    // Pending, a 5xx that outlived its retries, or an unrecognised shape: the
    // token endpoint is the only place approval surfaces, so keep waiting.
    return { ok: true, data: { error: "authorization_pending" } };
  },

  postExchange: async (tokens) => {
    if (!tokens?.controlKey) return null;
    const workspaceId = await resolveWorkspaceId(tokens.controlKey);
    return workspaceId ? { workspaceId } : null;
  },

  mapTokens: (tokens, extra) => ({
    accessToken: tokens.access_token,
    refreshToken: null,
    email: tokens._userEmail || null,
    providerSpecificData: {
      authMethod: "oauth",
      ...(tokens.controlKey ? { opendesignControlKey: tokens.controlKey } : {}),
      ...(extra?.workspaceId ? { opendesignWorkspaceId: extra.workspaceId } : {}),
    },
  }),
};

export default opendesign;
