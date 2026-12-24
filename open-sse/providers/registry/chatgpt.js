import {
  CHATGPT_AUTHORIZE_URL,
  CHATGPT_CLIENT_ID,
  CHATGPT_FIXED_PORT,
  CHATGPT_RESOURCE,
  CHATGPT_RESPONSES_URL,
  CHATGPT_SCOPES,
  CHATGPT_TOKEN_URL,
} from "../../config/chatgpt.js";

const chatgpt = {
  id: "chatgpt",
  priority: 35,
  alias: "cgt",
  aliases: ["chatgpt-plan", "siwc"],
  uiAlias: "cgt",
  display: {
    name: "ChatGPT (plan)",
    icon: "chat",
    color: "#10A37F",
    textIcon: "GPT",
    website: "https://chatgpt.com",
    notice: {
      text: "Sign in with your ChatGPT account to use the plan's included usage through the official Responses API. Preview limits apply; this is separate from Codex and ChatGPT Web.",
      signupUrl: "https://chatgpt.com",
    },
  },
  category: "oauth",
  authType: "oauth",
  hasOAuth: true,
  transport: {
    baseUrl: CHATGPT_RESPONSES_URL,
    format: "openai-responses",
    thinkingFormat: "openai-responses",
    forceStream: true,
    headers: {
      "User-Agent": "9Router",
    },
  },
  oauth: {
    clientId: CHATGPT_CLIENT_ID,
    authorizeUrl: CHATGPT_AUTHORIZE_URL,
    tokenUrl: CHATGPT_TOKEN_URL,
    scope: CHATGPT_SCOPES,
    resource: CHATGPT_RESOURCE,
    codeChallengeMethod: "S256",
    fixedPort: CHATGPT_FIXED_PORT,
    callbackPath: "/auth/callback",
  },
  models: [
    { id: "gpt-6.3-astra", name: "GPT 6.3 Astra" },
    { id: "gpt-6.2-sol", name: "GPT 6.2 Sol" },
    { id: "gpt-6.2-astra", name: "GPT 6.2 Astra" },
    { id: "gpt-6.1-sol", name: "GPT 6.1 Sol" },
    { id: "gpt-6.1-terra", name: "GPT 6.1 Terra" },
    { id: "gpt-6-sol", name: "GPT 6.0 Sol" },
    { id: "gpt-6-astra", name: "GPT 6.0 Astra" },
    { id: "gpt-6-luna", name: "GPT 6.0 Luna" },
    { id: "gpt-5.6-sol", name: "GPT 5.6 Sol" },
    { id: "gpt-5.6-terra", name: "GPT 5.6 Terra" },
    { id: "gpt-5.6-luna", name: "GPT 5.6 Luna" },
  ],
  passthroughModels: true,
};

export default chatgpt;
