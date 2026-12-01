import { DOUBAO_CHAT_URL, DOUBAO_MODEL_DEFAULTS } from "../../config/doubaoConstants.js";

export default {
  id: "doubao-work",
  alias: "dbw",
  uiAlias: "dbw",
  category: "oauth",
  authType: "oauth",
  hasOAuth: true,
  authModes: ["oauth"],
  oauth: { custom: true, platform: "doubao" },
  passthroughModels: true,
  display: {
    name: "豆包工作模式",
    textIcon: "豆",
    website: "https://www.doubao.com",
    notice: "非官方协议实现；仅支持文本，账号与额度风险自负。",
  },
  transport: {
    baseUrl: DOUBAO_CHAT_URL,
    format: "openai",
    forceStream: true,
    thinkingFormat: "openai",
  },
  models: Object.entries(DOUBAO_MODEL_DEFAULTS).map(([id, model]) => ({ id, ...model })),
};
