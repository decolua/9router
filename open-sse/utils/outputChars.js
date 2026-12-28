import { extractReasoningText } from "../translator/concerns/reasoning.js";

const len = (value) => (typeof value === "string" ? value.length : 0);

function openAIDeltaChars(delta) {
  if (!delta) return 0;
  let chars = len(delta.content) + extractReasoningText(delta).length;
  if (Array.isArray(delta.tool_calls)) {
    for (const call of delta.tool_calls) chars += len(call?.function?.arguments);
  }
  return chars;
}

function geminiPartChars(part) {
  if (part?.functionCall) return JSON.stringify(part.functionCall.args ?? {}).length;
  return len(part?.text);
}

/**
 * Characters of model output carried by one parsed upstream chunk, in any provider format.
 * Tool-call arguments count: a client often shows nothing while a long one streams.
 */
export function countOutputChars(chunk) {
  if (!chunk || typeof chunk !== "object") return 0;

  if (Array.isArray(chunk.choices)) {
    return chunk.choices.reduce((sum, choice) => sum + openAIDeltaChars(choice?.delta), 0);
  }

  const candidates = chunk.candidates ?? chunk.response?.candidates;
  if (Array.isArray(candidates)) {
    const parts = candidates[0]?.content?.parts;
    return Array.isArray(parts) ? parts.reduce((sum, part) => sum + geminiPartChars(part), 0) : 0;
  }

  // Responses API and CommandCode tool input: `delta` is the text itself.
  if (typeof chunk.delta === "string") return chunk.delta.length;

  // Claude content_block_delta
  if (chunk.delta) return len(chunk.delta.text) + len(chunk.delta.thinking) + len(chunk.delta.partial_json);

  // CommandCode text-delta / reasoning-delta
  if (typeof chunk.type === "string" && chunk.type.endsWith("-delta")) return len(chunk.text);

  // Ollama
  if (chunk.message) return len(chunk.message.content) + len(chunk.message.thinking);

  return 0;
}
