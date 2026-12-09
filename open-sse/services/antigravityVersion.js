/**
 * Antigravity hub version: follows Google's release feed so the advertised client never
 * falls behind the minimum version the backend accepts.
 *
 * Ported from OmniRoute's antigravityVersion.ts (MIT, (c) 2026 Cheaper Inference). Only the
 * IDE/hub product is carried; the CLI feed is not used by 9Router.
 *
 * Resolution order: operator override, then the newest feed release, then the floor. The
 * floor is also what a failed lookup reports. A failed lookup is not retried for 15 minutes,
 * so a refused feed never adds a round trip to every chat request.
 */

import { ANTIGRAVITY_IDE_VERSION as FLOOR_VERSION } from "../providers/shared.js";
import { buildAntigravityUserAgent } from "../../src/mitm/antigravityIdeVersion.js";

const HUB_RELEASE_FEED_URL = "https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/releases";

export const ANTIGRAVITY_VERSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const ANTIGRAVITY_VERSION_FETCH_TIMEOUT_MS = 5_000;
export const ANTIGRAVITY_VERSION_FAILURE_BACKOFF_MS = 15 * 60 * 1000;
const MAX_RESPONSE_BYTES = 512 * 1024;

// Operator pin for the hub version. Only a plain x.y.z is accepted, so a malformed value
// never reaches the wire. A valid override wins over the feed and the floor.
export const ANTIGRAVITY_HUB_VERSION_OVERRIDE_ENV = "ANTIGRAVITY_HUB_CLIENT_VERSION";
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

const state = { cache: null, inFlight: null, failedAt: undefined, warnedAt: undefined, generation: 0 };
const rejectedOverrides = new Set();
const LOG_TAG = "[ANTIGRAVITY_VERSION]";

function readOverride() {
  const raw = process.env[ANTIGRAVITY_HUB_VERSION_OVERRIDE_ENV];
  if (!raw) return null;
  if (VERSION_RE.test(raw)) return raw;
  if (!rejectedOverrides.has(raw)) {
    rejectedOverrides.add(raw);
    console.warn(`${LOG_TAG} Ignoring a malformed ${ANTIGRAVITY_HUB_VERSION_OVERRIDE_ENV} (expected x.y.z)`);
  }
  return null;
}

function normalizeVersion(value) {
  if (typeof value !== "string") return null;
  const match = value.trim().replace(/^v/i, "").match(/^(\d{1,4}\.\d{1,4}\.\d{1,4})\b/);
  return match ? match[1] : null;
}

function compareSemver(a, b) {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

function pickNewest(...versions) {
  return versions
    .map(normalizeVersion)
    .filter(Boolean)
    .reduce((best, v) => (!best || compareSemver(v, best) > 0 ? v : best), null);
}

// The feed answers `[{ version, execution_id }]`; the newest version wins.
function parseReleaseFeed(payload) {
  return Array.isArray(payload) ? pickNewest(...payload.map((entry) => entry?.version)) : null;
}

async function fetchFeed(fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ANTIGRAVITY_VERSION_FETCH_TIMEOUT_MS);
  try {
    // redirect:"error" keeps the lookup on the pinned host.
    const res = await fetchImpl(HUB_RELEASE_FEED_URL, {
      headers: { Accept: "application/json", "User-Agent": "9Router-AntigravityVersion/1.0" },
      redirect: "error",
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`feed returned ${res.status}`);
    const text = await res.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new Error("Version response too large");
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

function describeFailure(error) {
  if (error?.name === "AbortError" || error?.name === "TimeoutError") return "timeout";
  if (error instanceof SyntaxError) return "invalid_json";
  const status = /returned (\d{3})$/.exec(error?.message || "");
  if (status) return `http_${status[1]}`;
  return error?.message === "Version response too large" ? "too_large" : "network";
}

/** Resolve the hub version to advertise; concurrent callers share one lookup. */
export async function resolveAntigravityIdeVersion(fetchImpl = fetch) {
  const override = readOverride();
  if (override) return override;

  const now = Date.now();
  if (state.cache && now - state.cache.fetchedAt < ANTIGRAVITY_VERSION_CACHE_TTL_MS) {
    return pickNewest(state.cache.version, FLOOR_VERSION) ?? FLOOR_VERSION;
  }
  if (state.inFlight) return state.inFlight;
  if (state.failedAt !== undefined && now - state.failedAt < ANTIGRAVITY_VERSION_FAILURE_BACKOFF_MS) {
    return pickNewest(state.cache?.version, FLOOR_VERSION) ?? FLOOR_VERSION;
  }

  const generation = state.generation;
  state.inFlight = (async () => {
    let resolved = null;
    let failure = null;
    try {
      resolved = parseReleaseFeed(await fetchFeed(fetchImpl));
    } catch (error) {
      failure = error;
    }
    const version = pickNewest(resolved, state.cache?.version, FLOOR_VERSION) ?? FLOOR_VERSION;
    if (state.generation === generation) {
      if (resolved) {
        state.cache = { fetchedAt: Date.now(), version };
        state.failedAt = undefined;
        state.warnedAt = undefined;
      } else {
        state.failedAt = Date.now();
        // Warn once per outage; the raw error text is never logged.
        if (state.warnedAt === undefined) {
          state.warnedAt = state.failedAt;
          console.warn(`${LOG_TAG} release lookup failed (${describeFailure(failure)}); reporting ${version} until it recovers`);
        }
      }
    }
    return version;
  })();

  try {
    return await state.inFlight;
  } finally {
    if (state.generation === generation) state.inFlight = null;
  }
}

/** Sync read for header builders: override, then the cached feed value, then the floor. */
export function getCachedAntigravityIdeVersion() {
  return readOverride() ?? state.cache?.version ?? FLOOR_VERSION;
}

/** The hub User-Agent for the version currently advertised (`cl=` only for a recorded build). */
export function getAntigravityIdeUserAgent() {
  return buildAntigravityUserAgent(getCachedAntigravityIdeVersion());
}

/** Start a lookup without waiting for it; the next request picks the result up. */
export function refreshAntigravityIdeVersionInBackground() {
  if (process.env.NODE_ENV === "test") return; // unit tests must not reach the live feed
  resolveAntigravityIdeVersion().catch(() => { /* resolve never rejects; guard anyway */ });
}

export function seedAntigravityIdeVersionCache(version, fetchedAt = Date.now()) {
  const normalized = normalizeVersion(version);
  if (!normalized) throw new TypeError(`Invalid Antigravity version: ${version}`);
  state.cache = { fetchedAt, version: normalized };
}

/** Reset cache, in-flight lookup and failure backoff (tests and operator reloads). */
export function clearAntigravityVersionCaches() {
  state.generation += 1;
  state.cache = null;
  state.inFlight = null;
  state.failedAt = undefined;
  state.warnedAt = undefined;
  rejectedOverrides.clear();
}
