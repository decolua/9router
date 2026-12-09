/**
 * Antigravity / Google Cloud Code "verify your account" challenge and appeal links.
 *
 * Google answers some Antigravity requests with `403 VALIDATION_REQUIRED` ("Verify your
 * account to continue") or `403 PERMISSION_DENIED (TOS_VIOLATION)` ("This service has been
 * disabled in this account for violation of Terms of Service") and ships the URL that
 * unlocks or appeals the account in the error body: `error.details[].metadata.validation_url`,
 * `.appeal_url`, `error.details[].links[].url`, `ineligibleTiers[].validationUrl`, or free text.
 * A `RESTRICTED_AGE` refusal can omit the URL, so Google's age verification page is used.
 *
 * Ported from OmniRoute's antigravityVerification.ts and the verification classifier in its
 * errorClassifier.ts (MIT, (c) 2026 Cheaper Inference).
 *
 * Pure (no DB, no logging): the URL can carry a continuation token, so callers must never log
 * it or echo it into a client-facing error body. Only Google account or appeal hosts are ever
 * accepted as a link.
 */

const ACCOUNTS_HOST = "accounts.google.com";
const MYACCOUNT_HOST = "myaccount.google.com";
const FORMS_HOST = "forms.gle";
const DOCS_HOST = "docs.google.com";
const AGE_VERIFICATION_PATH = "/age-verification";
export const GOOGLE_AGE_VERIFICATION_URL = `https://${MYACCOUNT_HOST}${AGE_VERIFICATION_PATH}`;

// Cooldown for a connection that answered with a verification challenge: the operator clears
// it in a browser, so retrying sooner only repeats the 403.
export const VERIFICATION_COOLDOWN_MS = 24 * 60 * 60 * 1000;

const VERIFICATION_WORDING = /validation|verif|appeal|tos_violation|violation of terms|restricted_age/i;
const AGE_VERIFICATION_WORDING =
  /\brestricted_age\b|\bage verification\b|\bverif(?:y|ied) your age\b|\bmust be (?:at least )?18 years old\b/i;
