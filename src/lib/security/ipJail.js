// IP jail: block a caller that keeps failing auth, probing paths, or tripping
// abuse rules — without an operator having to watch the log.
//
// Strikes are counted in-process per IP with a decay window; a strike threshold
// writes a row into ipBans (shared, persisted) so every route can cheaply ask
// "is this caller banned?" via enforceIpBan().
import { isIpBanned, banIp, recordAbuseEvent, listIpBans, unbanIp } from "@/lib/db/repos/abuseRepo.js";

export const DEFAULT_STRIKE_LIMIT = 12;
export const DEFAULT_STRIKE_WINDOW_MS = 10 * 60 * 1000;
export const DEFAULT_JAIL_MS = 30 * 60 * 1000;

/** ip -> { strikes, firstAt, lastAt } */
const strikes = new Map();

export function getRequestIp(request) {
  const headers = request?.headers;
  const forwarded = headers?.get?.("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim();
  return (
    headers?.get?.("x-real-ip") ||
    headers?.get?.("cf-connecting-ip") ||
    headers?.get?.("x-client-ip") ||
    "unknown"
  );
}

/**
 * Register a bad event for this IP. When the threshold is crossed the IP is
 * jailed (persisted ban) and a security event is written. Returns the ban when
 * one was created, else null.
 */
export async function noteStrike(request, { type = "auth.fail", severity = "warn", limit = DEFAULT_STRIKE_LIMIT, windowMs = DEFAULT_STRIKE_WINDOW_MS, jailMs = DEFAULT_JAIL_MS, detail = null } = {}) {
  const ip = getRequestIp(request);
  if (!ip || ip === "unknown") return null;
  const now = Date.now();
  const entry = strikes.get(ip) || { strikes: 0, firstAt: now, lastAt: now };
  if (now - entry.firstAt > windowMs) {
    entry.strikes = 0;
    entry.firstAt = now;
  }
  entry.strikes += 1;
  entry.lastAt = now;
  strikes.set(ip, entry);

  await recordAbuseEvent({ ip, type, severity, path: request?.nextUrl?.pathname || null, detail });

  if (entry.strikes < limit) return null;
  strikes.delete(ip);
  const ban = await banIp({ ip, reason: `${type} x${limit}`, durationMs: jailMs, bannedBy: "auto-jail" });
  return ban;
}

/**
 * Gate for request handlers: returns a 403 Response when the caller is jailed,
 * or null when the request may proceed. Fail-open on storage errors so a corrupt
 * DB never locks the whole gateway.
 */
export async function enforceIpBan(request) {
  const ip = getRequestIp(request);
  if (!ip || ip === "unknown") return null;
  try {
    if (!(await isIpBanned(ip))) return null;
  } catch {
    return null;
  }
  return new Response(
    JSON.stringify({ error: { message: "This IP is temporarily blocked.", type: "ip_banned", code: "ip_banned" } }),
    { status: 403, headers: { "content-type": "application/json" } }
  );
}

export function getStrikeSnapshot() {
  const now = Date.now();
  return [...strikes.entries()]
    .filter(([, v]) => now - v.firstAt <= DEFAULT_STRIKE_WINDOW_MS)
    .map(([ip, v]) => ({ ip, strikes: v.strikes, windowStartedAt: v.firstAt, lastStrikeAt: v.lastAt }));
}

export function clearStrikes(ip) {
  if (ip) return strikes.delete(ip);
  strikes.clear();
  return true;
}

export { listIpBans, unbanIp };

export default { getRequestIp, noteStrike, enforceIpBan, getStrikeSnapshot, clearStrikes, listIpBans, unbanIp };
