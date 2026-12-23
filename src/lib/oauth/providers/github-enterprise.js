import { GITHUB_CONFIG } from "../constants/oauth.js";
import { enterpriseApiUrl, normalizeEnterpriseUrl } from "open-sse/services/githubEnterprise.js";
import { refreshCopilotToken } from "open-sse/services/tokenRefresh.js";

const githubEnterprise = {
  config: GITHUB_CONFIG,
  flowType: "device_code",
  async requestDeviceCode(config, _challenge, options) {
    const enterpriseUrl = normalizeEnterpriseUrl(options?.enterpriseUrl);
    const response = await fetch(`${enterpriseUrl}/login/device/code`, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ client_id: config.clientId, scope: config.scopes }),
    });
    if (!response.ok) throw new Error(`Enterprise device code request failed: ${response.status}`);
    const data = await response.json();
    if (!data.device_code || !data.user_code || !data.verification_uri ||
        new URL(data.verification_uri).origin !== enterpriseUrl ||
        (data.verification_uri_complete && new URL(data.verification_uri_complete).origin !== enterpriseUrl)) {
      throw new Error("Invalid enterprise device authorization response");
    }
    return { ...data, _enterpriseUrl: enterpriseUrl };
  },
  async pollToken(config, deviceCode, _verifier, extraData) {
    const enterpriseUrl = normalizeEnterpriseUrl(extraData?._enterpriseUrl);
    const response = await fetch(`${enterpriseUrl}/login/oauth/access_token`, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        client_id: config.clientId,
        device_code: deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
    });
    return { ok: response.ok, data: await response.json() };
  },
  async postExchange(tokens, extraData) {
    const enterpriseUrl = normalizeEnterpriseUrl(extraData?._enterpriseUrl);
    const copilot = await refreshCopilotToken(tokens.access_token, console, { enterpriseUrl });
    if (!copilot) throw new Error("Unable to obtain an enterprise Copilot token and API endpoint");
    const response = await fetch(`${enterpriseApiUrl(enterpriseUrl)}/user`, {
      redirect: "error",
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        Accept: "application/json",
        "X-GitHub-Api-Version": GITHUB_CONFIG.apiVersion,
        "User-Agent": GITHUB_CONFIG.userAgent,
      },
    });
    if (!response.ok) throw new Error(`Enterprise user lookup failed: ${response.status}`);
    return { enterpriseUrl, copilot, userInfo: await response.json() };
  },
  mapTokens(tokens, extra) {
    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresIn: tokens.expires_in,
      name: extra.userInfo.login,
      displayName: extra.userInfo.name || extra.userInfo.login,
      email: extra.userInfo.email || null,
      providerSpecificData: {
        enterpriseUrl: extra.enterpriseUrl,
        copilotToken: extra.copilot.token,
        copilotTokenExpiresAt: extra.copilot.expiresAt,
        copilotApiEndpoint: extra.copilot.apiEndpoint,
        githubUserId: extra.userInfo.id,
        githubLogin: extra.userInfo.login,
      },
    };
  },
};

export default githubEnterprise;
