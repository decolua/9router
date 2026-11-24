/**
 * OAuth Configuration Constants — static data lives in registry, re-exported here for consumers.
 */
import { platform, arch } from "os";
import { ANTIGRAVITY_OAUTH_CLIENT, GOOGLE_OAUTH_CLIENT } from "open-sse/providers/shared.js";
import { PROVIDER_OAUTH, PROVIDERS as REGISTRY_PROVIDERS } from "open-sse/providers/index.js";

/**
 * Get the platform enum value based on the current OS.
 * Matches Antigravity binary's ClientMetadata.Platform enum.
 */
function getOAuthPlatformEnum() {
  const os = platform();
  const architecture = arch();
  if (os === "darwin") return architecture === "arm64" ? 2 : 1;
  if (os === "linux") return architecture === "arm64" ? 4 : 3;
  if (os === "win32") return 5;
  return 0;
}

// Claude OAuth Configuration (Authorization Code Flow with PKCE)
export const CLAUDE_CONFIG = { ...PROVIDER_OAUTH["claude"] };

// Codex (OpenAI) OAuth Configuration (Authorization Code Flow with PKCE)
export const CODEX_CONFIG = { ...PROVIDER_OAUTH["codex"] };

// Gemini (Google) OAuth Configuration (Standard OAuth2)
// clientId/clientSecret from GOOGLE_OAUTH_CLIENT (shared.js) — not stored in registry
export const GEMINI_CONFIG = { ...GOOGLE_OAUTH_CLIENT, ...PROVIDER_OAUTH["gemini-cli"] };

// Qoder OAuth Configuration (Device Token Flow with PKCE).
// Device tokens are long-lived (~30 days for access, ~360 for refresh).
// The upstream refresh endpoint at center.qoder.sh returns 403 for our
// flow — we accept that and surface it to the user as "re-login" instead
// of attempting to silently rotate.
export const QODER_CONFIG = { ...PROVIDER_OAUTH["qoder"] };

// Qoder CN (qoder.com.cn) — same device flow as intl Qoder, CN endpoints.
export const QODER_CN_CONFIG = { ...PROVIDER_OAUTH["qoder-cn"] };

// QwenWork (gateway.qwenwork.cn) — same Qoder device flow, CN Qwen agent
// endpoints. Extra oauth-block fields vs qoder: clientId + redirectUri are
// appended to the device-code URL, and userInfoEnvelope "accountContext"
// switches fetchUserInfo to the {data:{user:{...}}} envelope shape.
export const QWENWORK_CONFIG = {
  ...PROVIDER_OAUTH["qwenwork"],
  // Defensive fallbacks in case the registry block hasn't landed yet.
  ...(PROVIDER_OAUTH["qwenwork"] ? {} : {
    loginUrl: "https://gateway.qwenwork.cn/device/selectAccounts",
    deviceTokenUrl: "https://gateway.qwenwork.cn/api/v1/deviceToken/poll",
    refreshUrl: "https://gateway.qwenwork.cn/api/v1/deviceToken/refresh",
    userInfoUrl: "https://gateway.qwenwork.cn/api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing",
  }),
  clientId: PROVIDER_OAUTH["qwenwork"]?.clientId || "e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb",
  redirectUri: PROVIDER_OAUTH["qwenwork"]?.redirectUri || "qwenwork-cn://",
  userInfoEnvelope: "accountContext",
  siteId: "qwenwork",
};

// QwenWork enterprise flagship (企业旗舰版) — same protocol as the public
// cloud, but the deployable lives on the enterprise's own domain, asked at
// sign-in (device-code request param "domain"). No redirect_uri: the
// flagship's /device/selectAccounts refuses one. The config's gateway URLs
// are placeholders — the provider rewrites them onto https://<domain> when
// the user enters one (see providers/qwenwork-enterprise.js).
export const QWENWORK_ENTERPRISE_CONFIG = {
  ...QWENWORK_CONFIG,
  // No redirect_uri on the enterprise device flow.
  redirectUri: null,
  siteId: "qwenwork-enterprise",
  enterprise: true,
};

// iFlow OAuth Configuration (Authorization Code)
export const IFLOW_CONFIG = { ...PROVIDER_OAUTH["iflow"] };

