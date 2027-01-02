// Builds the providerSpecificData object for providers that declare a
// per-connection Base URL in their registry entry (selfhosted-stt,
// selfhosted-tts, selfhosted-embedding). Those providers already read
// providerSpecificData.baseUrl at request time; the dashboard simply had no
// field that wrote it.
//
// An empty input means "no override / clear the override", never "save an
// empty endpoint" - an empty string would silently fall back to localhost
// while looking configured.
//
// `clearMarker` is for the Edit form: PUT /api/providers/[id] merges the
// incoming providerSpecificData over the stored one, so omitting a key does
// not remove it. Sending `baseUrl: null` is the explicit removal signal
// (the same convention already used for AWS sessionToken), and the route
// deletes the key before persisting.
export function withConnectionBaseUrl(existing, rawUrl, { clearMarker = false } = {}) {
  const baseUrl = typeof rawUrl === "string" ? rawUrl.trim() : "";
  const next = { ...(existing || {}) };

  if (baseUrl) {
    next.baseUrl = baseUrl;
  } else if (clearMarker && "baseUrl" in next) {
    next.baseUrl = null;
  } else {
    delete next.baseUrl;
  }

  return Object.keys(next).length ? next : undefined;
}
