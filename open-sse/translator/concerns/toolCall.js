// Tool call helper functions for translator

import { FORMATS } from "../formats.js";

// Anthropic & Bedrock tool_use.id must match: ^[a-zA-Z0-9_-]+$ (max 64 chars)
const TOOL_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

// Fallback streaming tool_call id when provider omits one (index optional)
export function fallbackToolCallId(index) {
  return index === undefined ? `call_${Date.now()}` : `call_${index}_${Date.now()}`;
}

// Generate deterministic tool call ID from position + tool name (cache-friendly)
export function generateToolCallId(msgIndex = 0, tcIndex = 0, toolName = "") {
  const name = toolName ? `_${toolName.replace(/[^a-zA-Z0-9_-]/g, "")}` : "";
  return `call_msg${msgIndex}_tc${tcIndex}${name}`.slice(0, 64);
}

// Sanitize ID to match Anthropic/Bedrock pattern: keep only alphanumeric, underscore, hyphen.
// Crucially strip any ~ suffix (proxy-injected thinking signatures like ~sig1:...) so all providers
// (GoRouter, Tabi, KKToken, Bedrock, Anthropic) accept the ID without throwing 400 Invalid tool use format.
function sanitizeToolId(id) {
  if (!id || typeof id !== "string") return null;
  const clean = id.includes("~") ? id.split("~")[0] : id;
  const sanitized = clean.replace(/[^a-zA-Z0-9_-]/g, "");
  return sanitized.length > 0 ? sanitized.slice(0, 64) : null;
}

// Anthropic & OpenAI tool function name must match: ^[a-zA-Z0-9_-]{1,64}$
const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export function sanitizeToolName(name) {
  if (!name || typeof name !== "string") return name;
  if (TOOL_NAME_PATTERN.test(name)) return name;
  return name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}

// Sanitize tool names in tools, tool_choice, and messages (for Bedrock/Anthropic/OpenAI strict validation)
export function sanitizeTools(body, toolNameMap = null) {
  if (!body || typeof body !== "object") return body;

  const sanitizeAndMap = (name) => {
    if (!name || typeof name !== "string") return name;
    // A blank name is not a name to repair: leave it for the provider-specific
    // normalizers, which drop nameless tools (turning it into "__" kept it alive).
    if (!name.trim()) return name;
    if (TOOL_NAME_PATTERN.test(name)) return name;
    const sanitized = name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
    if (toolNameMap && sanitized !== name) {
      toolNameMap.set(sanitized, name);
    }
    return sanitized;
  };

  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (tool?.function?.name) {
        tool.function.name = sanitizeAndMap(tool.function.name);
      } else if (tool?.name && !tool.type) {
        tool.name = sanitizeAndMap(tool.name);
      }
    }
  }

  if (body.tool_choice && typeof body.tool_choice === "object") {
    if (body.tool_choice.function?.name) {
      body.tool_choice.function.name = sanitizeAndMap(body.tool_choice.function.name);
    } else if (body.tool_choice.name) {
      body.tool_choice.name = sanitizeAndMap(body.tool_choice.name);
    }
  }

  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (msg?.role === "assistant" && Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (tc?.function?.name) {
            tc.function.name = sanitizeAndMap(tc.function.name);
          }
        }
      }
      if (Array.isArray(msg?.content)) {
        for (const block of msg.content) {
          if (block?.type === "tool_use" && block.name) {
            block.name = sanitizeAndMap(block.name);
          }
        }
      }
    }
  }

  return body;
}

// Ensure all tool_calls have valid id field and arguments is string (some providers require it)
export function ensureToolCallIds(body) {
  if (!body.messages || !Array.isArray(body.messages)) return body;

  const idMap = new Map();

  for (let i = 0; i < body.messages.length; i++) {
    const msg = body.messages[i];
    if (msg.role === "assistant" && msg.tool_calls && Array.isArray(msg.tool_calls)) {
      for (let j = 0; j < msg.tool_calls.length; j++) {
        const tc = msg.tool_calls[j];
        // Validate or regenerate ID for Anthropic compatibility
        if (!tc.id || !TOOL_ID_PATTERN.test(tc.id)) {
          const rawId = tc.id;
          const sanitized = sanitizeToolId(rawId);
          const newId = sanitized || generateToolCallId(i, j, tc.function?.name);
          if (rawId) idMap.set(rawId, newId);
          tc.id = newId;
        }
        if (!tc.type) {
          tc.type = "function";
        }
        // Ensure arguments is JSON string, not object
        if (tc.function?.arguments && typeof tc.function.arguments !== "string") {
          tc.function.arguments = JSON.stringify(tc.function.arguments);
        }
      }
    }

    // Validate tool_call_id in tool messages (role: "tool")
    if (msg.role === "tool" && msg.tool_call_id && !TOOL_ID_PATTERN.test(msg.tool_call_id)) {
      const rawId = msg.tool_call_id;
      msg.tool_call_id = idMap.get(rawId) || sanitizeToolId(rawId) || generateToolCallId(i, 0);
    }

    // Also validate tool_use blocks in content (Claude format)
    if (Array.isArray(msg.content)) {
      for (let k = 0; k < msg.content.length; k++) {
        const block = msg.content[k];
        if (block.type === "tool_use" && block.id && !TOOL_ID_PATTERN.test(block.id)) {
          const rawId = block.id;
          const sanitized = sanitizeToolId(rawId);
          const newId = sanitized || generateToolCallId(i, k, block.name);
          if (rawId) idMap.set(rawId, newId);
          block.id = newId;
        }
        // Validate tool_use_id in tool_result blocks
        if (block.type === "tool_result" && block.tool_use_id && !TOOL_ID_PATTERN.test(block.tool_use_id)) {
          const rawId = block.tool_use_id;
          block.tool_use_id = idMap.get(rawId) || sanitizeToolId(rawId) || generateToolCallId(i, k);
        }
      }
    }
  }

  return body;
}

