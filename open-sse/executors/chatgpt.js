import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { hasChatGptPlanScope } from "../config/chatgpt.js";
import { refreshProviderCredentials } from "../services/oauthCredentialManager.js";
import { errorResponse } from "../utils/error.js";
import { dbg } from "../utils/debugLog.js";

// Params the ChatGPT plan endpoint rejects. Everything else passes through.
const OMIT_FIELDS = [
  "background", "conversation", "max_output_tokens", "max_tokens", "max_completion_tokens",
  "max_tool_calls", "metadata", "moderation", "multi_agent", "prompt",
  "prompt_cache_retention", "safety_identifier", "temperature", "top_logprobs",
  "top_p", "truncation", "user", "previous_response_id",
];
// Tools executed server-side by ChatGPT; client tools move into additional_tools.
const HOSTED_TOOL_TYPES = new Set(["web_search", "web_search_preview"]);
const CLIENT_TOOL_TYPES = new Set(["function", "custom"]);

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Keep only tool types the ChatGPT plan endpoint accepts. Unsupported types
// (tool_search, image_generation, code_interpreter, ...) are dropped instead of
// failing the whole request; namespace wrappers are flattened so their client
// tools can be moved into additional_tools consistently.
function sanitizeTools(tools, depth = 0) {
  if (!Array.isArray(tools) || depth > 5) throw new Error("Invalid ChatGPT tools.");
  const result = [];
  for (const item of tools) {
    if (!isRecord(item)) throw new Error("Invalid ChatGPT tools.");
    const type = String(item.type || "");
    if (type === "namespace") {
      result.push(...sanitizeTools(item.tools, depth + 1));
      continue;
    }
    if (HOSTED_TOOL_TYPES.has(type) || CLIENT_TOOL_TYPES.has(type)) result.push(item);
  }
  return result;
}

export function prepareChatGptRequest(model, source) {
  const body = { ...(source || {}), model, store: false, stream: true };
  for (const key of Object.keys(body)) if (key.startsWith("_")) delete body[key];
  for (const key of OMIT_FIELDS) delete body[key];

  const input = typeof body.input === "string"
    ? [{ role: "user", content: body.input }]
    : Array.isArray(body.input) ? body.input : [];
  body.input = input.map((value) => {
    if (!isRecord(value)) return value;
    const item = { ...value };
    if (item.type === "additional_tools") item.tools = sanitizeTools(item.tools);
    return item.role === "system" ? { ...item, role: "developer" } : item;
  });

  if (body.tools !== undefined) {
    const supportedTools = sanitizeTools(body.tools);
    const clientTools = supportedTools.filter((tool) => CLIENT_TOOL_TYPES.has(tool.type));
    body.tools = supportedTools.filter((tool) => !CLIENT_TOOL_TYPES.has(tool.type));
    if (clientTools.length) {
      body.input.unshift({ type: "additional_tools", role: "developer", tools: clientTools });
    }
  }
  return body;
}

export class ChatGptExecutor extends BaseExecutor {
  constructor() {
    super("chatgpt", PROVIDERS.chatgpt);
  }

  buildUrl() {
    return `${PROVIDERS.chatgpt.baseUrl}`;
  }

  buildHeaders(credentials, stream = true) {
    return {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      Authorization: `Bearer ${credentials.accessToken || credentials.apiKey || ""}`,
      "User-Agent": "9Router",
    };
  }

  transformRequest(model, body) {
    return prepareChatGptRequest(model, body);
  }

  refreshCredentials(credentials, log) {
    return refreshProviderCredentials("chatgpt", credentials, log);
  }

  async execute(input) {
    const scopeOk = hasChatGptPlanScope(input.credentials?.providerSpecificData?.scopes);
    if (!scopeOk) {
      return {
        response: errorResponse(
          403,
          "ChatGPT plan usage has not been authorized. Sign in again and allow plan usage."
        ),
      };
    }
    try {
      prepareChatGptRequest(input.model, input.body);
    } catch (err) {
      dbg("CHATGPT", `prepareChatGptRequest rejected request: ${err.message}`);
      return {
        response: errorResponse(
          400,
          "This request contains unsupported ChatGPT input or tools. Check the ChatGPT preview limitations."
        ),
      };
    }
    return super.execute({ ...input, stream: true });
  }
}
