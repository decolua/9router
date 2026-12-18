import { PROVIDERS } from "../config/providers.js";
import { getDefaultModel } from "../config/providerModels.js";

// /models is public, so it cannot establish whether a Secret Key is valid.
// Shared by onboarding and saved-connection tests. This may consume one output token.
export function createDeployApiKeyProbe(apiKey) {
  return {
    url: PROVIDERS.deploy.baseUrl,
    options: {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: getDefaultModel("deploy"),
        messages: [{ role: "user", content: "ping" }],
        max_completion_tokens: 1,
        reasoning_effort: "none",
        stream: false,
      }),
    },
  };
}

export function isDeployApiKeyAccepted(status) {
  return status >= 200 && status < 300;
}

export function getDeployApiKeyValidationError(status) {
  if (status === 401 || status === 403) return "Invalid or inactive Deploy Secret Key";
  if (status === 405) return "Deploy organization is paused; check your account balance or contact Deploy support";
  return `Unable to verify API key (Deploy returned ${status})`;
}
