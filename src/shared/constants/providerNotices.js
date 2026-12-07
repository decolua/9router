// One-line explanation banner for every provider page.
//
// A provider may ship its own notice text; when it does not, this composes a
// short, actionable line from its auth hint or cookie guide so no provider page
// is left without an explanation of what the input expects.
import { getCookieGuide } from "./cookieGuide.js";

const TOOL_PATH = {
  storage: "DevTools → Application → Local Storage",
  cookie: "DevTools → Application → Cookies",
  header: "DevTools → Application → Cookies",
};

export function buildProviderNotice(providerId, provider, kind) {
  const own = provider?.notice?.text;
  if (own) return own;

  const name = provider?.name || providerId || "This provider";
  const guide = getCookieGuide(providerId);

  if (guide) {
    const names = (guide.names || []).join(", ");
    const site = guide.site || "the provider site";
    const where = TOOL_PATH[guide.kind] || TOOL_PATH.cookie;
    if (guide.steps?.length) {
      return `${name}${kind ? ` ${kind}` : ""}. ${guide.steps.join(" ")}`;
    }
    return `${name}${kind ? ` ${kind}` : ""}. Open ${site}, log in, then copy the “${names}” value from ${where} → ${site} and paste it here.`;
  }

  if (provider?.authHint) {
    return `${name}. ${provider.authHint}`;
  }

  if (provider?.noAuth) {
    return `${name} works without a credential, add it, then point a client at your 9router endpoint.`;
  }

  if (provider?.hasOAuth) {
    return `${name} connects with a browser sign-in. Hit Connect and follow the account flow.`;
  }

  return `${name}. Add a credential here to route its models through 9router.`;
}
