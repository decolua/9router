// ChatGPT "Sign in with ChatGPT" (SIWC) plan-usage OAuth.
// Requests go to the public Responses API and draw from the ChatGPT plan quota,
// separately from the Codex backend.

export const CHATGPT_ISSUER = "https://auth.openai.com";
export const CHATGPT_TOKEN_URL = `${CHATGPT_ISSUER}/api/accounts/oauth/token`;
export const CHATGPT_AUTHORIZE_URL = `${CHATGPT_ISSUER}/api/accounts/authorize`;
export const CHATGPT_JWKS_URL = `${CHATGPT_ISSUER}/.well-known/jwks.json`;
export const CHATGPT_RESOURCE = "https://api.openai.com/v1";
export const CHATGPT_RESPONSES_URL = `${CHATGPT_RESOURCE}/responses`;
export const CHATGPT_PLAN_SCOPE = "chatgpt.tokens.use.direct";
export const CHATGPT_SCOPES = `openid profile email offline_access resource.invoke ${CHATGPT_PLAN_SCOPE}`;
export const CHATGPT_CLIENT_ID = "dynamic_agent_client";
// Display name OpenAI prefills on the consent page for a new registration.
export const CHATGPT_AGENT_NAME = "ChatGPT";
export const CHATGPT_FIXED_PORT = 1456;

export function hasChatGptPlanScope(scopes) {
  return Array.isArray(scopes) && scopes.includes(CHATGPT_PLAN_SCOPE);
}