// Antigravity OAuth Configuration (Standard OAuth2 with Google)
// clientId/clientSecret from ANTIGRAVITY_OAUTH_CLIENT (shared.js) — not stored in registry
// loadCodeAssistClientMetadata is dynamic (runtime platform detection)
export const ANTIGRAVITY_CONFIG = {
  ...ANTIGRAVITY_OAUTH_CLIENT,
  ...PROVIDER_OAUTH["antigravity"],
  loadCodeAssistClientMetadata: JSON.stringify({ ideType: 9, platform: getOAuthPlatformEnum(), pluginType: 2 }),
};

/**
 * Get client metadata using numeric enum values for API calls.
 * @returns {{ ideType: number, platform: number, pluginType: number }}
 */
export function getOAuthClientMetadata() {
  return { ideType: 9, platform: getOAuthPlatformEnum(), pluginType: 2 };
}

// Google AI plan (per-user quota) — Authorization Code + PKCE, DPoP-bound refresh token
export const GOOGLE_AI_PLAN_CONFIG = { ...PROVIDER_OAUTH["google-ai-plan"] };

// OpenAI OAuth Configuration (Authorization Code Flow with PKCE)
export const OPENAI_CONFIG = { ...PROVIDER_OAUTH["openai"] };

// GitHub Copilot OAuth Configuration (Device Code Flow)
export const GITHUB_CONFIG = { ...PROVIDER_OAUTH["github"] };

// Kiro OAuth Configuration (multi-method: AWS Builder ID / IDC / Social / Import Token)
export const KIRO_CONFIG = { ...PROVIDER_OAUTH["kiro"] };

// AWS region allowlist pattern — prevents SSRF via region injection into upstream URLs (GHSA-6mwv-4mrm-5p3m)
export const AWS_REGION_PATTERN = /^[a-z]{2}-[a-z]+-\d{1,2}$/;

// Reject any region that is not a valid AWS region before interpolating it into a URL
export function assertValidAwsRegion(region) {
  if (typeof region !== "string" || !AWS_REGION_PATTERN.test(region)) {
    throw new Error("Invalid region");
  }
  return region;
}

// Cursor OAuth Configuration (Import Token from Cursor IDE)
// tokenStoragePaths: user-reference only, not stored in registry
export const CURSOR_CONFIG = {
  ...PROVIDER_OAUTH["cursor"],
  tokenStoragePaths: {
    linux: "~/.config/Cursor/User/globalStorage/state.vscdb",
    macos: "/Users/<user>/Library/Application Support/Cursor/User/globalStorage/state.vscdb",
    windows: "%APPDATA%\\Cursor\\User\\globalStorage\\state.vscdb",
  },
};

// Kimi Code OAuth (Device Code Flow) — merged into provider id `kimi` (dual auth)
// clientId: registry first, env override for forks
export const KIMI_CONFIG = {
  ...PROVIDER_OAUTH["kimi"],
  clientId:
    process.env.KIMI_CODING_OAUTH_CLIENT_ID ||
    process.env.KIMI_OAUTH_CLIENT_ID ||
    REGISTRY_PROVIDERS["kimi"]?.clientId ||
    PROVIDER_OAUTH["kimi"]?.clientId,
};
// Back-compat alias for any remaining KIMI_CODING_CONFIG imports
export const KIMI_CODING_CONFIG = KIMI_CONFIG;

// KiloCode OAuth Configuration (Custom Device Auth Flow)
export const KILOCODE_CONFIG = { ...PROVIDER_OAUTH["kilocode"] };

// Cline OAuth Configuration (Local Callback Flow via app.cline.bot)
export const CLINE_CONFIG = { ...PROVIDER_OAUTH["cline"] };

// ClinePass OAuth Configuration (shares Cline's OAuth endpoints)
export const CLINEPASS_CONFIG = { ...PROVIDER_OAUTH["clinepass"] };

// GitLab Duo OAuth Configuration (Authorization Code Flow with PKCE)
export const GITLAB_CONFIG = { ...PROVIDER_OAUTH["gitlab"] };

// CodeBuddy (Tencent) OAuth Configuration (Browser OAuth Polling Flow)
export const CODEBUDDY_CONFIG = { ...PROVIDER_OAUTH["codebuddy-cn"] };

