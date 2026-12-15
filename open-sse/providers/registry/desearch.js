const desearch = {
  id: "desearch",
  alias: "desearch",
  display: {
    name: "Desearch",
    icon: "search",
    color: "#1E4094",
    textIcon: "DS",
    website: "https://desearch.ai",
    notice: {
      apiKeyUrl: "https://console.desearch.ai/"
    }
  },
  category: "apikey",
  authType: "apikey",
  serviceKinds: ["webSearch"],
  searchConfig: {
    baseUrl: "https://api.desearch.ai/web",
    validateUrl: "https://api.desearch.ai/desearch/balance",
    method: "GET",
    authType: "apikey",
    authHeader: "authorization",
    searchTypes: ["web"],
    defaultMaxResults: 5,
    maxMaxResults: 20,
    maxRedirects: 0,
    timeoutMs: 10000
  }
};

export default desearch;
