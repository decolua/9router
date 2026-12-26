export default {
  id: "cohere",
  priority: 90,
  alias: "cohere",
  display: {
    name: "Cohere",
    icon: "hub",
    color: "#39594D",
    textIcon: "CO",
    website: "https://cohere.com",
    notice: {
      apiKeyUrl: "https://dashboard.cohere.com/api-keys",
    },
  },
  category: "apikey",
  serviceKinds: ["llm", "rerank"],
  transport: {
    baseUrl: "https://api.cohere.ai/v1/chat/completions",
    validateUrl: "https://api.cohere.ai/v1/models",
  },
  models: [
    { id: "command-r-plus-08-2024", name: "Command R+ (Aug 2024)" },
    { id: "command-r-08-2024", name: "Command R (Aug 2024)" },
    { id: "command-a-03-2025", name: "Command A (Mar 2025)" },
    { id: "rerank-v5.0-pro", name: "Rerank 5 Pro", kind: "rerank" },
    { id: "rerank-v5.0-fast", name: "Rerank 5 Fast", kind: "rerank" },
  ],
  rerankConfig: {
    baseUrl: "https://api.cohere.com/v2/rerank",
    options: ["top_n", "max_tokens_per_doc", "relevant_spans", "priority"],
    resultKey: "results",
    forwardHeaders: ["X-Client-Name"],
  },
};
