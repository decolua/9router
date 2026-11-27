export default {
  id: "perplexity-web",
  priority: 220,
  alias: "perplexity-web",
  aliases: [
    "pw",
  ],
  uiAlias: "pw",
  display: {
    name: "Perplexity Web (Pro/Max)",
    icon: "search",
    color: "#20808D",
    textIcon: "PW",
    website: "https://www.perplexity.ai",

    notice: {
      signupUrl: "https://www.perplexity.ai",
      apiKeyUrl: "https://www.perplexity.ai",
      text: "Perplexity web chat (Auto, Sonar, GPT-5.4, Gemini 3.1 Pro, Claude Sonnet 4.6, Claude Opus 4.6, Nemotron 3 Super). Open perplexity.ai, log in, then copy the \"__Secure-next-auth.session-token\" cookie from DevTools → Application → Cookies → perplexity.ai and paste it here. A Pro or Max account is what unlocks the copilot models.",
    },
  },
  category: "webCookie",
  authType: "cookie",
  // LLM-only provider, parked: no service kind means it stays out of every
  // dashboard list while the code and saved connections remain intact.
  serviceKinds: [],
  authHint: "Paste your __Secure-next-auth.session-token cookie value from perplexity.ai",
  transport: {
    baseUrl: "https://www.perplexity.ai/rest/sse/perplexity_ask",
    format: "perplexity-web",
    authType: "cookie",
  },
  models: [
    { id: "pplx-auto", name: "Perplexity Auto (Free)" },
    { id: "pplx-sonar", name: "Perplexity Sonar" },
    { id: "pplx-gpt", name: "GPT-5.4 (via Perplexity)" },
    { id: "pplx-gemini", name: "Gemini 3.1 Pro (via Perplexity)" },
    { id: "pplx-sonnet", name: "Claude Sonnet 4.6 (via Perplexity)" },
    { id: "pplx-opus", name: "Claude Opus 4.6 (via Perplexity)" },
    { id: "pplx-nemotron", name: "Nemotron 3 Super (via Perplexity)" },
  ],
};
