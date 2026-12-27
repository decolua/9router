const longcat = {
  id: "longcat",
  priority: 120,
  alias: "longcat",
  aliases: [
    "lc",
    "meituan-longcat",
  ],
  uiAlias: "longcat",
  display: {
    name: "LongCat",
    icon: "cat",
    color: "#F59E0B",
    textIcon: "LC",
    website: "https://longcat.ai",
    notice: {
      text: "Direct LongCat API Platform access (LongCat-2.5, LongCat-2.6-Flash-Preview). Create an API key in the LongCat console.",
      apiKeyUrl: "https://longcat.chat/platform/api_keys",
      signupUrl: "https://longcat.chat/platform",
    },
  },
  category: "apikey",
  authType: "apikey",
  transport: {
    baseUrl: "https://api.longcat.chat/openai/v1/chat/completions",
    validateUrl: "https://api.longcat.chat/openai/v1/models",
    auth: { combined: true, header: "Authorization", scheme: "bearer" },
  },
  // Multi-endpoint: LongCat serves both OpenAI Chat Completions and Anthropic
  // Messages with the same Bearer key (https://longcat.ai/platform/docs/).
  transports: [
    {
      format: "openai",
      baseUrl: "https://api.longcat.chat/openai/v1/chat/completions",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    },
    {
      format: "claude",
      baseUrl: "https://api.longcat.chat/anthropic/v1/messages",
      auth: { combined: true, header: "Authorization", scheme: "bearer", anthropicVersion: true },
      thinkingFormat: "claude-adaptive",
    },
  ],
  // Current docs list LongCat-2.5 and LongCat-2.6-Flash-Preview only;
  // passthroughModels keeps legacy (e.g. LongCat-2.0) and newer live ids usable.
  models: [
    { id: "LongCat-2.5", name: "LongCat 2.5", supportedFormats: ["openai", "claude"] },
    { id: "LongCat-2.6-Flash-Preview", name: "LongCat 2.6 Flash Preview", supportedFormats: ["openai", "claude"] },
  ],
  passthroughModels: true,
};

export default longcat;
