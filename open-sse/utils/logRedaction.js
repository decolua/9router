const SENSITIVE_QUERY_PARAMETERS = new Set(["device_id", "tea_uuid", "fp", "web_id"]);
const SENSITIVE_HEADERS = new Set(["cookie", "set-cookie"]);
const REDACTED = "[REDACTED]";

/** Return a logging-only URL; never pass this back to an upstream fetch. */
export function redactUrlForLog(url) {
  if (url == null || url === "") return url;
  try {
    const parsed = new URL(String(url));
    for (const name of SENSITIVE_QUERY_PARAMETERS) {
      if (parsed.searchParams.has(name)) parsed.searchParams.set(name, REDACTED);
    }
    return parsed.toString();
  } catch {
    return "[unparseable-url]";
  }
}

/** Copy headers for logging/persistence without exposing session cookies. */
export function redactHeadersForLog(headers) {
  if (!headers) return {};
  const entries = headers instanceof Headers
    ? [...headers.entries()]
    : Array.isArray(headers) ? headers : Object.entries(headers);
  return Object.fromEntries(entries.map(([name, value]) => [
    name,
    SENSITIVE_HEADERS.has(String(name).toLowerCase()) ? REDACTED : value,
  ]));
}
