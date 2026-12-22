import { injectSystemPrompt } from "./systemInject.js";
import { FORMATS } from "../translator/formats.js";
import { ROLE, GEMINI_ROLE } from "../translator/schema/roles.js";
import { CLAUDE_BLOCK, OPENAI_BLOCK, RESPONSES_ITEM } from "../translator/schema/blocks.js";

export function injectCustomPrompt(body, format, text, pairs) {
  const hasSystem = typeof text === "string" && !!text.trim();
  const applied = pairs?.length && injectCustomPairs(body, format, pairs, hasSystem ? text : "");
  if (!hasSystem) return !!applied;
  if (applied && body?.conversationState?.currentMessage?.userInputMessage) return true;
  if (format === FORMATS.COMMANDCODE && body?.params) {
    injectSystemPrompt(body.params, FORMATS.CLAUDE, text);
  } else {
    injectSystemPrompt(body, format, text);
  }
  return true;
}

function responseMessage(role, text) {
  const type = role === ROLE.USER ? RESPONSES_ITEM.INPUT_TEXT : RESPONSES_ITEM.OUTPUT_TEXT;
  return { type: RESPONSES_ITEM.MESSAGE, role, content: [{ type, text }] };
}

function textOf(message) {
  const content = message?.content ?? message?.parts;
  if (typeof content === "string") return content;
  return Array.isArray(content) && content.length === 1 ? content[0]?.text : undefined;
}

function prependPairs(target, key, pairs, message, assistant = ROLE.ASSISTANT) {
  const items = typeof target[key] === "string" ? [responseMessage(ROLE.USER, target[key])] : target[key];
  let start = 0;
  while (items[start]?.role === ROLE.SYSTEM || items[start]?.role === ROLE.DEVELOPER) start++;
  const first = items[start];
  if (!first || first.role === ROLE.TOOL || first.type === RESPONSES_ITEM.FUNCTION_CALL_OUTPUT ||
      first.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL_OUTPUT || first.parts?.[0]?.functionResponse ||
      first.content?.[0]?.type === CLAUDE_BLOCK.TOOL_RESULT) return false;

  const prefix = pairs.flatMap(({ user, assistant: reply }) => [message(ROLE.USER, user), message(assistant, reply)]);
  if (prefix.every((item, i) => items[start + i]?.role === item.role && textOf(items[start + i]) === textOf(item))) return false;

  // The original history can be shared by multiple fallback attempts.
  target[key] = [...items.slice(0, start), ...prefix, ...items.slice(start)];
  return true;
}

// Run after session capture and replay, so examples never become a cached first turn.
function injectCustomPairs(body, format, pairs, system) {
  try {
    if (!Array.isArray(pairs) || !body || body.previous_response_id || body.conversation) return false;
    const state = body.conversationState;
    if (state?.currentMessage?.userInputMessage) {
      const history = state.history || [];
      const { modelId } = state.currentMessage.userInputMessage;
      // Kiro carries the instruction in the first user turn, not a separate field.
      const prefix = pairs.flatMap(({ user, assistant }, i) => [
        { userInputMessage: { content: i === 0 && system ? `${system}\n\n${user}` : user, modelId } },
        { assistantResponseMessage: { content: assistant } },
      ]);
      const matches = prefix.every((turn, i) => turn.userInputMessage
        ? history[i]?.userInputMessage?.content === turn.userInputMessage.content
        : history[i]?.assistantResponseMessage?.content === turn.assistantResponseMessage.content);
      if (!matches) state.history = [...prefix, ...history];
      return true;
    }
    const gemini = Array.isArray(body.request?.contents) ? body.request : body;
    if (Array.isArray(gemini.contents)) {
      return prependPairs(gemini, "contents", pairs, (role, text) => ({ role, parts: [{ text }] }), GEMINI_ROLE.MODEL);
    }
    if (format === FORMATS.COMMANDCODE && Array.isArray(body.params?.messages)) {
      return prependPairs(body.params, "messages", pairs, (role, text) => ({ role, content: [{ type: OPENAI_BLOCK.TEXT, text }] }));
    }
    if (Array.isArray(body.messages)) {
      return prependPairs(body, "messages", pairs, (role, content) => ({ role, content }));
    }
    if (typeof body.input === "string" || Array.isArray(body.input)) {
      return prependPairs(body, "input", pairs, responseMessage);
    }
    return false;
  } catch (error) {
    console.warn("[CustomPrompt] Skipped example pairs:", error.name);
    return false;
  }
}
