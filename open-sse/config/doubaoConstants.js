export const DOUBAO_CHAT_URL = "https://www.doubao.com/chat/completion";
export const DOUBAO_PASSPORT_AID = 497858;
export const DOUBAO_CHAT_AID = 497858;
export const DOUBAO_WORK_MODE = { botId: "7338286299411103781", modeId: "3", localAppId: 582478 };
export const DOUBAO_BASE_QUERY = {
  aid: DOUBAO_CHAT_AID,
  real_aid: DOUBAO_CHAT_AID,
  device_platform: "web",
  doubao_device_platform: "web",
  pkg_type: "release_version",
  language: "zh",
  samantha_web: "1",
  "use-olympus-account": "1",
  version_code: "20800",
  web_platform: "browser",
};
export const DOUBAO_UPSTREAM_HEADERS = {
  Accept: "*/*",
  "agw-js-conv": "str, str",
  "last-event-id": "undefined",
  "x-flow-trace": "04-0000000000000000000000000000000-0000000000000000-01",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/2.32.6",
  Referer: "https://www.doubao.com/",
};
export const DOUBAO_DEFAULT_MODEL_PARAMS = { memoryProfile: "256k", totalWindowSize: "256000" };
const PERSON_ITEM = { itemId: 10001, defaultLevel: 5 };
export const DOUBAO_MODEL_DEFAULTS = {
  "deepseek-v4-flash": {
    name: "DeepSeek V4.1 Flash",
    upstreamModelId: "person-deepseek-v4-1-flash-261017",
    memoryProfile: "300k_230",
    totalWindowSize: "300000",
    ...PERSON_ITEM,
  },
  "deepseek-v4-pro": {
    name: "DeepSeek V4 Pro",
    upstreamModelId: "person-deepseek-v4-pro-ga-260813",
    memoryProfile: "300k_230",
    totalWindowSize: "300000",
    ...PERSON_ITEM,
  },
  "doubao-2.1-lite": {
    name: "豆包 2.1 Lite",
    upstreamModelId: "seed-lite-7b",
    memoryProfile: "256k",
    totalWindowSize: "256000",
    ...PERSON_ITEM,
  },
  "doubao-2.1-pro": {
    name: "豆包 2.1 Pro",
    upstreamModelId: "5",
    memoryProfile: "256k",
    totalWindowSize: "256000",
    itemId: 5,
    defaultLevel: 5,
  },
  "kimi-k3": {
    name: "Kimi K3",
    upstreamModelId: "person-kimi-k3-261111",
    memoryProfile: "300k_230",
    totalWindowSize: "300000",
    ...PERSON_ITEM,
  },
  "kimi-k3.1-pro": {
    name: "Kimi K3.1 Pro",
    upstreamModelId: "person-kimi-k3-1-pro-261111",
    memoryProfile: "300k_230",
    totalWindowSize: "300000",
    ...PERSON_ITEM,
  },
  "kimi-k3.1-pro-fast": {
    name: "Kimi K3.1 Pro 高速",
    upstreamModelId: "person-kimi-k3-1-pro-highspeed-261111",
    memoryProfile: "300k_230",
    totalWindowSize: "300000",
    ...PERSON_ITEM,
  },
  auto: {
    name: "自动",
    upstreamModelId: "9",
    memoryProfile: "256k",
    totalWindowSize: "256000",
    itemId: 9,
    defaultLevel: 8,
  },
};
