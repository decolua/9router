export default {
  id: "sambanova",
  alias: "samba",
  aliases: ["sambanova-ai"],
  uiAlias: "samba",
  hidden: true,
  display: {
    name: "SambaNova",
    icon: "memory",
    color: "#F97316",
    textIcon: "SN",
    website: "https://sambanova.ai",
    notice: {
      apiKeyUrl: "https://cloud.sambanova.ai/apis",
    },
  },
  category: "apikey",
  authType: "apikey",
  authModes: ["apikey"],
  transport: {
    baseUrl: "https://api.sambanova.ai/v1/chat/completions",
    validateUrl: "https://api.sambanova.ai/v1/models",
  },
  // Messages for all language models: https://docs.sambanova.ai/docs/en/features/messages
  transports: [
    {
      format: "claude",
      baseUrl: "https://api.sambanova.ai/v1/messages",
      auth: { combined: true, header: "Authorization", scheme: "bearer", anthropicVersion: true },
      thinkingFormat: "claude-budget",
    },
  ],
  models: [
    { id: "MiniMax-M2.7", name: "MiniMax M2.7", contextLength: 196608 },
    { id: "MiniMax-M3.1-Flash", name: "MiniMax M3.1 Flash", contextLength: 1048576 },
    { id: "GLM-5.3", name: "GLM 5.3", contextLength: 1048576 },
  ],
};
