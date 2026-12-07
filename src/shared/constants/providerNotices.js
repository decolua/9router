// One explanation banner for every provider page.
//
// A provider may ship its own notice text; when it does not, this composes a
// short, accurate line from its model list, website and auth type so no page is
// left without instructions and no API-key provider is described as a cookie.
import { getCookieGuide } from "./cookieGuide.js";

function host(website) {
  if (!website) return "";
  try {
    return new URL(website).host.replace(/^www\./, "");
  } catch {
    return String(website).replace(/^https?:\/\//, "").split("/")[0];
  }
}

function modelsPart(provider) {
  const names = (provider?.modelNames || []).filter(Boolean);
  if (!names.length) return "";
  const shown = names.slice(0, 6).join(", ");
  return ` (${shown}${names.length > 6 ? ", and more" : ""})`;
}

function kindLabel(kind) {
  if (!kind) return "";
  const labels = {
    image: "image", imageToText: "vision", tts: "speech", stt: "transcription",
    embedding: "embedding", video: "video", music: "music",
    webSearch: "web search", webFetch: "web fetch",
  };
  return ` ${labels[kind] || kind}`;
}

export function buildProviderNotice(providerId, provider, kind) {
  const own = provider?.notice?.text;
  if (own) return own;

  const name = provider?.name || providerId || "This provider";
  const site = host(provider?.website || provider?.notice?.apiKeyUrl);
  const label = `${name}${kindLabel(kind)}${modelsPart(provider)}`;
  const guide = getCookieGuide(providerId);

  if (guide) {
    const names = (guide.names || []).join(", ");
    const target = guide.site || site || "the provider site";
    if (guide.steps?.length) return `${label}. ${guide.steps.join(" ")}`;
    const where = guide.kind === "storage"
      ? "DevTools → Application → Local Storage"
      : "DevTools → Application → Cookies";
    return `${label}. Open ${target}, log in, then copy the “${names}” value from ${where} → ${target} and paste it here.`;
  }

  if (provider?.authType === "cookie" || provider?.category === "webCookie") {
    return `${label}. Open ${site || "the provider site"}, log in, then copy the session cookie from DevTools → Application → Cookies → ${site || "the site"} and paste it here. 9router keeps the session and routes requests through your own account.`;
  }

  if (provider?.noAuth) {
    return `${label}. No credential needed, just connect it and point a client at your 9router endpoint.`;
  }

  if (provider?.hasOAuth || (provider?.authModes || []).includes("oauth")) {
    return `${label}. Sign in with your ${name} account when the browser flow opens. 9router stores the session and bills requests to that account.`;
  }

  if (site) {
    return `${label}. Create an API key on ${site}, open its account or API settings, then paste the key here. Traffic routed through 9router is billed to that account.`;
  }

  return `${label}. Add a credential here to route its models through 9router.`;
}
