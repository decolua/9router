/**
 * Translator: OpenAI Responses API → OpenAI Chat Completions
 * 
 * Responses API uses: { input: [...], instructions: "..." }
 * Chat API uses: { messages: [...] }
 */
import { createHash } from "node:crypto";
import { register } from "../index.js";
import { FORMATS } from "../formats.js";
import {
  normalizeResponsesInput,
  clampResponsesCallId,
  coerceResponsesArguments,
  coerceResponsesOutput,
} from "../formats/responsesApi.js";
import { ROLE, OPENAI_BLOCK, RESPONSES_ITEM } from "../schema/index.js";
import { RESPONSES_NAMESPACES, RESPONSES_TOOL } from "../schema/blocks.js";

const MAX_TOOL_NAME_LEN = 128;
const DEFAULT_NAMESPACE = "functions";
const READABLE_NAME_LENGTH = 28;
const DIGEST_LENGTH = 24;
const validName = name => typeof name === "string" && name.trim().length > 0;

function prepareTools(tools, choice) {
  const namespaces = new Map();
  const names = new Map();
  const aliases = new Map();
  const reserved = new Set(tools.filter(t => t?.type !== RESPONSES_TOOL.NAMESPACE)
    .map(t => t?.function?.name || t?.name).filter(validName));

  // History can reuse a stable alias without declaring the old tool on the current turn.
  function flattenName(namespace, name) {
    if (!validName(namespace)) return aliases.get(name) || name;
    const key = JSON.stringify([namespace, name]);
    if (names.has(key)) return names.get(key);
    const label = name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, READABLE_NAME_LENGTH);
    let attempt = 0;
    let alias;
    do {
      const hash = createHash("sha256").update(`${key}:${attempt++}`).digest("hex").slice(0, DIGEST_LENGTH);
      alias = `ns_${label}_${hash}`;
    } while (reserved.has(alias));
    reserved.add(alias);
    names.set(key, alias);
    return alias;
  }

  function remember(spelling, alias) {
    aliases.set(spelling, aliases.has(spelling) ? null : alias);
  }

  const flattenedTools = [];
  for (const group of tools) {
    if (group?.type !== RESPONSES_TOOL.NAMESPACE) {
      flattenedTools.push(group);
      continue;
    }
    if (!validName(group.name) || !Array.isArray(group.tools)) continue;
    for (const tool of group.tools) {
      if (![RESPONSES_TOOL.FUNCTION, RESPONSES_TOOL.CUSTOM].includes(tool?.type) || !validName(tool.name)) continue;
      const name = flattenName(group.name, tool.name);
      const previous = namespaces.get(name);
      if (previous && previous.type !== tool.type) return null;
      if (previous) continue;
      namespaces.set(name, { namespace: group.name, name: tool.name, type: tool.type });
      remember(`${group.name}.${tool.name}`, name);
      remember(tool.name, group.name === DEFAULT_NAMESPACE ? name : null);
      flattenedTools.push({
        type: tool.type, name, parameters: tool.parameters, strict: tool.strict, format: tool.format,
        description: [`Namespace: ${group.name}.`, group.description, tool.description].filter(Boolean).join("\n\n"),
      });
    }
  }
  // Only accept unambiguous spellings echoed by the provider.
  for (const [spelling, alias] of aliases) {
    if (!alias || reserved.has(spelling)) aliases.delete(spelling);
    else namespaces.set(spelling, namespaces.get(alias));
  }

  let toolChoice;
  if ([RESPONSES_TOOL.FUNCTION, RESPONSES_TOOL.CUSTOM].includes(choice?.type)) {
    const requested = choice.name || choice.function?.name;
    if (!validName(requested)) return null;
    const name = flattenName(choice.namespace, requested);
    if ((choice.namespace || namespaces.has(name)) && namespaces.get(name)?.type !== choice.type) return null;
    toolChoice = { type: OPENAI_BLOCK.FUNCTION, function: { name } };
  }
  return { flattenedTools, namespaces, flattenName, toolChoice };
}

