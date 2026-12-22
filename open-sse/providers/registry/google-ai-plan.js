// Google AI Ultra plan via the Gemini Interactions per-user quota endpoint.
// Requests are Gemini-shaped internally; the executor converts to/from Interactions.
export const GOOGLE_AI_PLAN_USER_AGENT = "opencode/2.5.1";
export const GOOGLE_AI_PLAN_QUOTA_SCOPE = "https://www.googleapis.com/auth/generative-language.peruserquota";

export default {
  id: "google-ai-plan",
  priority: 20,
  alias: "gaip",
  uiAlias: "gaip",
  display: {
    name: "Google AI Ultra",
    icon: "diamond",
    color: "#4285F4",
    website: "https://ai.dev/connect",
    notice: {
      text: "Connects through OpenCode's Google sign-in (Google may show OpenCode on the consent screen). Requires an active Google AI Ultra plan; requests follow the Gemini API Unpaid Services terms (Google may use and review prompts), so avoid confidential code.",
      signupUrl: "https://ai.dev/ultra",
    },
  },
  category: "oauth",
  transport: {
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    format: "gemini",
    interactionsPath: "/interactions:createPerUserQuota",
    headers: {
      "User-Agent": GOOGLE_AI_PLAN_USER_AGENT,
    },
    // Per-model allowance read; stays on v1alpha while chat goes through v1beta
    usage: {
      quotaBaseUrl: "https://generativelanguage.googleapis.com/v1alpha/models",
    },
    // Admitted requests are charged even when they fail: two retries for transient errors;
    // 403 retries only the provisioning refusal (executor computeRetryDelay vetoes others)
    retry: {
      "403": { attempts: 4 },
      "502": { attempts: 2, delayMs: 2000 },
      "503": { attempts: 2, delayMs: 2000 },
      "504": { attempts: 2, delayMs: 2000 },
    },
  },
  features: {
    usage: true,
  },
  models: [
    { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
    { id: "gemini-4-neon", name: "Gemini 4 Neon" },
    { id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
    { id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash-Lite" },
    { id: "gemini-flash-lite-latest", name: "Gemini Flash-Lite Latest" },
  ],
  oauth: {
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    clientId: "680186431664-n77kagmc2shlutibutg718vdv027dpl1.apps.googleusercontent.com",
    clientSecret: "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",
    scopes: ["openid", "email", "profile", GOOGLE_AI_PLAN_QUOTA_SCOPE],
  },
};
