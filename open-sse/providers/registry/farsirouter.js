export default {
  id: "farsirouter",
  priority: 120,
  alias: "farsirouter",
  aliases: [
    "farsi-router",
  ],
  uiAlias: "farsirouter",
  display: {
    name: "FarsiRouter",
    icon: "alt_route",
    color: "#2563EB",
    textIcon: "FR",
    website: "https://farsirouter.ir",
    notice: {
      text: "OpenAI-compatible gateway for Persian-speaking users, paid in Toman from a prepaid wallet. Model ids are bare (e.g. deepseek-v4-flash, claude-opus-5.5, gpt-6-astra) and are fetched live from the provider.",
      apiKeyUrl: "https://farsirouter.ir/keys",
    },
  },
  category: "apikey",
  authType: "apikey",
  transport: {
    baseUrl: "https://farsirouter.ir/v1/chat/completions",
    // FarsiRouter reads the reasoning level from `reasoning_effort` on every
    // model, Claude and Gemini included, and maps it to the upstream's own
    // format. Body fields such as `thinking` or `output_config` are ignored on
    // /v1/chat/completions, so one provider-wide format is the right one here.
    thinkingFormat: "openai",
    // No validateUrl: GET /v1/models is public and answers 200 for any key, so
    // it cannot tell a bad key from a good one. Key checks POST an empty body to
    // /v1/chat/completions instead (401 for a bad key, 400 for a good one, no
    // model is called).
  },
  // No ids hardcoded: the catalogue changes often, so the live endpoint is the
  // source of truth and any id is accepted via passthroughModels.
  modelsFetcher: { url: "https://farsirouter.ir/v1/models", type: "openai" },
  passthroughModels: true,
};