// function_call_output.output may be a content array (input_text / input_image).
// The Chat Completions tool role is text-only, and JSON-stringifying the array
// would send image base64 to the model as text tokens (a single screenshot can
// exceed a 1M-token context). Split text from images so images can be re-sent
// as real image parts.
function splitToolOutput(output) {
  if (typeof output === "string") return { text: output, images: [] };
  if (!Array.isArray(output)) return { text: JSON.stringify(output), images: [] };

  const texts = [];
  const images = [];
  for (const part of output) {
    if (part?.type === RESPONSES_ITEM.INPUT_TEXT || part?.type === RESPONSES_ITEM.OUTPUT_TEXT) {
      if (typeof part.text === "string") texts.push(part.text);
    } else if (part?.type === RESPONSES_ITEM.INPUT_IMAGE && (part.image_url || part.file_id)) {
      images.push({
        type: OPENAI_BLOCK.IMAGE_URL,
        image_url: { url: part.image_url || part.file_id, detail: part.detail || "auto" }
      });
    } else if (part != null) {
      texts.push(typeof part === "string" ? part : JSON.stringify(part));
    }
  }
  return { text: texts.join("\n"), images };
}

/**
 * Convert OpenAI Responses API request to OpenAI Chat Completions format
 */
export function openaiResponsesToOpenAIRequest(model, body, stream, credentials) {
  const result = { ...body };
  // Only the translator may populate these request-local lookups.
  delete result._toolNameMap;
  delete result._customToolNames;
  delete result._namespaceToolMap;
  if (body.input == null) return result;
  const inputItems = normalizeResponsesInput(body.input);
  if (!inputItems) return result;
  result.messages = [];

  // Convert instructions to system message
  if (body.instructions) {
    result.messages.push({ role: ROLE.SYSTEM, content: body.instructions });
  }

  // Group items by conversation turn
  let currentAssistantMsg = null;
  let pendingToolResults = [];
  let pendingReasoning = "";
  let pendingReasoningEncrypted = "";
  const customToolNames = new Set();

  const responseTools = [
    ...(Array.isArray(body.tools) ? body.tools : []),
    ...inputItems
      .filter(item => item?.type === RESPONSES_ITEM.ADDITIONAL_TOOLS)
      .flatMap(item => Array.isArray(item.tools) ? item.tools : []),
  ];
  const prepared = prepareTools(responseTools, body.tool_choice);
  if (!prepared) return null;
  const { flattenedTools, namespaces, flattenName, toolChoice } = prepared;

  // Extract reasoning text from summary[].text (encrypted_content is continuity-only)
  const extractReasoningText = (item) => {
    if (Array.isArray(item.summary)) {
      const txt = item.summary.map(s => s?.text || "").filter(Boolean).join("\n");
      if (txt) return txt;
    }
    if (Array.isArray(item.content)) {
      const txt = item.content.map(c => c?.text || "").filter(Boolean).join("\n");
      if (txt) return txt;
    }
    return "";
  };

  // Images a tool returned wait here until the run of tool messages ends:
  // Chat Completions requires every tool message to directly follow its
  // assistant tool_calls, so a user turn cannot sit between them.
  let pendingToolImages = [];
  const flushToolImages = () => {
    if (pendingToolImages.length === 0) return;
    result.messages.push({ role: ROLE.USER, content: pendingToolImages });
    pendingToolImages = [];
  };

  const attachPendingReasoning = (msg) => {
    if (pendingReasoning) msg.reasoning_content = pendingReasoning;
    if (pendingReasoningEncrypted) msg.encrypted_content = pendingReasoningEncrypted;
    pendingReasoning = "";
    pendingReasoningEncrypted = "";
  };

  for (const item of inputItems) {
    if (!item || typeof item !== "object") continue;
    // Determine item type - Droid CLI sends role-based items without 'type' field
    // Fallback: if no type but has role property, treat as message
    const itemType = item.type || (item.role ? RESPONSES_ITEM.MESSAGE : null);

    if (itemType === RESPONSES_ITEM.MESSAGE) {
      // Flush any pending assistant message with tool calls
      if (currentAssistantMsg) {
        result.messages.push(currentAssistantMsg);
        currentAssistantMsg = null;
      }
      // Flush pending tool results
      if (pendingToolResults.length > 0) {
        for (const tr of pendingToolResults) {
          result.messages.push(tr);
        }
        pendingToolResults = [];
      }
      flushToolImages();

      // Convert content: input_text → text, output_text → text, input_image → image_url
      const content = Array.isArray(item.content)
        ? item.content.map(c => {
          if (c.type === RESPONSES_ITEM.INPUT_TEXT) return { type: OPENAI_BLOCK.TEXT, text: c.text };
          if (c.type === RESPONSES_ITEM.OUTPUT_TEXT) return { type: OPENAI_BLOCK.TEXT, text: c.text };
          if (c.type === RESPONSES_ITEM.INPUT_IMAGE) {
            const url = c.image_url || c.file_id || "";
            return { type: OPENAI_BLOCK.IMAGE_URL, image_url: { url, detail: c.detail || "auto" } };
          }
          return c;
        })
        : item.content;
      const msg = { role: item.role, content };
      // Attach buffered reasoning to assistant turn (required by xiaomi-mimo + store=false continuity)
      if (item.role === ROLE.ASSISTANT) attachPendingReasoning(msg);
      else {
        pendingReasoning = "";
        pendingReasoningEncrypted = "";
      }
      result.messages.push(msg);
    }
    else if (itemType === RESPONSES_ITEM.FUNCTION_CALL || itemType === RESPONSES_ITEM.CUSTOM_TOOL_CALL) {
      // Start or append to assistant message with tool_calls
      if (!currentAssistantMsg) {
        flushToolImages();
        currentAssistantMsg = {
          role: ROLE.ASSISTANT,
          content: null,
          tool_calls: []
        };
        attachPendingReasoning(currentAssistantMsg);
      }
      // Skip items with empty/missing name — Codex/OpenAI reject nameless tool calls (#444)
      if (!item.name || typeof item.name !== "string" || item.name.trim() === "") continue;
      const name = flattenName(item.namespace, item.name);
      const toolInput = itemType === RESPONSES_ITEM.CUSTOM_TOOL_CALL
        ? { input: typeof item.input === "string" ? item.input : JSON.stringify(item.input ?? "") }
        : item.arguments;
      currentAssistantMsg.tool_calls.push({
        id: item.call_id,
        type: OPENAI_BLOCK.FUNCTION,
        function: {
          name,
          arguments: typeof toolInput === "string" ? toolInput : JSON.stringify(toolInput ?? {})
        }
      });
    }
    else if (itemType === RESPONSES_ITEM.FUNCTION_CALL_OUTPUT || itemType === RESPONSES_ITEM.CUSTOM_TOOL_CALL_OUTPUT) {
      // Flush assistant message first if exists
      if (currentAssistantMsg) {
        result.messages.push(currentAssistantMsg);
        currentAssistantMsg = null;
      }
      // Flush any pending tool results first
      if (pendingToolResults.length > 0) {
        for (const tr of pendingToolResults) {
          result.messages.push(tr);
        }
        pendingToolResults = [];
      }
      // Add tool result immediately
      const { text, images } = splitToolOutput(item.output);
      result.messages.push({
        role: ROLE.TOOL,
        tool_call_id: item.call_id,
        content: text || (images.length > 0 ? "[image attached in next message]" : "")
      });
      if (images.length > 0) {
        pendingToolImages.push({ type: OPENAI_BLOCK.TEXT, text: `[Image from tool result ${item.call_id}]` }, ...images);
      }
    }
    else if (itemType === RESPONSES_ITEM.ADDITIONAL_TOOLS) continue;
    else if (itemType === RESPONSES_ITEM.REASONING) {
      // Buffer reasoning text; attached to next assistant message/function_call.
      // Also stash encrypted_content so a later openai→responses hop can restore
      // the store=false continuity blob (Grok CLI / Codex multi-turn).
      const txt = extractReasoningText(item);
      if (txt) pendingReasoning = pendingReasoning ? `${pendingReasoning}\n${txt}` : txt;
      if (typeof item.encrypted_content === "string" && item.encrypted_content) {
        // Prefer attaching to the next assistant message we create
        pendingReasoningEncrypted = item.encrypted_content;
      }
      continue;
    }
  }

  // Flush remaining
  if (currentAssistantMsg) {
    result.messages.push(currentAssistantMsg);
  }
  if (pendingToolResults.length > 0) {
    for (const tr of pendingToolResults) {
      result.messages.push(tr);
    }
  }
  flushToolImages();

  // Convert tools format.
  // Responses API supports "hosted" tools (e.g. { type: "request_user_input" }) that carry no
  // explicit `name` field and cannot be represented as Chat Completions function declarations.
  // Filter them out to avoid sending nameless functionDeclarations to downstream providers
  // such as Gemini, which strictly validates function names.
  if (responseTools.length > 0) {
    result.tools = flattenedTools
      .map(tool => {
        if (!tool || (tool.type && ![RESPONSES_TOOL.FUNCTION, RESPONSES_TOOL.CUSTOM].includes(tool.type))) return null;
        // Already in Chat Completions format: { type: "function", function: { name, ... } }
        if (tool.function) return tool;
        // Responses API function/custom tool: { type, name, description, parameters|format }.
        // Chat Completions has no freeform custom-tool declaration, so expose custom
        // tools as functions with one raw `input` string while retaining their names
        // in translator-only metadata for the response conversion.
        const name = tool.name;
        if (!name || typeof name !== "string" || name.trim() === "") return null;
        if (tool.type === RESPONSES_TOOL.CUSTOM) {
          customToolNames.add(name);
          const formatHint = [tool.format?.syntax, tool.format?.definition].filter(Boolean).join("\n");
          return {
            type: OPENAI_BLOCK.FUNCTION,
            function: {
              name,
              description: [String(tool.description || ""), formatHint].filter(Boolean).join("\n\n"),
              parameters: {
                type: "object",
                properties: {
                  input: {
                    type: "string",
                    description: "Raw freeform input for this custom tool"
                  }
                },
                required: ["input"],
                additionalProperties: false
              }
            }
          };
        }
        // Responses API function tool: { type: "function", name, description, parameters }
        // Only convert when a non-empty name is present; skip hosted tools without one.
        return {
          type: OPENAI_BLOCK.FUNCTION,
          function: {
            name,
            description: String(tool.description || ""),
            parameters: normalizeToolParameters(tool.parameters),
            strict: tool.strict
          }
        };
      })
      .filter(Boolean);
  }
  if (customToolNames.size > 0) result._customToolNames = [...customToolNames];
  if (namespaces.size) result._toolNameMap = new Map([[RESPONSES_NAMESPACES, namespaces]]);
  if (toolChoice) result.tool_choice = toolChoice;

  // Cleanup Responses API specific fields
  // Map Responses-only max_output_tokens to Chat max_tokens (avoid leaking unknown field upstream)
  if (result.max_output_tokens !== undefined) {
    if (result.max_tokens === undefined) result.max_tokens = result.max_output_tokens;
    delete result.max_output_tokens;
  }

  delete result.input;
  delete result.instructions;
  delete result.include;
  delete result.prompt_cache_key;
  delete result.store;
  if (typeof result.reasoning?.effort === "string") {
    result.reasoning_effort = result.reasoning.effort;
  }
  delete result.reasoning;
  delete result.client_metadata;

  return result;
}

