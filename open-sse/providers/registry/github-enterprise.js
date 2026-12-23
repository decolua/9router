import github from "./github.js";

export default {
  id: "github-enterprise",
  priority: github.priority,
  alias: "ghe",
  uiAlias: "ghe",
  display: {
    ...github.display,
    name: "GitHub Copilot Enterprise",
  },
  category: "oauth",
  transport: {
    baseUrl: "",
    headers: github.transport.headers,
    copilot: github.transport.copilot,
    usage: { path: "/copilot_internal/user" },
  },
  models: [],
  features: { usage: true },
  oauth: { clientId: github.oauth.clientId, scopes: github.oauth.scopes },
};
