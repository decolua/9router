import { ANTIGRAVITY_CONFIG, getOAuthClientMetadata } from "../constants/oauth.js";
import {
  ANTIGRAVITY_ONBOARD_ATTEMPTS,
  ANTIGRAVITY_ONBOARD_POLL_MS,
  ANTIGRAVITY_ONBOARD_TIMEOUT_MS,
} from "open-sse/config/appConstants.js";

const antigravity = {
  config: ANTIGRAVITY_CONFIG,
  flowType: "authorization_code",
  buildAuthUrl: (config, redirectUri, state) => {
    const params = new URLSearchParams({
      client_id: config.clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: config.scopes.join(" "),
      state: state,
      access_type: "offline",
      prompt: "consent",
    });
    return `${config.authorizeUrl}?${params.toString()}`;
  },
  exchangeToken: async (config, code, redirectUri) => {
    const response = await fetch(config.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code: code,
        redirect_uri: redirectUri,
      }),
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Token exchange failed: ${error}`);
    }

    return await response.json();
  },
  postExchange: async (tokens) => {
    const loadHeaders = {
      "Authorization": `Bearer ${tokens.access_token}`,
      "Content-Type": "application/json",
      "User-Agent": ANTIGRAVITY_CONFIG.loadCodeAssistUserAgent,
      "x-request-source": "local",
    };
    const metadata = getOAuthClientMetadata();

    // Fetch user info
    const userInfoRes = await fetch(`${ANTIGRAVITY_CONFIG.userInfoUrl}?alt=json`, {
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        "x-request-source": "local",
      },
    });
    const userInfo = userInfoRes.ok ? await userInfoRes.json() : {};

    // Load Code Assist to get project ID and tier
    let projectId = "";
    let tierId = "legacy-tier";
    try {
      const loadRes = await fetch(ANTIGRAVITY_CONFIG.loadCodeAssistEndpoint, {
        method: "POST",
        headers: loadHeaders,
        body: JSON.stringify({ metadata }),
        signal: AbortSignal.timeout(ANTIGRAVITY_ONBOARD_TIMEOUT_MS),
      });
      if (loadRes.ok) {
        const data = await loadRes.json();
        projectId = data.cloudaicompanionProject?.id || data.cloudaicompanionProject || "";
        if (Array.isArray(data.allowedTiers)) {
          for (const tier of data.allowedTiers) {
            if (tier.isDefault && tier.id) {
              tierId = tier.id.trim();
              break;
            }
          }
        }
      }
    } catch (e) {
      console.log("Failed to load code assist:", e);
    }

    // An account that never signed in to the Antigravity IDE has no Cloud Code
    // project yet, and the API answers 403 until one exists. onboardUser is what
    // the IDE runs on first launch, so run it whenever loadCodeAssist came back
    // empty and keep whatever project id the operation settles with.
    if (!projectId) {
      for (let attempt = 0; attempt < ANTIGRAVITY_ONBOARD_ATTEMPTS; attempt++) {
        try {
          const onboardRes = await fetch(ANTIGRAVITY_CONFIG.onboardUserEndpoint, {
            method: "POST",
            headers: loadHeaders,
            body: JSON.stringify({ tier_id: tierId, metadata }),
            signal: AbortSignal.timeout(ANTIGRAVITY_ONBOARD_TIMEOUT_MS),
          });
          if (onboardRes.ok) {
            const result = await onboardRes.json();
            if (result.done === true) {
              const provisioned = result.response?.cloudaicompanionProject;
              projectId = String(typeof provisioned === "string" ? provisioned : provisioned?.id || "").trim();
              break;
            }
          } else if (onboardRes.status !== 429 && onboardRes.status < 500) {
            // A refusal (e.g. Google requiring a user-supplied GCP project) will
            // not change on a retry; leave the project empty for the caller.
            break;
          }
        } catch {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, ANTIGRAVITY_ONBOARD_POLL_MS));
      }
    }

    return { userInfo, projectId };
  },
  mapTokens: (tokens, extra) => ({
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresIn: tokens.expires_in,
    scope: tokens.scope,
    email: extra?.userInfo?.email,
    projectId: extra?.projectId,
  }),
};

export default antigravity;