/**
 * Extract plain text from a system/developer message for Responses instructions.
 * Array content (text parts) is joined; anything else falls back to "" rather
 * than leaking "[object Object]" upstream.
 */
function extractInstructionsText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((c) => {
      if (typeof c?.text === "string") return c.text;
      if (typeof c?.content === "string") return c.content;
      return "";
    }).filter(Boolean).join("\n");
  }
  return "";
}

/**
 * Ensure object schema always has properties field (required by Codex Responses API)
 */
function normalizeToolParameters(params) {
  if (!params) return { type: "object", properties: {} };
  if (params.type === "object" && !params.properties) return { ...params, properties: {} };
  return params;
}

/**
 * Build a Responses `reasoning` input item from Chat Completions assistant fields.
 * Preserves encrypted blobs needed by store=false multi-turn (Grok CLI / Codex).
 * Returns null when the message has nothing useful to re-send.
 */
function buildReasoningInputItem(msg) {
  if (!msg || typeof msg !== "object") return null;

  const encrypted =
    (typeof msg.encrypted_content === "string" && msg.encrypted_content) ||
    (typeof msg.reasoning_encrypted_content === "string" && msg.reasoning_encrypted_content) ||
    (typeof msg.reasoning?.encrypted_content === "string" && msg.reasoning.encrypted_content) ||
    "";

  let summaryText = "";
  if (typeof msg.reasoning_content === "string" && msg.reasoning_content.trim()) {
    summaryText = msg.reasoning_content;
  } else if (typeof msg.reasoning === "string" && msg.reasoning.trim()) {
    summaryText = msg.reasoning;
  } else if (Array.isArray(msg.reasoning_details)) {
    summaryText = msg.reasoning_details
      .map((d) => (typeof d?.text === "string" ? d.text : typeof d?.content === "string" ? d.content : ""))
      .filter(Boolean)
      .join("\n");
  }

  if (!encrypted && !summaryText) return null;

  const item = { type: RESPONSES_ITEM.REASONING };
  if (summaryText) {
    item.summary = [{ type: RESPONSES_ITEM.SUMMARY_TEXT, text: summaryText }];
  }
  // encrypted_content is the continuity token for store=false backends
  if (encrypted) item.encrypted_content = encrypted;
  return item;
}

