// Content-block "type" discriminators — fixed per format. Pure data (no logic).

// OpenAI chat content blocks + tool_call wrapper.
export const OPENAI_BLOCK = {
  TEXT: "text",
  IMAGE_URL: "image_url",
  IMAGE: "image",
  INPUT_AUDIO: "input_audio",
  AUDIO_URL: "audio_url",
  FILE: "file",
  FUNCTION: "function",
};

// CommandCode native content blocks.
export const COMMANDCODE_BLOCK = {
  TOOL_CALL: "tool-call",
  TOOL_RESULT: "tool-result",
};

// Claude content blocks.
export const CLAUDE_BLOCK = {
  TEXT: "text",
  IMAGE: "image",
  DOCUMENT: "document",
  TOOL_USE: "tool_use",
  TOOL_RESULT: "tool_result",
  TOOL_REFERENCE: "tool_reference",
  CONTAINER_UPLOAD: "container_upload",
  THINKING: "thinking",
  REDACTED_THINKING: "redacted_thinking",
  SERVER_TOOL_USE: "server_tool_use",
  WEB_SEARCH_TOOL_RESULT: "web_search_tool_result",
};

// Private key in the per-request tool name map; wire names can only be strings.
export const RESPONSES_NAMESPACES = Symbol("responses.namespaces");
export const RESPONSES_TOOL = {
  FUNCTION: OPENAI_BLOCK.FUNCTION,
  CUSTOM: "custom",
  NAMESPACE: "namespace",
};

// OpenAI Responses API item types.
export const RESPONSES_ITEM = {
  MESSAGE: "message",
  AGENT_MESSAGE: "agent_message",
  FUNCTION_CALL: "function_call",
  FUNCTION_CALL_OUTPUT: "function_call_output",
  CUSTOM_TOOL_CALL: "custom_tool_call",
  CUSTOM_TOOL_CALL_OUTPUT: "custom_tool_call_output",
  ADDITIONAL_TOOLS: "additional_tools",
  REASONING: "reasoning",
  MCP_APPROVAL_REQUEST: "mcp_approval_request",
  OUTPUT_TEXT: "output_text",
  INPUT_TEXT: "input_text",
  INPUT_IMAGE: "input_image",
  SUMMARY_TEXT: "summary_text",
  ENCRYPTED_CONTENT: "encrypted_content",
};

// Valid OpenAI block types (used by filterToOpenAIFormat).
export const VALID_OPENAI_CONTENT_TYPES = [
  OPENAI_BLOCK.TEXT, OPENAI_BLOCK.IMAGE_URL, OPENAI_BLOCK.IMAGE, OPENAI_BLOCK.INPUT_AUDIO, OPENAI_BLOCK.AUDIO_URL, OPENAI_BLOCK.FILE,
];
export const VALID_OPENAI_MESSAGE_TYPES = [
  OPENAI_BLOCK.TEXT, OPENAI_BLOCK.IMAGE_URL, OPENAI_BLOCK.IMAGE, "tool_calls", CLAUDE_BLOCK.TOOL_RESULT,
];

// Recognize opaque data only at protocol-defined positions, never in arbitrary tool arguments.
export const REASONING_DETAIL = { TEXT: "reasoning.text", ENCRYPTED: "reasoning.encrypted" };
export const THINKING_FIELD = {
  SIGNATURE: "signature",
  DATA: "data",
  ENCRYPTED: "encrypted_content",
  LEGACY_ENCRYPTED: "reasoning_encrypted_content",
  THOUGHT: "thought_signature",
  THOUGHT_CAMEL: "thoughtSignature",
};
export const CLAUDE_SIGNATURE_FIELDS = new Map([
  [CLAUDE_BLOCK.THINKING, THINKING_FIELD.SIGNATURE],
  [CLAUDE_BLOCK.REDACTED_THINKING, THINKING_FIELD.DATA],
]);
export const DETAIL_SIGNATURE_FIELDS = new Map([
  [REASONING_DETAIL.TEXT, THINKING_FIELD.SIGNATURE],
  [REASONING_DETAIL.ENCRYPTED, THINKING_FIELD.DATA],
]);
export const THOUGHT_FIELDS = [THINKING_FIELD.THOUGHT_CAMEL, THINKING_FIELD.THOUGHT];

// Chat signatures can arrive in fragments or as whole values alongside reasoning text.
export const CHAT_SIGNATURE = {
  fields: [
    { key: "reasoning_signature" },
    { key: "reasoning_opaque", replace: true, withContent: true },
    { key: THINKING_FIELD.ENCRYPTED, replace: true, withContent: true, rejectConflict: true },
  ],
  content: "reasoning_content",
  details: "reasoning_details",
  blocks: "thinking_blocks",
  toolPaths: [["extra_content", "google"], ["provider_specific_fields"], [OPENAI_BLOCK.FUNCTION]],
  idDelimiter: "__thought__",
};

// Strip-only aliases are not replayable. Generic data is private only on the typed blocks above.
export const PRIVATE_REASONING_FIELDS = new Set([
  ...CHAT_SIGNATURE.fields.map(({ key }) => key), ...THOUGHT_FIELDS, THINKING_FIELD.SIGNATURE,
  THINKING_FIELD.LEGACY_ENCRYPTED, "redactedContent", "reasoningOpaque", "reasoningEncryptedContent", "redactedData",
]);
