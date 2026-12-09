// Persists Google's account-verification link on an Antigravity connection so the dashboard
// can offer it, and clears it again once the account serves traffic. Ported from OmniRoute's
// antigravityVerificationState.ts (MIT, (c) 2026 Cheaper Inference).
// The link carries a continuation token: never log it.
import { getProviderConnectionById, updateProviderConnection } from "@/lib/localDb";
import {
  readStoredVerificationUrl,
  readVerificationCooldownUntil,
  VERIFICATION_COOLDOWN_MS,
} from "open-sse/services/antigravityVerification.js";

const VERIFICATION_KEYS = ["verificationUrl", "verificationAt", "verificationCooldownUntil"];

/** providerSpecificData without the verification fields. */
export function withoutVerificationState(providerSpecificData) {
  const next = { ...(providerSpecificData || {}) };
  for (const key of VERIFICATION_KEYS) delete next[key];
  return next;
}

/** Keep the link (and the cooldown end) for this connection. Returns true when it wrote. */
export async function recordAntigravityVerification(connectionId, url) {
  if (!connectionId || connectionId === "noauth") return false;
  const conn = await getProviderConnectionById(connectionId);
  if (!conn) return false;
  const current = conn.providerSpecificData || {};
  const now = Date.now();
  const priorUntil = readVerificationCooldownUntil(current);
  const startCooldown = !priorUntil || Date.parse(priorUntil) <= now;
  const newLink = url && url !== readStoredVerificationUrl(current);
  if (!startCooldown && !newLink) return false;

  await updateProviderConnection(connectionId, {
    providerSpecificData: {
      ...current,
      verificationAt: new Date(now).toISOString(),
      ...(url ? { verificationUrl: url } : {}),
      ...(startCooldown ? { verificationCooldownUntil: new Date(now + VERIFICATION_COOLDOWN_MS).toISOString() } : {}),
    },
  });
  return true;
}

/** Clear verification state after a successful request or connection test. */
export async function clearAntigravityVerification(connectionId, providerSpecificData) {
  if (!connectionId || connectionId === "noauth") return false;
  const hasState = VERIFICATION_KEYS.some((key) => providerSpecificData?.[key]);
  if (!hasState) return false;
  // Re-read: the snapshot the request started with may predate a newer challenge.
  const conn = await getProviderConnectionById(connectionId);
  if (!conn || !VERIFICATION_KEYS.some((key) => conn.providerSpecificData?.[key])) return false;
  await updateProviderConnection(connectionId, { providerSpecificData: withoutVerificationState(conn.providerSpecificData) });
  return true;
}