/**
 * Convert OpenAI Chat Completions to OpenAI Responses API format
 */
export function openaiToOpenAIResponsesRequest(model, body, stream, credentials) {
  // Body already in Responses API format (e.g. Cursor CLI calling /chat/completions with input[])
  if (body.input) {
    const out = { ...body, model, stream: true };
    if (out.max_output_tokens === undefined) {
      if (out.max_completion_tokens !== undefined) out.max_output_tokens = out.max_completion_tokens;
      else if (out.max_tokens !== undefined) out.max_output_tokens = out.max_tokens;
    }
    delete out.max_tokens;
    delete out.max_completion_tokens;
    return out;
  }

  const result = {
    model,
    input: [],
    stream: true,
    store: false
  };

  // Extract system message as instructions
  let hasSystemMessage = false;
  const messages = body.messages || [];

  for (const msg of messages) {
    if (msg.role === ROLE.SYSTEM || msg.role === ROLE.DEVELOPER) {
      // Use the first instruction-bearing message as instructions.
      // OpenAI recommends role="developer" for GPT-5/Codex as the system-level prompt.
      if (!hasSystemMessage) {
        result.instructions = extractInstructionsText(msg.content);
        hasSystemMessage = true;
      }
      continue; // Skip instruction messages in input
    }

    // Convert user/assistant messages to input items
    if (msg.role === ROLE.USER || msg.role === ROLE.ASSISTANT) {
      // Multi-turn continuity for store=false Responses backends (Codex / Grok CLI):
      // re-emit a reasoning item before the assistant message when the chat-format
      // history carried reasoning text and/or encrypted_content from a prior turn.
      if (msg.role === ROLE.ASSISTANT) {
        const reasoningItem = buildReasoningInputItem(msg);
        if (reasoningItem) result.input.push(reasoningItem);
      }

      const contentType = msg.role === ROLE.USER ? RESPONSES_ITEM.INPUT_TEXT : RESPONSES_ITEM.OUTPUT_TEXT;
      const content = typeof msg.content === "string"
        ? [{ type: contentType, text: msg.content }]
        : Array.isArray(msg.content)
          ? msg.content.map(c => {
            if (c.type === OPENAI_BLOCK.TEXT) return { type: contentType, text: c.text };
            // Convert Chat Completions image_url → Responses API input_image
            // Responses API expects: { type: "input_image", image_url: "<url string>" }
            // Chat Completions sends: { type: "image_url", image_url: { url: "...", detail: "..." } }
            if (c.type === OPENAI_BLOCK.IMAGE_URL) {
              const url = typeof c.image_url === "string" ? c.image_url : c.image_url?.url;
              return { type: RESPONSES_ITEM.INPUT_IMAGE, image_url: url, detail: c.image_url?.detail || "auto" };
            }
            if (c.type === RESPONSES_ITEM.INPUT_IMAGE) return c;
            // Serialize any unknown type (tool_use, tool_result, thinking, etc.) as text
            const text = c.text || c.content || JSON.stringify(c);
            return { type: contentType, text: typeof text === "string" ? text : JSON.stringify(text) };
          })
          : [];

      // Only push a message block if content is non-empty.
      // Assistant messages with only tool_calls have content: null — skip the
      // message block in that case; the tool_calls are pushed separately below.
      if (content.length > 0) {
        result.input.push({
          type: RESPONSES_ITEM.MESSAGE,
          role: msg.role,
          content
        });
      }
    }

    // Convert tool calls
    if (msg.role === ROLE.ASSISTANT && msg.tool_calls) {
      for (const tc of msg.tool_calls) {
        // Skip nameless calls — strict Responses upstreams reject them (#444)
        const name = typeof tc.function?.name === "string" ? tc.function.name.trim() : "";
        if (!name) continue;
        result.input.push({
          type: RESPONSES_ITEM.FUNCTION_CALL,
          call_id: clampResponsesCallId(tc.id),
          name: name.slice(0, MAX_TOOL_NAME_LEN),
          arguments: coerceResponsesArguments(tc.function?.arguments)
        });
      }
    }

    // Convert tool results - output must be a string for Responses API
    if (msg.role === ROLE.TOOL) {
      result.input.push({
        type: RESPONSES_ITEM.FUNCTION_CALL_OUTPUT,
        call_id: clampResponsesCallId(msg.tool_call_id),
        output: coerceResponsesOutput(msg.content)
      });
    }
  }

  // If no system message, leave instructions empty (will be filled by executor)
  if (!hasSystemMessage) {
    result.instructions = "";
  }

  // Convert tools format
  if (body.tools && Array.isArray(body.tools)) {
    result.tools = body.tools.map(tool => {
      if (tool.type === OPENAI_BLOCK.FUNCTION) {
        // Strict upstreams reject nameless/overlong tool declarations
        const name = typeof tool.function?.name === "string" ? tool.function.name.trim() : "";
        if (!name) return null;
        return {
          type: OPENAI_BLOCK.FUNCTION,
          name: name.slice(0, MAX_TOOL_NAME_LEN),
          description: String(tool.function.description || ""),
          parameters: normalizeToolParameters(tool.function.parameters),
          strict: tool.function.strict
        };
      }
      return tool;
    }).filter(Boolean);
  }

  // Pass through other relevant fields
  if (body.temperature !== undefined) result.temperature = body.temperature;
  if (body.max_output_tokens !== undefined) {
    result.max_output_tokens = body.max_output_tokens;
  } else if (body.max_completion_tokens !== undefined) {
    result.max_output_tokens = body.max_completion_tokens;
  } else if (body.max_tokens !== undefined) {
    result.max_output_tokens = body.max_tokens;
  }
  if (body.top_p !== undefined) result.top_p = body.top_p;
  if (body.reasoning !== undefined) result.reasoning = body.reasoning;
  if (body.reasoning_effort !== undefined) result.reasoning = { effort: body.reasoning_effort, summary: "auto" };
  if (body.service_tier !== undefined) result.service_tier = body.service_tier;
  if (body.prompt_cache_key !== undefined) result.prompt_cache_key = body.prompt_cache_key;

  return result;
}

// Register both directions
register(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, openaiResponsesToOpenAIRequest, null);
register(FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, openaiToOpenAIResponsesRequest, null);