// CodeBuddy International — same shape as CN, .ai domain (mirror of codebuddy-cn).
export const CODEBUDDY_INTL_CONFIG = { ...PROVIDER_OAUTH["codebuddy-intl"] };

// Kimchi OAuth Configuration (Browser token callback flow)
export const KIMCHI_CONFIG = { ...PROVIDER_OAUTH["kimchi"] };

// Grok CLI / Grok Build OAuth Configuration (Device Code Flow)
// Endpoint: cli-chat-proxy.grok.com — same client_id as xai, different flow + scopes
export const GROK_CLI_CONFIG = { ...PROVIDER_OAUTH["grok-cli"] };

// Muse — subscription device code flow to auth.meta.com, no refresh
// (Meta rejects refresh_token grants; the minted Model API key never expires).
export const MUSE_CONFIG = { ...PROVIDER_OAUTH["muse"] };

// Trae (ByteDance marscode) OAuth — authorization_code flow with local callback.
//   1) POST GetLoginGuidance {loginTraceID} → {Result.LoginHost}
//   2) Browser opens ${loginHost}/authorization?client_id=...&login_trace_id=...&auth_callback_url=${cb}
//   3) Redirect → ${cb}?refreshToken=...&loginHost=...&isRedirect=true
//   4) POST ExchangeToken {ClientID, RefreshToken, ClientSecret:"-"} → {Result.AccessToken, ExpiresAt}
//   5) POST GetUserInfo (x-cloudide-token) → email/name
// Xiaomi MiMo Desktop OAuth — custom ECDH encrypted-callback flow (NOT standard OAuth2).
//   1) Client generates X25519 keypair
//   2) Browser opens ${platformUrl}/authorize?pk=<pubkey>&redirect_uri=http://localhost:<port>/&kn=mimocode&key_name=...
//   3) Redirect → http://localhost:<port>/?u=<base64 encrypted payload>
//   4) Decrypt: ECDH(shared) → SHA256 → AES-256-GCM
//      Layout: [12-byte nonce][32-byte ephemeral pubkey][ciphertext][16-byte GCM tag]
//   5) Result JSON: { uid, sk, url }
export const XIAOMI_MIMO_CONFIG = {
  platformUrl: process.env.MIMO_PLATFORM_URL || "https://platform.xiaomimimo.com",
  defaultBaseUrl: "https://api.xiaomimimo.com/v1",
  kn: "mimocode",
  callbackPath: "/",
  timeoutMs: 300000, // 5 minutes
};

export const TRAE_CONFIG = {
  clientId: "ono9krqynydwx5",
  clientSecret: "-",
  loginGuidanceUrls: [
    "https://api.marscode.com/cloudide/api/v3/trae/GetLoginGuidance",
    "https://api.trae.ai/cloudide/api/v3/trae/GetLoginGuidance",
    "https://www.trae.ai/cloudide/api/v3/trae/GetLoginGuidance",
  ],
  apiOrigins: [
    "https://api.marscode.com",
    "https://api.trae.ai",
    "https://www.trae.ai",
    "https://www.marscode.com",
  ],
  exchangeTokenPath: "/cloudide/api/v3/trae/oauth/ExchangeToken",
  getUserInfoPath: "/cloudide/api/v3/trae/GetUserInfo",
  authorizationPath: "/authorization",
  callbackPath: "/callback",
  minAppVersion: "3.5.54",
  defaultAppVersion: "3.5.54",
  defaultAppType: "stable",
  defaultPluginVersion: "local",
  // service machine id is derived at runtime; device_id "0" is the stable default
  defaultDeviceId: "0",
  userAgent: "Trae/1.0.0 antigravity-cockpit-tools",
  webUrl: "https://www.trae.ai",
  authScheme: "Cloud-IDE-JWT",
  tokenLifetimeDays: 14,
  oauthTimeoutMs: 600_000,
};