// Get tool_call ids from assistant message (OpenAI format: tool_calls, Claude format: tool_use in content)
export function getToolCallIds(msg) {
  if (msg.role !== "assistant") return [];

  const ids = [];

  // OpenAI format: tool_calls array
  if (msg.tool_calls && Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (tc.id) ids.push(tc.id);
    }
  }

  // Claude format: tool_use blocks in content
  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (block.type === "tool_use" && block.id) {
        ids.push(block.id);
      }
    }
  }

  return ids;
}

// Check if user message has tool_result for given ids (OpenAI format: role=tool, Claude format: tool_result in content)
export function hasToolResults(msg, toolCallIds) {
  if (!msg || !toolCallIds.length) return false;

  // OpenAI format: role = "tool" with tool_call_id
  if (msg.role === "tool" && msg.tool_call_id) {
    return toolCallIds.includes(msg.tool_call_id);
  }

  // Claude format: tool_result blocks in user message content
  if (msg.role === "user" && Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (block.type === "tool_result" && toolCallIds.includes(block.tool_use_id)) {
        return true;
      }
    }
  }

  return false;
}

// Fix missing tool responses - insert empty tool_result if assistant has tool_use but next message has no tool_result
export function fixMissingToolResponses(body) {
  if (!body.messages || !Array.isArray(body.messages)) return body;

  const newMessages = [];

  for (let i = 0; i < body.messages.length; i++) {
    const msg = body.messages[i];
    const nextMsg = body.messages[i + 1];

    newMessages.push(msg);

    // Check if this is assistant with tool_calls/tool_use
    const toolCallIds = getToolCallIds(msg);
    if (toolCallIds.length === 0) continue;

    // Check if next message has tool_result
    if (nextMsg && !hasToolResults(nextMsg, toolCallIds)) {
      // Insert tool responses for each tool_call
      for (const id of toolCallIds) {
        // OpenAI format: role = "tool"
        newMessages.push({
          role: "tool",
          tool_call_id: id,
          content: ""
        });
      }
    }
  }

  body.messages = newMessages;
  return body;
}

// Default `type: "custom"` on Claude-format tools that arrive without one.
// Anthropic's Claude tool schema requires `type` to be explicitly set; strict gateways
// (e.g., MiniMax Anthropic-compatible endpoint, error 2013) reject legacy payloads that
// omit it with HTTP 400. Tools that already carry a truthy `type` (e.g., `computer_use`,
// `bash`, `web_search_20250305`) are passed through untouched.
//
// Spread order matters: `{ ...tool, type: "custom" }` (spread first, override last)
// ensures that falsy `type` values (null, undefined, "") in the original tool don't
// overwrite the default. `{ type: "custom", ...tool }` would let `type: null` survive.
export function defaultClaudeToolType(tools) {
  if (!Array.isArray(tools)) return tools;
  return tools.map(tool => tool?.type ? tool : { ...tool, type: "custom" });
}

// Whether Claude-format tools need explicit `type` defaulting before dispatch.
// Only gateways that declare the `requireClaudeToolType` quirk (MiniMax) reject typeless
// tools. Applying the default globally breaks Claude-format endpoints that only accept the
// legacy typeless tool shape — DeepSeek's Anthropic-compatible endpoint answers HTTP 400
// "unknown variant `custom`" and every Claude Code request routed there fails (#3905).
export function shouldDefaultClaudeToolType(provider, finalFormat, tools, PROVIDERS) {
  return (
    finalFormat === FORMATS.CLAUDE
    && Array.isArray(tools)
    && PROVIDERS?.[provider]?.quirks?.requireClaudeToolType === true
  );
}

