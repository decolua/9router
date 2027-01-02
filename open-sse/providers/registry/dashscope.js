// Alibaba Cloud Model Studio (Bailian) — the pay-as-you-go DashScope API.
//
// DashScope keys (DASHSCOPE_API_KEY) and QwenCloud token-plan keys (sk-sp-)
// are separate credentials: plan keys are rejected outside the token-plan
// host and the audio services are billed per second/token on DashScope, so
// this provider carries the DashScope audio lanes instead of duplicating the
// QwenCloud chat catalog (see registry/qwencloud.js).
//
// qwen-audio-4-asr speaks the DashScope multimodal-generation HTTP API — a
// JSON body whose audio rides as a Base64 Data URI (or a public URL), with
// the result text at the top level. sttCore dispatches it through the
// "qwen-asr" format. The default host is the legacy global endpoint; the
// workspace-scoped regional hosts documented by Alibaba
// ({WorkspaceId}.cn-beijing.maas.aliyuncs.com, {WorkspaceId}.ap-southeast-1…)
// can be set per connection via providerSpecificData.baseUrl — sttCore
// applies the same override it already does for self-hosted STT.
export default {
  id: "dashscope",
  priority: 119,
  alias: "dashscope",
  aliases: [
    "aliyun-bailian",
    "bailian",
  ],
  uiAlias: "dashscope",
  display: {
    name: "Alibaba DashScope",
    icon: "graphic_eq",
    color: "#FF6A00",
    textIcon: "DS",
    website: "https://www.alibabacloud.com/en/product/modelstudio",
    notice: {
      apiKeyUrl: "https://bailian.console.alibabacloud.com/?apiKey=1#/api-key",
      text: "Pay-as-you-go DashScope API keys. Audio models are billed by audio duration/tokens. The default host is the global DashScope endpoint; set providerSpecificData.baseUrl to a workspace regional host if your account uses one.",
    },
  },
  category: "apikey",
  authType: "apikey",
  authModes: [
    "apikey",
  ],
  models: [
    {
      id: "qwen-audio-4-asr",
      name: "Qwen Audio 4 ASR",
      params: ["language", "prompt", "response_format"],
      kind: "stt",
      transport: "qwen-asr",
    },
  ],
  serviceKinds: ["stt"],
  sttConfig: {
    baseUrl: "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation",
    authType: "apikey",
    authHeader: "bearer",
    format: "qwen-asr",
  },
};
