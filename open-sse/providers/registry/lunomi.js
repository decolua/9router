// https://lunomi.io/docs — /models returns the catalog for the supplied key.
export default {
  id: "lunomi",
  alias: "lunomi",
  uiAlias: "lunomi",
  display: {
    name: "Lunomi",
    icon: "hub",
    color: "#111414",
    textIcon: "LU",
    website: "https://lunomi.io",
    notice: {
      text: "Choose a standard chat model for reasoning or a -nothink variant for direct answers. Context limits depend on your account.",
      apiKeyUrl: "https://lunomi.io/keys",
    },
  },
  category: "apikey",
  authType: "apikey",
  transport: {
    baseUrl: "https://api.lunomi.io/v1/chat/completions",
    validateUrl: "https://api.lunomi.io/v1/models",
  },
  models: [
    { id: "deepseek-v4.1-flash-uncensored", name: "DeepSeek V4.1 Flash Uncensored" },
    { id: "deepseek-v4.1-flash-uncensored-nothink", name: "DeepSeek V4.1 Flash Uncensored (No Thinking)" },
    { id: "qwen4-35b-a3b-uncensored", name: "Qwen4 35B A3B Uncensored" },
    { id: "qwen4-35b-a3b-uncensored-nothink", name: "Qwen4 35B A3B Uncensored (No Thinking)" },
  ],
  modelsFetcher: { type: "openai", url: "https://api.lunomi.io/v1/models" },
  passthroughModels: true,
};