// Bounded quantifier keeps the scan linear on untrusted upstream text. A backslash ends the
// link unless it escapes a slash, so raw text like `...x=1\"` does not leak into the URL.
const FREE_TEXT_URL =
  /https:(?:\\\/\\\/|\/\/)(?:accounts\.google\.com|myaccount\.google\.com|forms\.gle|docs\.google\.com(?:\/|\\\/)forms)(?:\/|\\\/)(?:[^\s"'\\<>]|\\\/){1,2048}/i;
// Masking goes further than extraction: a raw JSON body may hide the continuation token behind
// a `&`, and masking too much is the safe side for a log.
const ANY_VERIFICATION_URL =
  /https?:(?:\\\/\\\/|\/\/)(?:myaccount\.google\.com(?![\w.@-])|accounts\.google\.com|forms\.gle|docs\.google\.com(?:\/|\\\/)forms(?:\/|\\\/))[^\s"'<>]*/gi;

const DEACTIVATED_WORDING = /violation of terms of service|tos_violation|disabled in this account|has been disabled/i;
const VERIFICATION_REQUIRED_WORDING = /\b(?:validation_required|restricted_age)\b|verify your account to continue/i;

const asRecord = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : null);
const asArray = (value) => (Array.isArray(value) ? value : []);

/** Only Google account verification or official Google appeal forms are ever surfaced as a link. */
export function isGoogleVerificationUrl(candidate) {
  if (typeof candidate !== "string" || candidate.length === 0) return false;
  try {
    const parsed = new URL(candidate.replace(/\\\//g, "/"));
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (host === ACCOUNTS_HOST || host === MYACCOUNT_HOST || host === FORMS_HOST) return true;
    return host === DOCS_HOST && parsed.pathname.startsWith("/forms/");
  } catch {
    return false;
  }
}

const hasAgeWording = (value) => typeof value === "string" && AGE_VERIFICATION_WORDING.test(value);
const isRestrictedAge = (record) =>
  record.reasonCode === "RESTRICTED_AGE" || record.reason === "RESTRICTED_AGE" || hasAgeWording(record.reasonMessage);

function collectJsonCandidates(json, out) {
  for (const tier of asArray(json.ineligibleTiers)) {
    const record = asRecord(tier);
    if (!record) continue;
    out.push(record.validationUrl, record.validation_url, record.appeal_url);
    if (isRestrictedAge(record)) out.push(GOOGLE_AGE_VERIFICATION_URL);
  }
  out.push(json.validationUrl, json.validation_url, json.appeal_url);
  if (isRestrictedAge(json)) out.push(GOOGLE_AGE_VERIFICATION_URL);

  const err = asRecord(json.error) ?? json;
  const details = asArray(err.details).map(asRecord).filter(Boolean);
  for (const detail of details) {
    const meta = asRecord(detail.metadata);
    if (meta) out.push(meta.validation_url, meta.validationUrl, meta.appeal_url, meta.appealUrl);
    if (isRestrictedAge(detail) || (meta && isRestrictedAge(meta))) out.push(GOOGLE_AGE_VERIFICATION_URL);
  }
  if (isRestrictedAge(err) || hasAgeWording(err.message)) out.push(GOOGLE_AGE_VERIFICATION_URL);

  // Help links are generic (they also point at support pages), so only trust them when the
  // error itself is a verification challenge.
  const message = typeof err.message === "string" ? err.message : "";
  const isVerificationError =
    VERIFICATION_WORDING.test(message) ||
    details.some((d) => typeof d.reason === "string" && VERIFICATION_WORDING.test(d.reason));
  if (!isVerificationError) return;
  for (const detail of details) for (const link of asArray(detail.links)) out.push(asRecord(link)?.url);
}

/**
 * Best-effort extraction of the Google account-verification URL from an upstream payload
 * (parsed JSON or raw text). Returns the normalized URL, or null.
 */
export function extractVerificationUrl(payload) {
  if (payload === null || payload === undefined) return null;

  let json = payload;
  let text = "";
  if (typeof payload === "string") {
    text = payload;
    try { json = JSON.parse(payload); } catch { json = null; }
  }

  const candidates = [];
  const root = asRecord(Array.isArray(json) ? json[0] : json);
  if (root) collectJsonCandidates(root, candidates);

  if (text && VERIFICATION_WORDING.test(text)) {
    const match = text.match(FREE_TEXT_URL);
    if (match) candidates.push(match[0]);
  }
  if (!root && hasAgeWording(text)) candidates.push(GOOGLE_AGE_VERIFICATION_URL);

  for (const candidate of candidates) {
    const normalized = typeof candidate === "string" ? candidate.replace(/\\\//g, "/") : candidate;
    if (isGoogleVerificationUrl(normalized)) return new URL(normalized).href;
  }
  return null;
}

/** Masks Google account and appeal links before an upstream body is logged or returned. */
export function redactVerificationUrls(text) {
  return typeof text === "string" ? text.replace(ANY_VERIFICATION_URL, "[verification-url]") : text;
}

/**
 * True for a recoverable verification challenge (VALIDATION_REQUIRED, RESTRICTED_AGE,
 * "Verify your account to continue"). A body that also carries a Terms-of-Service
 * deactivation phrase is a ban, not a challenge, and stays out.
 */
export function isAntigravityVerificationRequired(bodyText) {
  const text = String(bodyText || "");
  return VERIFICATION_REQUIRED_WORDING.test(text) && !DEACTIVATED_WORDING.test(text);
}

/** True when Google disabled the account for a Terms-of-Service violation (needs an appeal). */
export function isAntigravityAccountDeactivated(bodyText) {
  return DEACTIVATED_WORDING.test(String(bodyText || ""));
}

/** Reads the persisted link from a connection's providerSpecificData (validated). */
export function readStoredVerificationUrl(providerSpecificData) {
  const url = asRecord(providerSpecificData)?.verificationUrl;
  return isGoogleVerificationUrl(url) ? url : null;
}

export function readVerificationCooldownUntil(providerSpecificData) {
  const until = asRecord(providerSpecificData)?.verificationCooldownUntil;
  return typeof until === "string" && Number.isFinite(Date.parse(until)) ? until : null;
}

/**
 * Build the dashboard action from the validated link stored on the connection. My Account
 * pages otherwise open under the browser's default Google account, so the link goes through
 * the account chooser for the connection's own email.
 */
export function getGoogleVerificationAction(providerSpecificData, email) {
  const href = readStoredVerificationUrl(providerSpecificData);
  if (!href) return null;

  const destination = new URL(href.replace(/\\\//g, "/"));
  if (destination.hostname !== MYACCOUNT_HOST) return { href, isAgeVerification: false };

  const isAgeVerification = destination.pathname === AGE_VERIFICATION_PATH;
  const accountEmail = typeof email === "string" ? email.trim() : "";
  if (!accountEmail.includes("@")) return { href: destination.href, isAgeVerification };

  destination.searchParams.set("authuser", accountEmail);
  const chooser = new URL(`https://${ACCOUNTS_HOST}/AccountChooser`);
  chooser.searchParams.set("Email", accountEmail);
  chooser.searchParams.set("continue", destination.href);
  return { href: chooser.href, isAgeVerification };
}
