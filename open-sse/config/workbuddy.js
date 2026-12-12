// WorkBuddy (Tencent) gateway endpoints and channel-attribution headers.

export const WORKBUDDY_BASE = "https://www.workbuddy.ai";
export const WORKBUDDY_STATE_URL = `${WORKBUDDY_BASE}/v2/plugin/auth/state`;
export const WORKBUDDY_TOKEN_URL = `${WORKBUDDY_BASE}/v2/plugin/auth/token`;
export const WORKBUDDY_REFRESH_URL = `${WORKBUDDY_BASE}/v2/plugin/auth/token/refresh`;
export const WORKBUDDY_CHAT_URL = `${WORKBUDDY_BASE}/v2/chat/completions`;
export const WORKBUDDY_POLL_INTERVAL_MS = 5000;
export const WORKBUDDY_PLATFORM = "CLI";
export const WORKBUDDY_UA_VERSION = "5.5.6";
export const WORKBUDDY_USER_AGENT = `WorkBuddy/${WORKBUDDY_UA_VERSION}`;

// Required on every gateway route, including the device-flow endpoints.
export const WORKBUDDY_CLIENT_HEADERS = {
  "User-Agent": WORKBUDDY_USER_AGENT,
  "X-Product": "SaaS",
  "X-IDE-Type": "WorkBuddy",
  "X-IDE-Name": "WorkBuddy",
  "X-IDE-Version": WORKBUDDY_UA_VERSION,
  "X-Requested-With": "XMLHttpRequest",
  "X-Domain": "www.workbuddy.ai",
};

// Chat requests additionally carry the agent-intent headers.
export const WORKBUDDY_HEADERS = {
  ...WORKBUDDY_CLIENT_HEADERS,
  "X-Agent-Intent": "craft",
  "X-Agent-Purpose": "conversation",
  "X-Agent-Type": "main",
};
