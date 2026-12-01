// Origin that client snippets should advertise for THIS 9router instance.
//
// Order matters:
//   1. NEXT_PUBLIC_BASE_URL / NEXT_PUBLIC_APP_URL - set this when the router is
//      published behind a domain the browser does not see (reverse proxy, CDN).
//   2. window.location.origin - the host the operator is actually using, which is
//      already the public tunnel host when the dashboard is opened remotely.
//   3. The caller's fallback (localhost dev default).
//
// Never use an upstream provider URL here: a snippet copied into a customer's
// code must hit 9router, never opencode.ai / openai.com / etc.
const ENV_ORIGIN = (
  process.env.NEXT_PUBLIC_BASE_URL ||
  process.env.NEXT_PUBLIC_APP_URL ||
  ""
)
  .trim()
  .replace(/\/+$/, "");

export function envOrigin() {
  return ENV_ORIGIN;
}

export function browserOrigin() {
  if (typeof window === "undefined") return "";
  return window.location.origin;
}

export function resolveRouterOrigin(fallback = "http://localhost:20128") {
  return ENV_ORIGIN || browserOrigin() || fallback;
}
