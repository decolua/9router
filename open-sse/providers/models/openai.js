import { FORMATS } from "../../translator/formats.js";
import { CLAUDE_BLOCK, ROLE } from "../../translator/schema/index.js";

const standard = ["low", "medium", "high", "xhigh"];
const extended = [...standard, "max"];
const optional = ["none", ...extended];
const optionalStandard = ["none", ...standard];
const pro = ["medium", "high", "xhigh"];

const responsesOnly = /^(?:gpt-5(?:\.(?:2|4|5))?-pro|o[13]-pro)(?:-|$)/i;
const gpt54 = /^gpt-5\.4(?:-|$)/i;
const gpt55 = /^gpt-5\.5(?:-|$)/i;
const gpt56 = /^gpt-5\.6(?:-|$)/i;
const gpt6 = /^gpt-6(?:[.-]|$)/i;
const gpt62 = /^gpt-6\.2-(?:sol|astra)(?:-|$)/i;
const mandatoryThinking = /^gpt-6(?:\.2-(?:sol|astra)|-astra|\.1-sol)(?:-|$)/i;
const responsesToolsOnly = /^gpt-6(?:\.2-(?:sol|astra)|-astra|\.1-(?:sol|terra))(?:-|$)/i;

// Match API model families and dated snapshots without depending on the router's
// model list. See the OpenAI Responses migration guide and the GPT-6 model guide.
export function getOpenAIThinkingLevels(model) {
  if (mandatoryThinking.test(model)) return extended;
  if (/^gpt-5-pro(?:-|$)/i.test(model)) return ["high"];
  if (/^gpt-5\.(?:2|4|5)-pro(?:-|$)/i.test(model)) return pro;
  if (gpt6.test(model) || gpt56.test(model)) return optional;
  if (gpt54.test(model) || gpt55.test(model)) return optionalStandard;
  return null;
}

export function openAIUsesResponses({ model, sourceFormat, body, thinking }) {
  if (responsesOnly.test(model)) return true;
  if (!getOpenAIThinkingLevels(model)) return false;
  if (sourceFormat === FORMATS.OPENAI_RESPONSES) return true;

  const hasTools = body.tools?.length || (Array.isArray(body.messages) && body.messages.some((message) =>
    message?.role === ROLE.TOOL || message?.tool_calls?.length ||
    (Array.isArray(message?.content) && message.content.some((block) =>
      block?.type === CLAUDE_BLOCK.TOOL_USE || block?.type === CLAUDE_BLOCK.TOOL_RESULT))));
  const defaultsToNoThinking = gpt54.test(model) && (!thinking || thinking.mode === "auto");
  return !!hasTools && (responsesToolsOnly.test(model) || (!defaultsToNoThinking && thinking?.mode !== "none"));
}

export function openAIRejectsSampling(model, body) {
  model = body.model || model;
  if (gpt62.test(model)) return true;
  const levels = getOpenAIThinkingLevels(model);
  if (!levels) return false;
  const effort = body.reasoning?.effort ?? body.reasoning_effort;
  return effort ? effort !== "none" : !gpt54.test(model) || !levels.includes("none");
}
