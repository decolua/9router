// RTK port: compress tool_result content in LLM request bodies
// Applied in chatCore on the source-format body, before translateRequest.
import { RAW_CAP, MIN_COMPRESS_SIZE, NORMALIZE_MIN_CHARS } from "./constants.js";
import { autoDetectFilter } from "./autodetect.js";
import { safeApply } from "./applyFilter.js";

// Upstream normalize stage: remove bytes that were never displayed (ANSI
// styling, \r progress redraws, trailing blanks). Every transform is inert.
const RE_ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const RE_ANSI_OSC = /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g;

// Upstream exempts Read results from every lossy transform: changing the
// model's view of bytes on disk makes a later Edit's old_string miss.
const READ_TOOL_NAMES = new Set(["read", "read_file", "readfile", "read_file_v2", "view", "view_file"]);

function isReadTool(name) {
  return typeof name === "string" && READ_TOOL_NAMES.has(name.toLowerCase());
}

export function normalizeToolResult(text) {
  if (typeof text !== "string" || text.length < NORMALIZE_MIN_CHARS) return text;

  let out = text;
  if (out.includes("\x1b")) {
    out = out.replace(RE_ANSI_OSC, "").replace(RE_ANSI_CSI, "");
  }
  out = out.split("\n").map(normalizeLine).join("\n");

  // Never hand back something longer than the original.
  return out.length < text.length ? out : text;
}

function normalizeLine(line) {
  // A progress redraw is a line containing \r: only what follows the last \r
  // was ever displayed. CRLF's trailing \r is a line ending, not a redraw.
  let l = line.endsWith("\r") ? line.slice(0, -1) : line;
  const lastCr = l.lastIndexOf("\r");
  if (lastCr !== -1) l = l.slice(lastCr + 1);
  return l.trimEnd();
}

// Map tool_call / tool_use id → tool name so Read results can be exempted.
function buildToolNameMap(items) {
  const map = new Map();
  for (const msg of items) {
    if (!msg) continue;
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block?.type === "tool_use" && block.id && block.name) map.set(block.id, block.name);
      }
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (tc?.id && tc?.function?.name) map.set(tc.id, tc.function.name);
      }
    }
    if (msg.type === "function_call" && msg.call_id && msg.name) map.set(msg.call_id, msg.name);
  }
  return map;
}

// Compress tool_result content in-place. Returns stats or null if disabled/failed.
export function compressMessages(body, enabled) {
  if (!enabled) return null;
  if (!body) return null;

  // Kiro format: conversationState.history + conversationState.currentMessage
  if (body.conversationState) {
    return compressKiroFormat(body, enabled);
  }

  // Support both OpenAI/Claude "messages" and OpenAI Responses "input"
  const items = Array.isArray(body.messages) ? body.messages
    : Array.isArray(body.input) ? body.input
    : null;
  if (!items) return null;

  const toolNames = buildToolNameMap(items);
  const stats = { bytesBefore: 0, bytesAfter: 0, hits: [] };
  try {
    for (let i = 0; i < items.length; i++) {
      const msg = items[i];
      if (!msg) continue;

      // Shape 4: OpenAI Responses — top-level { type:"function_call_output", output: string | [{type:"input_text", text}] }
      if (msg.type === "function_call_output") {
        const toolName = toolNames.get(msg.call_id);
        if (typeof msg.output === "string") {
          msg.output = compressText(msg.output, stats, "openai-responses-string", toolName);
        } else if (Array.isArray(msg.output)) {
          for (let k = 0; k < msg.output.length; k++) {
            const part = msg.output[k];
            if (part && part.type === "input_text" && typeof part.text === "string") {
              part.text = compressText(part.text, stats, "openai-responses-array", toolName);
            }
          }
        }
        continue;
      }

      // Shape 1: OpenAI tool message — { role:"tool", content: "string" }
      if (msg.role === "tool" && typeof msg.content === "string") {
        msg.content = compressText(msg.content, stats, "openai-tool", toolNames.get(msg.tool_call_id));
        continue;
      }

      if (!Array.isArray(msg.content)) continue;

      // Shape 1b: OpenAI tool message — { role:"tool", content:[{type:"text", text:"..."}] }
      if (msg.role === "tool") {
        const toolName = toolNames.get(msg.tool_call_id);
        for (let k = 0; k < msg.content.length; k++) {
          const part = msg.content[k];
          if (part && part.type === "text" && typeof part.text === "string") {
            part.text = compressText(part.text, stats, "openai-tool-array", toolName);
          }
        }
        continue;
      }

      // Shape 2/3: blocks array with tool_result entries
      for (let j = 0; j < msg.content.length; j++) {
        const block = msg.content[j];
        if (!block || block.type !== "tool_result") continue;
        if (block.is_error === true) continue; // preserve error traces

        const toolName = toolNames.get(block.tool_use_id);
        if (typeof block.content === "string") {
          // Shape 2: claude string form
          block.content = compressText(block.content, stats, "claude-string", toolName);
        } else if (Array.isArray(block.content)) {
          // Shape 3: claude array form — compress each text part
          for (let k = 0; k < block.content.length; k++) {
            const part = block.content[k];
            if (part && part.type === "text" && typeof part.text === "string") {
              part.text = compressText(part.text, stats, "claude-array", toolName);
            }
          }
        }
      }
    }
  } catch (e) {
    console.warn("[RTK] compressMessages error:", e.message);
    return null;
  }
  return stats;
}

