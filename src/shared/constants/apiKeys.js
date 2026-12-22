// Editable API key metadata (name + free-text note). The API rejects input
// beyond these bounds (400) instead of truncating it silently.
export const API_KEY_NAME_MAX_LENGTH = 100;
export const API_KEY_NOTE_MAX_LENGTH = 500;

// Per-key usage limit: one amount (USD or tokens) per reset period, plus an
// optional expiry. Absent limit/expiry = unlimited (legacy behaviour).
export const KEY_LIMIT_TYPES = [
  { value: "usd", label: "USD ($)" },
  { value: "tokens", label: "Tokens" },
];
export const KEY_LIMIT_RESETS = [
  { value: "never", label: "Never", per: "in total" },
  { value: "daily", label: "Daily", per: "per day" },
  { value: "weekly", label: "Weekly", per: "per week" },
  { value: "monthly", label: "Monthly", per: "per month" },
];
export const KEY_LIMIT_DEFAULT_RESET = "monthly";
// Usage ratio at which the dashboard meter turns amber.
export const KEY_LIMIT_WARN_RATIO = 0.8;
// Upper bounds reject typos (e.g. an extra 0) rather than real budgets.
export const KEY_LIMIT_MAX = { usd: 1_000_000, tokens: 1_000_000_000_000 };
export const KEY_EXPIRY_PRESETS = [
  { value: "never", label: "Never", days: null },
  { value: "7d", label: "7 days", days: 7 },
  { value: "30d", label: "30 days", days: 30 },
  { value: "90d", label: "90 days", days: 90 },
  { value: "custom", label: "Custom date", days: null },
];
