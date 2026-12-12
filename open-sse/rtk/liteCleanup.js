// Lite cleanup: a safe whitespace pass over the text of a request.
//
// Collapses runs of blank lines and strips trailing spaces from the text the client
// sent (system prompt, user messages, tool results). It never touches what the model
// wrote (assistant messages, thinking blocks and their signatures), tool-call
// arguments, images, or the inside of fenced code blocks, and it leaves a message
// as it was when cleaning would empty it. Pure and deterministic, so the same input
// gives the same bytes every request and the provider's prompt cache keeps matching.
//
// Modeled on OmniRoute's lite compression mode (cheaper-inference/OmniRoute, MIT):
// merge consecutive blank lines and trailing spaces, ~15% on prompts with a lot of
// formatting, nothing on already-tight text.

const FENCE = "```";
// Roles whose text came from the client rather than the model.
const CLIENT_ROLES = new Set(["system", "developer", "user", "tool", "function"]);

function cleanProse(text) {
  return text
    .replace(/[ \t]+(?=\r?\n|$)/g, "")
    // Keep the line-ending style the client used.
    .replace(/(?:\r?\n){3,}/g, (run) => (run.includes("\r\n") ? "\r\n\r\n" : "\n\n"));
}

/** Clean one string. Returns the input itself when nothing changes or cleaning would empty it. */
export function cleanText(text) {
  if (typeof text !== "string" || text.length === 0) return text;
  const fences = text.split(FENCE).length - 1;
  // An unterminated fence means we cannot tell code from prose: leave it alone.
  if (fences % 2 === 1) return text;
  const out = fences === 0
    ? cleanProse(text)
    // split() with a capture group keeps the fenced blocks at odd indexes.
    : text.split(/(```[\s\S]*?```)/g).map((part, i) => (i % 2 === 1 ? part : cleanProse(part))).join("");
  if (out === text || out.trim() === "") return text;
  return out;
}

function cleanTextParts(parts, stats) {
  if (!Array.isArray(parts)) return;
  for (const part of parts) {
    if (part && typeof part === "object" && typeof part.text === "string") setText(part, "text", part.text, stats);
  }
}

function setText(holder, key, value, stats) {
  const next = cleanText(value);
  if (next === value) return;
  stats.saved += Buffer.byteLength(value, "utf8") - Buffer.byteLength(next, "utf8");
  holder[key] = next;
}

// `content` or `output`: a string, or a list of blocks (text, tool_result with its own content).
function cleanContent(holder, key, stats) {
  const value = holder[key];
  if (typeof value === "string") {
    setText(holder, key, value, stats);
    return;
  }
  if (!Array.isArray(value)) return;
  for (const block of value) {
    if (!block || typeof block !== "object") continue;
    // Never the model's own blocks: thinking is signed, tool_use carries arguments.
    if (block.type === "thinking" || block.type === "redacted_thinking" || block.type === "tool_use") continue;
    if (typeof block.text === "string") setText(block, "text", block.text, stats);
    if (block.type === "tool_result") cleanContent(block, "content", stats);
  }
}

function cleanMessages(items, stats) {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    // OpenAI Responses tool output.
    if (item.type === "function_call_output") {
      cleanContent(item, "output", stats);
      continue;
    }
    if (!CLIENT_ROLES.has(item.role)) continue;
    cleanContent(item, "content", stats);
  }
}

function cleanGemini(body, stats) {
  const sys = body.systemInstruction || body.system_instruction;
  if (sys) cleanTextParts(sys.parts, stats);
  if (!Array.isArray(body.contents)) return;
  for (const turn of body.contents) {
    if (!turn || typeof turn !== "object") continue;
    // Gemini calls the model "model"; a turn without a role is the client's.
    if (turn.role && turn.role !== "user") continue;
    cleanTextParts(turn.parts, stats);
  }
}

/**
 * Clean the client's text in a request body, in place. Handles OpenAI chat, Claude,
 * OpenAI Responses and Gemini shapes (Antigravity's `request` wrapper included);
 * other shapes are left alone. Returns { saved } bytes, never throws.
 */
export function applyLiteCleanup(body) {
  const stats = { saved: 0 };
  try {
    if (!body || typeof body !== "object") return stats;
    const root = body.request && typeof body.request === "object" && Array.isArray(body.request.contents) ? body.request : body;

    if (typeof root.system === "string") setText(root, "system", root.system, stats);
    else if (Array.isArray(root.system)) cleanTextParts(root.system, stats);
    if (typeof root.instructions === "string") setText(root, "instructions", root.instructions, stats);

    cleanMessages(root.messages, stats);
    cleanMessages(root.input, stats);
    cleanGemini(root, stats);
  } catch {
    // Fail open: a cleanup that cannot run must never stop the request.
  }
  return stats;
}