// Windsurf / Devin CLI OAuth — authorization_code (implicit) flow with local callback.
//   1) Browser opens windsurf.com/windsurf/signin?response_type=token&client_id=...&redirect_uri=${cb}
//   2) Redirect → ${cb}?access_token=${firebaseJWT}&state=...
//   3) POST RegisterUser {firebase_id_token} → {apiKey, apiServerUrl, name}
//   4) POST GetOneTimeAuthToken → GetCurrentUser (best-effort email/plan)
export const WINDSURF_CONFIG = {
  clientId: "3GUryQ7ldAeKEuD2obYnppsnmj58eP5u",
  authBaseUrl: "https://www.windsurf.com",
  signInPath: "/windsurf/signin",
  registerApiBaseUrl: "https://register.windsurf.com",
  registerPath: "/exa.seat_management_pb.SeatManagementService/RegisterUser",
  oneTimeAuthPath: "/exa.seat_management_pb.SeatManagementService/GetOneTimeAuthToken",
  currentUserPath: "/exa.seat_management_pb.SeatManagementService/GetCurrentUser",
  planStatusPath: "/exa.seat_management_pb.SeatManagementService/GetPlanStatus",
  userStatusPath: "/exa.seat_management_pb.SeatManagementService/GetUserStatus",
  defaultApiServerUrl: "https://server.codeium.com",
  firebaseApiKey: "AIzaSyDsOl-1XpT5err0Tcn0TFFod1H8gVGIycY",
  callbackPath: "/windsurf-auth-callback",
  userAgent: "antigravity-cockpit-tools",
  oauthTimeoutMs: 600_000,
};

// GLM Coding (Z.ai) OAuth — ZCode CLI polling flow (NOT PKCE): init mints a
// one-off poll token, the browser opens the server-generated authorize_url,
// poll/ready returns the tokens. The Z.AI OAuth token is then exchanged for a
// platform business JWT and finally a long-lived coding-plan API key (no
// refresh grant).
export const GLM_OAUTH_CONFIG = { ...PROVIDER_OAUTH["glm"] };

// OpenCode Console device sign-in — shared by OpenCode Go and OpenCode Zen.
export const OPENCODE_CONSOLE_CONFIG = { ...PROVIDER_OAUTH["opencode-go"] };

// Zed hosted LLM aggregator — RSA keypair native-app auth (NOT OAuth).
// Client generates ephemeral RSA-2048 keypair; user signs in at zed.dev/native_app_signin;
// Zed redirects to local callback with access_token RSA-encrypted against our public key.
// See open-sse/shared/zedAuth.js for the keypair/decrypt helpers.
export const ZED_HOSTED_CONFIG = {
  webBaseUrl: "https://zed.dev",
  cloudBaseUrl: "https://cloud.zed.dev",
  llmBaseUrl: "https://cloud.zed.dev",
  defaultNativeAppPort: 58443,
  oauthTimeoutMs: 600_000,
};

// Nous Research Portal — OAuth 2.0 Device Code flow (RFC 8628) + agent key minting
export const NOUS_CONFIG = {
  clientId: "hermes-cli",
  portalBaseUrl: "https://portal.nousresearch.com",
  deviceCodeUrl: "https://portal.nousresearch.com/api/oauth/device/code",
  tokenUrl: "https://portal.nousresearch.com/api/oauth/token",
  agentKeyUrl: "https://portal.nousresearch.com/api/oauth/agent-key",
  inferenceBaseUrl: "https://inference-api.nousresearch.com/v1",
  scope: "inference:invoke inference:mint_agent_key",
};

// OAuth timeout (5 minutes)
export const OAUTH_TIMEOUT = 300000;

// Provider list
export const PROVIDERS = {
  CLAUDE: "claude",
  CODEX: "codex",
  GEMINI: "gemini-cli",
  QODER: "qoder",
  QODER_CN: "qoder-cn",
  QWENWORK: "qwenwork",
  IFLOW: "iflow",
  ANTIGRAVITY: "antigravity",
  OPENAI: "openai",
  GITHUB: "github",
  KIRO: "kiro",
  CURSOR: "cursor",
  KIMI: "kimi",
  KIMI_CODING: "kimi",
  KILOCODE: "kilocode",
  CLINE: "cline",
  CLINEPASS: "clinepass",
  GITLAB: "gitlab",
  CODEBUDDY: "codebuddy-cn",
  CODEBUDDY_INTL: "codebuddy-intl",
  KIMCHI: "kimchi",
  GROK_CLI: "grok-cli",
  TRAE: "trae",
  WINDSURF: "windsurf",
  GLM: "glm",
  ZED: "zed",
  NOUS: "nous",
};
