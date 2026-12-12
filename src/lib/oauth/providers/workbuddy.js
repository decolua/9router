import {
  WORKBUDDY_CLIENT_HEADERS,
  WORKBUDDY_PLATFORM,
  WORKBUDDY_POLL_INTERVAL_MS,
  WORKBUDDY_REFRESH_URL,
  WORKBUDDY_STATE_URL,
  WORKBUDDY_TOKEN_URL,
} from "open-sse/config/workbuddy.js";

// WorkBuddy (Tencent) plugin-auth flow:
//   POST stateUrl?platform=CLI → { data: { state, authUrl } }
//   GET  tokenUrl?state=<state> → code 11217 while pending, code 0 + data.accessToken
// The token is one-shot: a second poll reverts to 11217, so the response is
// consumed once. Separate product from CodeBuddy CN (own host and account).

const workbuddy = {
  config: {
    stateUrl: WORKBUDDY_STATE_URL,
    tokenUrl: WORKBUDDY_TOKEN_URL,
    refreshUrl: WORKBUDDY_REFRESH_URL,
    platform: WORKBUDDY_PLATFORM,
    pollInterval: WORKBUDDY_POLL_INTERVAL_MS,
  },
  flowType: "device_code",

  requestDeviceCode: async (config) => {
    const stateUrl = `${config.stateUrl}?platform=${encodeURIComponent(config.platform)}`;
    const response = await fetch(stateUrl, {
      method: "POST",
      headers: {
        ...WORKBUDDY_CLIENT_HEADERS,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ platform: config.platform }),
    });
    if (!response.ok) {
      await response.text();
      throw new Error(`WorkBuddy state request failed (${response.status})`);
    }

    const json = await response.json();
    if (json?.code !== 0 || !json?.data?.state) {
      throw new Error(`WorkBuddy state error: ${json?.msg || "no state in response"}`);
    }

    const state = String(json.data.state);
    const authUrl = String(json.data.authUrl || json.data.url || "");
    return {
      device_code: state,
      user_code: state,
      verification_uri: authUrl,
      verification_uri_complete: authUrl,
      expires_in: 600,
      interval: Math.max(1, Math.floor((config.pollInterval || 5000) / 1000)),
    };
  },

  pollToken: async (config, deviceCode) => {
    const response = await fetch(`${config.tokenUrl}?state=${encodeURIComponent(deviceCode)}`, {
      method: "GET",
      headers: { ...WORKBUDDY_CLIENT_HEADERS, Accept: "application/json" },
    });
    if (!response.ok) return { ok: false, data: { error: "request_failed" } };

    const data = await response.json();
    if (data?.code === 0 && data?.data?.accessToken) {
      return {
        ok: true,
        data: {
          access_token: String(data.data.accessToken),
          refresh_token: data.data.refreshToken ? String(data.data.refreshToken) : "",
          token_type: data.data.tokenType ? String(data.data.tokenType) : "Bearer",
          expires_in: data.data.expiresIn,
        },
      };
    }
    // 11217 means the user is still signing in.
    if (data?.code === 11217) {
      return { ok: false, data: { error: "authorization_pending" } };
    }
    return { ok: false, data: { error: "request_failed", error_description: data?.msg } };
  },

  mapTokens: (tokens) => ({
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    // Long-lived gateway token; a short default would force an unneeded refresh loop.
    expiresIn: tokens.expires_in || 31_104_000,
    providerSpecificData: {},
  }),
};

export default workbuddy;
