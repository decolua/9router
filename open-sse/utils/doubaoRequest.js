import { randomInt, randomUUID } from "node:crypto";
import {
  DOUBAO_BASE_QUERY,
  DOUBAO_CHAT_URL,
  DOUBAO_DEFAULT_MODEL_PARAMS,
  DOUBAO_WORK_MODE,
} from "../config/doubaoConstants.js";

const REASONING_MAP = Object.freeze({
  none: 3, minimal: 3, low: 3,
  medium: 4,
  high: 5,
  xhigh: 6, max: 7,
  auto: 8,
  "3": 3, "4": 4, "5": 5, "6": 6, "7": 7, "8": 8,
});

export function toDoubaoReasoningEffort(value, defaultLevel = 5) {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 3 && value <= 8 ? value : defaultLevel;
  }
  const key = String(value ?? "").trim().toLowerCase();
  return Object.hasOwn(REASONING_MAP, key) ? REASONING_MAP[key] : defaultLevel;
}

function invalidRequest(message) {
  const error = new Error(message);
  error.code = "DOUBAO_INVALID_REQUEST";
  return error;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireString(value, field) {
  if (typeof value !== "string" || !value.trim()) {
    throw invalidRequest(`豆包请求缺少有效的 ${field}`);
  }
}

export function extractText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && (part.type === "text" || part.type === "input_text") && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
}

function requireLastUser(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "user") continue;
    const text = extractText(message.content);
    if (text.trim()) return { index, text };
  }
  const error = new Error("豆包请求缺少非空 user 文本");
  error.code = "DOUBAO_INVALID_REQUEST";
  throw error;
}

function flattenHistory(messages, lastUserIndex, lastUserText) {
  const history = [];
  for (const message of messages.slice(0, lastUserIndex)) {
    const text = extractText(message?.content).trim();
    if (!text) continue;
    const label = message.role === "user" ? "用户" : message.role === "assistant" ? "助手" : message.role;
    history.push(`${label}：${text}`);
  }
  return history.length ? `${history.join("\n")}\n用户：${lastUserText}` : lastUserText;
}

export function buildDoubaoUrl(device, options = {}) {
  if (!isObject(device)) throw invalidRequest("豆包请求 device 必须是对象");
  requireString(device.deviceId, "deviceId");
  requireString(device.webId, "webId");
  const url = new URL(DOUBAO_CHAT_URL);
  for (const [key, value] of Object.entries(DOUBAO_BASE_QUERY)) {
    url.searchParams.set(key, String(value));
  }
  url.searchParams.set("device_id", device.deviceId);
  url.searchParams.set("tea_uuid", device.deviceId);
  url.searchParams.set("web_id", device.webId);
  url.searchParams.set("web_tab_id", options.webTabId || randomUUID());
  if (device.fp) url.searchParams.set("fp", device.fp);
  if (device.ttwid) url.searchParams.set("ttwid", device.ttwid);
  if (device.country) {
    url.searchParams.set("region", device.country);
    url.searchParams.set("sys_region", device.country);
  }
  url.searchParams.set("tz_name", options.tzName || Intl.DateTimeFormat().resolvedOptions().timeZone);
  return url.toString();
}

export function buildDoubaoBody(input, options = {}) {
  if (!isObject(input)) throw invalidRequest("豆包请求必须是对象");
  const {
    messages,
    modelItemKey,
    reasoningEffort,
    memoryProfile = DOUBAO_DEFAULT_MODEL_PARAMS.memoryProfile,
    totalWindowSize = DOUBAO_DEFAULT_MODEL_PARAMS.totalWindowSize,
    itemId = 10001,
    defaultLevel = 5,
  } = input;
  if (!Array.isArray(messages) || messages.length === 0) {
    const error = new Error("豆包请求 messages 不能为空");
    error.code = "DOUBAO_INVALID_REQUEST";
    throw error;
  }
  if (typeof modelItemKey !== "string" || !modelItemKey.trim()) {
    const error = new Error("豆包请求缺少 model_item_key");
    error.code = "DOUBAO_INVALID_REQUEST";
    throw error;
  }

  const lastUser = requireLastUser(messages);
  const text = flattenHistory(messages, lastUser.index, lastUser.text);
  const makeId = options.makeId || randomUUID;
  const now = options.now || Date.now;
  const effort = toDoubaoReasoningEffort(reasoningEffort, defaultLevel);

  return {
    client_meta: {
      local_conversation_id: `local_${makeId().replace(/-/g, "")}`,
      conversation_id: "",
      bot_id: DOUBAO_WORK_MODE.botId,
      last_section_id: "",
      last_message_index: 0,
      local_permissions: [],
    },
    messages: [{
      local_message_id: makeId(),
      content_block: [{
        block_type: 10000,
        content: {
          text_block: { text, icon_url: "", icon_url_dark: "", summary: "" },
          pc_event_block: "",
        },
        block_id: makeId(),
        parent_id: "",
        meta_info: [],
        extra_info: {},
        append_fields: [],
      }],
      message_status: 0,
    }],
    option: {
      need_create_conversation: true,
      send_message_scene: "",
      create_time_ms: now(),
      unique_key: makeId(),
      agent_mode: 1,
      need_deep_think: itemId,
      conversation_mode: 2,
      conversation_init_option: { need_ack_conversation: true },
      conversation_init_ext: {
        model_item_key: modelItemKey,
        reasoning_effort: String(effort),
        mode_id: DOUBAO_WORK_MODE.modeId,
      },
      model_config: {
        model_item_key: modelItemKey,
        model_extra_params: { memory_profile: memoryProfile, total_window_size: totalWindowSize },
        reasoning_effort: effort,
      },
      aggregate_params: {
        conversation_mode: "2",
        mode_id: DOUBAO_WORK_MODE.modeId,
        model_item_key: modelItemKey,
        agent_mode: "1",
        reasoning_effort: String(effort),
        provider_id: "",
      },
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: false,
      recovery_option: { is_recovery: false, req_create_time_sec: Math.floor(now() / 1000), append_sse_event_scene: 0 },
      message_from: 0,
      scene_type: 0,
      collect_id: "",
      is_audio: false,
      answer_with_suggest: false,
      tts_switch: false,
      click_clear_context: false,
      from_suggest: false,
      is_regen: false,
      is_replace: false,
      disable_sse_cache: false,
      select_text_action: "",
      start_seq: 0,
      regen_query_id: [],
      edit_query_id: [],
      regen_instruction: "",
      is_ai_playground: false,
      is_old_user: false,
      message_storage_type: 0,
      related_deleted_message_ids: {},
      connector_info_list: [],
      ext: {
        is_finish: "1",
        agent_mode: "1",
        use_deep_think: String(itemId),
      },
    },
    chat_ability: {},
    user_context: [],
  };
}
