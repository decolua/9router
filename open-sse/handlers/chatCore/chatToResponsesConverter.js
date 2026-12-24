import { ROLE, RESPONSES_ITEM } from "../../translator/schema/index.js";
import { responsesToolCalls } from "../../translator/index.js";
import { toResponsesStatus } from "../../translator/concerns/finishReason.js";
import { toResponsesUsageShape } from "../../translator/concerns/usage.js";

/**
 * Convert an OpenAI Chat Completions non-streaming response body into the
 * OpenAI Responses API shape. Shared by the true-JSON path
 * (nonStreamingHandler) and the forced-SSE path (sseToJsonHandler) — it lives
 * in its own module because nonStreamingHandler already imports
 * parseSSEToOpenAIResponse from sseToJsonHandler, so importing the converter
 * from either handler into the other would create a circular import.
 */
export function chatCompletionToResponses(responseBody, customToolNames = null, toolNameMap = null) {
  const choice = responseBody?.choices?.[0];
  if (!choice) return responseBody;

  const message = choice.message || {};
  const output = [];

  const reasoning = message.reasoning_content || message.reasoning;
  if (typeof reasoning === "string" && reasoning.length > 0) {
    output.push({
      type: RESPONSES_ITEM.REASONING,
      summary: [{ type: RESPONSES_ITEM.SUMMARY_TEXT, text: reasoning }],
    });
  }

  // A refusal travels on its own message field (content stays null); it becomes
  // a `refusal` content part, not an empty assistant message — a Responses
  // client otherwise sees a silent blank turn for what was a blocked answer.
  const text = typeof message.content === "string" ? message.content : "";
  const refusal = typeof message.refusal === "string" ? message.refusal : "";
  const content = [];
  if (text.length > 0) {
    content.push({ type: RESPONSES_ITEM.OUTPUT_TEXT, text, annotations: [] });
  }
  if (refusal.length > 0) {
    content.push({ type: RESPONSES_ITEM.REFUSAL, refusal });
  }
  if (content.length > 0) {
    output.push({
      type: RESPONSES_ITEM.MESSAGE,
      role: ROLE.ASSISTANT,
      content,
    });
  }

  output.push(...responsesToolCalls(message.tool_calls, customToolNames, toolNameMap));

  const { status, reason } = toResponsesStatus(choice.finish_reason);
  const incompleteDetails = status === "incomplete" ? { reason } : undefined;

  // Only emit Responses usage when the upstream reported real token counts.
  // Responses clients construct the object non-strictly, and usage must not
  // be fabricated as zeros — accounting consumers cannot tell fabricated
  // zeros from a genuinely free turn, while an absent usage is simply skipped.
  const responseUsage = toResponsesUsageShape(responseBody.usage);

  return {
    id: `resp_${responseBody.id || ""}`.replace(/^resp_chatcmpl-/, "resp_"),
    object: "response",
    created_at: responseBody.created || Math.floor(Date.now() / 1000),
    model: responseBody.model || "unknown",
    status,
    ...(incompleteDetails ? { incomplete_details: incompleteDetails } : {}),
    background: false,
    error: null,
    output,
    ...(responseUsage ? { usage: responseUsage } : {}),
  };
}
