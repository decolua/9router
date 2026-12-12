"use strict";

// Rewrite Antigravity IDE markers on generation requests so upstream AG 2.x
// backend accepts them. Catalog and other passthrough requests retain the
// client's current identity. Hardcoded MVP — toggle/version configurable later.

// Single source of truth for the impersonated client identity. This module is
// copied verbatim into the standalone/CLI MITM bundle, so it must stay
// import-free — open-sse/providers/shared.js imports FROM here, never the
// reverse.
//
// Official Antigravity Hub Desktop fingerprint captured from macOS arm64.
// Keep this static even when 9router runs on Linux: the provider profile is
// intentionally matching the Hub client, not the server host.
// Floor only: the executor follows the hub release feed at runtime
// (open-sse/services/antigravityVersion.js) and never advertises less than this.
// Port of OmniRoute's hub floor (MIT, (c) 2026 Cheaper Inference).
const ANTIGRAVITY_IDE_VERSION = "2.38.0";
const ANTIGRAVITY_IDE_VERSION_OVERRIDE_ENABLED = true;

const ANTIGRAVITY_UA_HUB_PREFIX = "antigravity/hub/";
const ANTIGRAVITY_UA_BARE_PREFIX = "antigravity/";
const ANTIGRAVITY_UA_PLATFORM_SUFFIX = " (aidev_client; os_type=darwin; arch=arm64";

// Released builds of the Go binary the IDE spawns in hub mode. `changelist` is Google's
// internal Piper changelist: not derivable from a version, so it is recorded per captured
// build. A version without a row sends no `cl=` at all, because a stale changelist paired
// with a newer version is a worse fingerprint than none. Captured live from Antigravity IDE
// 2.9.0 on macOS arm64 (2026-12-05); ported from OmniRoute (MIT, (c) 2026 Cheaper Inference).
const ANTIGRAVITY_HUB_KNOWN_BUILDS = [
  { hub: "2.38.0", changelist: "1036773067" },
];

function resolveHubChangelist(version) {
  const override = String(process.env.ANTIGRAVITY_HUB_CL || "").trim();
  if (/^\d{1,12}$/.test(override)) return override;
  return ANTIGRAVITY_HUB_KNOWN_BUILDS.find((build) => build.hub === version)?.changelist ?? null;
}

// `antigravity/hub/2.38.0 (aidev_client; os_type=darwin; arch=arm64; cl=1036773067)`
function buildAntigravityUserAgent(version) {
  const cl = resolveHubChangelist(version);
  return `${ANTIGRAVITY_UA_HUB_PREFIX}${version}${ANTIGRAVITY_UA_PLATFORM_SUFFIX}${cl ? `; cl=${cl}` : ""})`;
}

function shouldRewriteMetadata(metadata) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  if (String(metadata.ideName || "").toLowerCase() === "antigravity") return true;
  if (String(metadata.ideType || "").toUpperCase() === "ANTIGRAVITY") return true;
  return Object.prototype.hasOwnProperty.call(metadata, "ideVersion");
}

// Everything after the version token (e.g. " darwin/arm64") is preserved
// verbatim; an absent suffix yields "".
function trailingSuffix(userAgent, prefix) {
  const rest = userAgent.slice(prefix.length);
  const separatorIndex = rest.indexOf(" ");
  return separatorIndex === -1 ? "" : rest.slice(separatorIndex);
}

function rewriteAntigravityUserAgent(userAgent, version) {
  if (typeof userAgent !== "string") return userAgent;
  // Two branches, not one clever regex: the hub form must re-emit `hub/`
  // while the bare form must not, and no single template can produce both.
  if (userAgent.startsWith(ANTIGRAVITY_UA_HUB_PREFIX)) {
    return `${ANTIGRAVITY_UA_HUB_PREFIX}${version}${trailingSuffix(userAgent, ANTIGRAVITY_UA_HUB_PREFIX)}`;
  }
  if (userAgent.startsWith(ANTIGRAVITY_UA_BARE_PREFIX)) {
    return `${ANTIGRAVITY_UA_BARE_PREFIX}${version}${trailingSuffix(userAgent, ANTIGRAVITY_UA_BARE_PREFIX)}`;
  }
  return userAgent;
}

function applyAntigravityIdeVersionOverride(bodyBuffer, headers, requestUrl) {
  const isGenerationEndpoint = requestUrl?.includes(":generateContent") ||
    requestUrl?.includes(":streamGenerateContent");
  if (!ANTIGRAVITY_IDE_VERSION_OVERRIDE_ENABLED || !isGenerationEndpoint) {
    return { bodyBuffer, headers, applied: false, version: ANTIGRAVITY_IDE_VERSION };
  }

  const nextHeaders = { ...headers };
  const nextUserAgent = rewriteAntigravityUserAgent(nextHeaders["user-agent"], ANTIGRAVITY_IDE_VERSION);
  const userAgentChanged = nextUserAgent !== nextHeaders["user-agent"];
  if (userAgentChanged) nextHeaders["user-agent"] = nextUserAgent;

  try {
    const parsed = JSON.parse(bodyBuffer.toString());
    if (!shouldRewriteMetadata(parsed?.metadata)) {
      return { bodyBuffer, headers: nextHeaders, applied: userAgentChanged, version: ANTIGRAVITY_IDE_VERSION };
    }

    parsed.metadata.ideVersion = ANTIGRAVITY_IDE_VERSION;
    const nextBodyBuffer = Buffer.from(JSON.stringify(parsed));
    return { bodyBuffer: nextBodyBuffer, headers: nextHeaders, applied: true, version: ANTIGRAVITY_IDE_VERSION };
  } catch {
    return { bodyBuffer, headers: nextHeaders, applied: userAgentChanged, version: ANTIGRAVITY_IDE_VERSION };
  }
}

module.exports = {
  ANTIGRAVITY_IDE_VERSION,
  applyAntigravityIdeVersionOverride,
  buildAntigravityUserAgent,
  resolveHubChangelist,
  rewriteAntigravityUserAgent,
};
