// Single owner for the dashboard OAuth confirmation lifecycle.
// Every connect request gets one immutable request id; WAITING_CONFIRMATION is
// a transient state only, and every path must end in exactly one terminal
// state: SUCCESS | FAILED | CANCELLED | TIMED_OUT.

export const CONFIRMATION_TERMINAL_STATES = ["SUCCESS", "FAILED", "CANCELLED", "TIMED_OUT"];

export function createConfirmationRequestId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `confirm_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

// A confirmation belongs to exactly one request. Anything else is stale and
// must be ignored, never allowed to complete a newer request.
export function isStaleConfirmation(requestId, confirmation) {
  if (!requestId) return false;
  return Boolean(confirmation && confirmation.requestId && confirmation.requestId !== requestId);
}

// Map a device-flow poll loop outcome to the single terminal state.
export function terminalFromPollOutcome(outcome) {
  if (outcome?.status === "success") return "SUCCESS";
  if (outcome?.status === "cancelled") return "CANCELLED";
  if (outcome?.status === "timed_out" || /timeout/i.test(String(outcome?.message || outcome?.error || ""))) return "TIMED_OUT";
  return "FAILED";
}

export function isConfirmationTerminal(state) {
  return CONFIRMATION_TERMINAL_STATES.includes(state);
}