// Compress Kiro format: conversationState.history[].userInputMessage.userInputMessageContext.toolResults[].content[].text
function compressKiroFormat(body, enabled) {
  const stats = { bytesBefore: 0, bytesAfter: 0, hits: [] };
  try {
    const state = body.conversationState;
    const allMessages = [...(Array.isArray(state?.history) ? state.history : [])];
    if (state?.currentMessage) allMessages.push(state.currentMessage);

    const toolNames = buildKiroToolNameMap(allMessages);
    for (const msg of allMessages) {
      const toolResults = msg?.userInputMessage?.userInputMessageContext?.toolResults;
      if (!Array.isArray(toolResults)) continue;

      for (const tr of toolResults) {
        if (tr.status === "error") continue; // preserve error traces
        if (!Array.isArray(tr.content)) continue;

        const toolName = toolNames.get(tr.toolUseId);
        for (const part of tr.content) {
          if (part && typeof part.text === "string") {
            part.text = compressText(part.text, stats, "kiro-tool-result", toolName);
          }
        }
      }
    }
  } catch (e) {
    console.warn("[RTK] compressKiroFormat error:", e.message);
    return null;
  }
  return stats;
}

function buildKiroToolNameMap(messages) {
  const map = new Map();
  for (const msg of messages) {
    const uses = msg?.assistantResponseMessage?.toolUses;
    if (!Array.isArray(uses)) continue;
    for (const use of uses) {
      if (use?.toolUseId && use?.name) map.set(use.toolUseId, use.name);
    }
  }
  return map;
}

function compressText(text, stats, shape, toolName) {
  const bytesIn = text.length;
  stats.bytesBefore += bytesIn;

  if (bytesIn < MIN_COMPRESS_SIZE || bytesIn > RAW_CAP) {
    stats.bytesAfter += bytesIn;
    return text;
  }

  // Never rewrite file contents the model may quote back in a later Edit.
  if (isReadTool(toolName)) {
    stats.bytesAfter += bytesIn;
    return text;
  }

  // Normalise only when the tool is known and is not a Read; an unknown tool
  // could be a reader under another name.
  const base = toolName ? normalizeToolResult(text) : text;
  const fn = autoDetectFilter(base);
  let out = fn ? safeApply(fn, base) : base;

  // A filter that saves nothing must not discard the normalisation.
  if (!out || out.length === 0 || out.length >= bytesIn) out = base;
  if (!out || out.length === 0 || out.length >= bytesIn) {
    stats.bytesAfter += bytesIn;
    return text;
  }

  stats.bytesAfter += out.length;
  stats.hits.push({
    shape,
    filter: fn && out !== base ? fn.filterName || fn.name : "normalize",
    saved: bytesIn - out.length
  });
  return out;
}

// Convenience: format a log line from stats
export function formatRtkLog(stats) {
  if (!stats || !stats.hits || stats.hits.length === 0) return null;
  const saved = stats.bytesBefore - stats.bytesAfter;
  const pct = stats.bytesBefore > 0 ? ((saved / stats.bytesBefore) * 100).toFixed(1) : "0";
  const filters = Array.from(new Set(stats.hits.map(h => h.filter))).join(",");
  return `[RTK] saved ${saved}B / ${stats.bytesBefore}B (${pct}%) via [${filters}] hits=${stats.hits.length}`;
}
