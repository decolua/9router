// Lintas AI — an Indonesian AI workspace (chat, agents, documents) behind one
// [OI]-compatible endpoint. Chat turns, tool calls and vision all arrive in the
// standard shape; the catalogue is read live from `/v1/models`, so a model added
// there appears here without a release.
//
// Connects an **account**, not an API key: the dashboard opens Lintas AI's
// consent screen, the user signs in, and the exchange returns a short-lived
// access token plus a refresh token that rotates on every use. The token lives on
// the connection row like any other OAuth provider, so nothing downstream needs
// to know this one is different.
//
// Catalog verified live 2026-12-14 via GET /v1/models on a local deployment.
// Docs: https://lintasai.id/gateway-docs
//
// Both origins come from `config/runtimeConfig.js` (env: `LINTAS_API_BASE`,
// `LINTAS_WEB_BASE`) because Lintas AI is self-hostable and a local deployment
// runs the API and the web application on different ports. Defaults point at the
// hosted service.
//
// `models[]` below is a seed for the picker's first paint only. `passthroughModels`
// is on because the live list is authoritative: nine of ten model ids a caller
// sends will not be in this file, and refusing them would make the provider look
// broken the day a model is added upstream.
import { LINTAS_API_BASE, LINTAS_WEB_BASE } from "../../config/runtimeConfig.js";

// A trailing slash in the env override would produce `//v1`, which some proxies
// route differently from `/v1`. Normalised here rather than in `envUrl`, so the
// other consumers of that helper keep the value they were given.
const API = LINTAS_API_BASE.replace(/\/+$/, "");
const WEB = LINTAS_WEB_BASE.replace(/\/+$/, "");

const lintas = {
  id: "lintas",
  priority: 120,
  alias: "lintas",
  display: {
    name: "Lintas AI",
    icon: "hub",
    color: "#0EA5E9",
    textIcon: "LA",
    website: "https://lintasai.id",
    notice: {
      text: "Connect your Lintas AI account. Requests spend that account's Rupiah allowance, and the connection can be revoked from Admin → Gateway in Lintas AI.",
      signupUrl: "https://lintasai.id",
    },
  },
  category: "oauth",
  authType: "oauth",
  authModes: ["oauth"],
  hasOAuth: true,
  serviceKinds: ["llm"],
  transport: {
    baseUrl: `${API}/v1/chat/completions`,
    validateUrl: `${API}/v1/models`,
    modelsFetcher: { url: `${API}/v1/models`, type: "openai" },
    thinkingFormat: "openai",
  },
  oauth: {
    clientId: "9router",
    // The consent screen is a page on the web application; the token endpoint is
    // an API route. Two origins because they are two different things: one is
    // rendered for a person, the other is called by this client.
    authorizeUrl: `${WEB}/gateway/authorize`,
    tokenUrl: `${API}/v1/oauth/token`,
    scope: "chat",
    codeChallengeMethod: "S256",
    // Refresh is the standard form-encoded OAuth2 exchange with no client
    // secret — this is a public client, and the refresh token is the credential.
    refresh: { encoding: "form" },
    refreshLeadMs: 300000,
  },
  models: [
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash (via Lintas AI)" },
  ],
  passthroughModels: true,
};

export default lintas;