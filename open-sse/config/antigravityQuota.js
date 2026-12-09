// Explicit account exhaustion is not a transient capacity/rate-limit failure.
export const ANTIGRAVITY_QUOTA_EXHAUSTED_REASONS = new Set([
  "QUOTA_EXHAUSTED",
  "INSUFFICIENT_G1_CREDITS_BALANCE",
]);
