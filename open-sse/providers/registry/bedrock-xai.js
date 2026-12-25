export default {
  id: "brx",
  alias: "brx",
  aliases: ["brx", "bedrock-grok", "bedrock-xai"],
  uiAlias: "brx",
  category: "apikey",
  authType: "apikey",
  // Same credential story as `bedrock`: in profile/SSO mode there is no API key to paste.
  apiKeyOptionalWith: "profile",
  // Which credential form the dashboard should render. Declared rather than keyed off the
  // provider id, because gating the form on `provider === "bedrock"` silently left every later
  // AWS entry with no way to enter a profile at all.
  credentialForm: "aws",
  display: {
    name: "AWS Bedrock (xAI)",
    icon: "cloud",
    // AWS orange, so the card still reads as Bedrock; the xAI mark distinguishes it from the
    // Anthropic-model entry.
    color: "#FF9900",
    textIcon: "BX",
    website: "https://aws.amazon.com/bedrock/",
    notice: {
      apiKeyUrl:
        "https://console.aws.amazon.com/iam/home#/security_credentials",
    },
  },
  transport: {
    // Region is substituted per request in executors/bedrock.js; this documents the shape.
    baseUrl: "https://bedrock-runtime.{region}.amazonaws.com",
    // No `format` on purpose: it defaults to "openai" (providers/schema.js), which is what Grok
    // on Bedrock actually speaks. Verified live — /invoke ignores `anthropic_version` and returns
    // a Chat Completions body, and the streaming frames carry chat.completion.chunk payloads.
    // So the existing OpenAI translators apply and the response needs no translation at all.
    auth: { header: "aws-sigv4", scheme: "raw" },
  },
  // Like `bedrock`: which ids an account can call varies by region and enabled inference
  // profiles, so anything is allowed through and only the known-live ones are listed.
  passthroughModels: true,
  models: [
    { id: "us.xai.grok-4.6", name: "Grok 4.6" },
    { id: "global.xai.grok-4.6", name: "Grok 4.6 (global)" },
    { id: "us.xai.grok-4.7", name: "Grok 4.7" },
    { id: "global.xai.grok-4.7", name: "Grok 4.7 (global)" },
  ],
  hasProviderSpecificData: true,
};
