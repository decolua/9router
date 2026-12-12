import {
  WORKBUDDY_CHAT_URL,
  WORKBUDDY_HEADERS,
  WORKBUDDY_PLATFORM,
  WORKBUDDY_POLL_INTERVAL_MS,
  WORKBUDDY_REFRESH_URL,
  WORKBUDDY_STATE_URL,
  WORKBUDDY_TOKEN_URL,
} from "../../config/workbuddy.js";

const workbuddy = {
  id: "workbuddy",
  priority: 215,
  alias: "wb",
  aliases: ["work-buddy", "tencent-workbuddy"],
  uiAlias: "wb",
  display: {
    name: "WorkBuddy",
    icon: "smart_toy",
    color: "#1A73E8",
    textIcon: "WB",
    website: "https://www.workbuddy.ai",
    notice: {
      text: "Tencent WorkBuddy account sign-in (device flow). Streaming-only gateway; the model catalog is discovered from the account.",
      signupUrl: "https://www.workbuddy.ai",
    },
  },
  category: "oauth",
  authType: "oauth",
  hasOAuth: true,
  transport: {
    baseUrl: WORKBUDDY_CHAT_URL,
    format: "openai",
    forceStream: true,
    headers: WORKBUDDY_HEADERS,
  },
  oauth: {
    stateUrl: WORKBUDDY_STATE_URL,
    tokenUrl: WORKBUDDY_TOKEN_URL,
    refreshUrl: WORKBUDDY_REFRESH_URL,
    platform: WORKBUDDY_PLATFORM,
    pollIntervalMs: WORKBUDDY_POLL_INTERVAL_MS,
  },
  models: [],
  passthroughModels: true,
};

export default workbuddy;
