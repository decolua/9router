import pkg from "../../../package.json" with { type: "json" };

// The build is labelled by the day it was cut, not by the npm version. next.config
// stamps APP_RELEASE from the top CHANGELOG heading, so a fork that ships daily
// reads as v27-11-2026 instead of a semver number nobody bumps. Falls back to the
// package version when a build had no changelog heading to read.
const releaseStamp = String(process.env.APP_RELEASE || "").replace(/^v/i, "").trim();
const dayFirst = releaseStamp.match(/^(\d{4})-(\d{2})-(\d{2})$/);
const releaseLabel = dayFirst
  ? `${dayFirst[3]}-${dayFirst[2]}-${dayFirst[1]}`
  : /^\d{2}-\d{2}-\d{4}$/.test(releaseStamp)
    ? releaseStamp
    : pkg.version;

// App configuration
export const APP_CONFIG = {
  name: "9Router Proxy",
  description: "AI Infrastructure Management",
  version: pkg.version,
  release: releaseLabel,
};

// GitHub configuration
export const GITHUB_CONFIG = {
  changelogUrl: "https://raw.githubusercontent.com/serenhope/9router/refs/heads/master/CHANGELOG.md",
  donateUrl: "https://9router.com/api/donate",
  repoUrl: "https://github.com/serenhope/9router",
  apiRepo: "serenhope/9router", // update checks compare the running checkout with this
  branch: "master",
};

// Post-login thank-you dialog: shown once per login, skippable forever.
export const WELCOME_CONFIG = {
  shownKey: "9router:welcomeAfterLogin",
  hideKey: "9router:welcomeNeverShow",
};

// Updater configuration
export const UPDATER_CONFIG = {
  // This install is a fork of the upstream npm package: pulling the published
  // `9router` from npm would hand the operator a different codebase than the one
  // reporting the update, so the command points at this repository instead.
  npmPackageName: "9router",
  repoPackageSpec: "github:serenhope/9router",
  installCmd: "npm install -g github:serenhope/9router",
  installCmdLatest: "npm install -g github:serenhope/9router@master",
  shutdownCountdownSec: 3,
  exitDelayMs: 500,
  statusPort: 20129,
  statusPollIntervalMs: 1000,
  statusLogTailLines: 8,
  installRetries: 3,
  installRetryDelayMs: 5000,
  lingerAfterDoneMs: 30000,
  waitForExitMinMs: 5000,
  waitForExitMaxMs: 20000,
  waitForExitCheckMs: 500,
  appPort: 20128,
};

// Theme configuration
export const THEME_CONFIG = {
  storageKey: "theme",
  defaultTheme: "dark", // "light" | "dark" | "system"
};

// Subscription
export const SUBSCRIPTION_CONFIG = {
  price: 1.0,
  currency: "USD",
  interval: "month",
  planName: "Pro Plan",
};

// API endpoints
export const API_ENDPOINTS = {
  users: "/api/users",
  providers: "/api/providers",
  payments: "/api/payments",
  auth: "/api/auth",
};

export const CONSOLE_LOG_CONFIG = {
  maxLines: 200,
  pollIntervalMs: 1000,
};

// Client-side store TTL: how long fetched data stays fresh before re-fetching
export const CLIENT_STORE_TTL_MS = 60000;

// Quota auto-ping: keep 5h windows warm by sending a tiny request right after reset.
export const QUOTA_AUTOPING_CONFIG = {
  tickIntervalMs: 60000,                // scheduler tick
  pingLeadMs: 5000,                     // fire once reset passes (within tolerance)
  refreshAheadMs: 300000,               // refetch usage when within 5min of reset
  failureCooldownMs: 900000,            // avoid failed ping spam while upstream/auth is unhealthy
  providers: {
    claude: {
      settingsKey: "claudeAutoPing",    // preserve existing settings contract
      quotaKey: "session (5h)",         // quota key returned by usage handler
      pingModel: "claude-haiku-4-5-20251001",
      pingText: "hi",
      pingMaxTokens: 1,
    },
    codex: {
      settingsKey: "codexAutoPing",
      quotaKey: "session",
      pingWhenResetAtSlides: true,
      resetAtDriftMs: 30000,
      minPingIntervalMs: 600000,
      skipWhenBlockingQuotaExhausted: true,
      // gpt-5.6-terra is the lightweight model for auto-pinging Codex 5h reset window.
      pingModel: "gpt-5.6-terra",
      pingText: "hi",
      pingInstructions: "Reply with OK.",
      pingReasoningEffort: "none",
    },
  },
};

// Telegram auto-backup: send the full DB export (same payload as the manual
// Download Backup) to the owner chat on an interval.
export const AUTO_BACKUP_CONFIG = {
  minIntervalHours: 1, // refuse schedules tighter than hourly
  retryDelayMs: 1800000, // retry after a failed send (30min)
  maxBytes: 45 * 1024 * 1024, // Telegram bot upload cap is 50MB. stay under it
};

// Re-export from providers.js for backward compatibility
export {
  FREE_PROVIDERS,
  OAUTH_PROVIDERS,
  DEVICE_PROVIDERS,
  APIKEY_PROVIDERS,
  WEB_COOKIE_PROVIDERS,
  AI_PROVIDERS,
  AUTH_METHODS,
} from "./providers.js";

// Re-export from models.js for backward compatibility
export {
  PROVIDER_MODELS,
  AI_MODELS,
} from "./models.js";
