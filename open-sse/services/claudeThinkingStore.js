import { createHash } from "node:crypto";
import { readThinking, writeThinking } from "../../src/lib/db/repos/thinkingRepo.js";
import { CLAUDE_BLOCK, ROLE } from "../translator/schema/index.js";

const TURN = "claude-turn";
const SEEN = "claude-signature";
const MAX_ENTRY_CHARS = 2 * 1024 * 1024;

// Anthropic echoes the dated snapshot while the request may carry the alias, a "(level)"
// thinking suffix or a "[1m]" context suffix; all name the same model.
function normalizeModel(model) {
  if (typeof model !== "string") return "";
  const leaf = model.trim().toLowerCase().split("/").pop();
  return leaf.replace(/\s*(\([^()]*\)|\[[^\[\]]*\])\s*$/, "").replace(/-\d{8}$/, "");
}

function bindingKey(binding) {
  if (!binding) return null;
  const { provider, model, connectionId, sessionKey } = binding;
  const m = normalizeModel(model);
  if (!provider || !m || !connectionId || !sessionKey) return null;
  return createHash("sha256").update(JSON.stringify([provider, m, connectionId, sessionKey])).digest("hex");
}

function blockSize(block) {
  return block.type === CLAUDE_BLOCK.THINKING
    ? (block.thinking?.length || 0) + block.signature.length
    : block.data.length;
}

// Exact replay shape; null when the block cannot be replayed.
function replayableBlock(block) {
  if (block?.type === CLAUDE_BLOCK.THINKING && typeof block.signature === "string" && block.signature) {
    return { type: CLAUDE_BLOCK.THINKING, thinking: typeof block.thinking === "string" ? block.thinking : "", signature: block.signature };
  }
  if (block?.type === CLAUDE_BLOCK.REDACTED_THINKING && typeof block.data === "string" && block.data) {
    return { type: CLAUDE_BLOCK.REDACTED_THINKING, data: block.data };
  }
  return null;
}

// One segment per tool_use holding the signed blocks that preceded it. All-or-nothing:
// a turn with an unreplayable block or thinking after the last tool_use is not stored.
function collectSegments(content) {
  const segments = [];
  let pending = [];
  let size = 0;
  for (const block of content) {
    if (block?.type === CLAUDE_BLOCK.THINKING || block?.type === CLAUDE_BLOCK.REDACTED_THINKING) {
      const replayable = replayableBlock(block);
      if (!replayable) return null;
      pending.push(replayable);
      size += blockSize(replayable);
    } else if (block?.type === CLAUDE_BLOCK.TOOL_USE && typeof block.id === "string" && block.id) {
      segments.push({ toolUseId: block.id, blocks: pending });
      pending = [];
    }
  }
  if (!segments.length || pending.length || size === 0 || size > MAX_ENTRY_CHARS) return null;
  return { segments, size };
}

// Bind a turn to the complete ordered set of tool IDs, without duplicating parallel tool data.
function turnId(binding, ids) {
  const owner = bindingKey(binding);
  return owner && Array.isArray(ids) && ids.length && ids.every(id => typeof id === "string" && id) ? [owner, ids] : null;
}

function signatureId(signature) {
  return typeof signature === "string" && signature ? createHash("sha256").update(signature).digest("hex") : null;
}

export function storeClaudeThinking({ content, ...binding }, storeBlocks = true) {
  const owner = bindingKey(binding);
  if (!owner || !Array.isArray(content)) return false;
  const changes = [];
  for (const block of content) {
    if (block?.type !== CLAUDE_BLOCK.THINKING) continue;
    const id = signatureId(block.signature);
    if (id) changes.push({ kind: SEEN, id, value: owner });
  }
  const collected = storeBlocks && collectSegments(content);
  if (collected) {
    const id = turnId(binding, collected.segments.map(s => s.toolUseId));
    changes.push({ kind: TURN, id, value: collected.segments });
  }
  return writeThinking(changes) && Boolean(collected);
}

export function restoreClaudeThinking({ toolUseIds, ...binding }) {
  return readThinking(TURN, turnId(binding, toolUseIds));
}

// Null means unseen: only then may the translator fall back to its native format check.
export function claudeSignatureMatch(signature, binding) {
  const owner = readThinking(SEEN, signatureId(signature));
  return owner ? owner === bindingKey(binding) : null;
}

const THINKING_REJECTED_RE = [
  /invalid\s+[`'"]?signature[`'"]?\s+in\s+[`'"]?thinking[`'"]?\s+block/i,
  /thinking[`'"]?\s+or\s+[`'"]?redacted_thinking[`'"]?\s+blocks\s+in\s+the\s+latest\s+assistant\s+message\s+cannot\s+be\s+modified/i,
];

// Retry only after an explicit rejection of a block from this exact turn.
export async function buildThinkingRecoveryBody(response, body, binding) {
  if (!binding || !bindingKey(binding) || !Array.isArray(body?.messages)) return null;
  const errorText = await response.clone().text();
  if (!THINKING_REJECTED_RE.some(re => re.test(errorText))) return null;
  const changes = [];
  const messages = body.messages.map(msg => {
    if (msg?.role !== ROLE.ASSISTANT || !Array.isArray(msg.content)) return msg;
    const ids = msg.content.filter(block => block?.type === CLAUDE_BLOCK.TOOL_USE).map(block => block.id);
    const id = turnId(binding, ids);
    const stored = readThinking(TURN, id);
    if (!stored) return msg;
    const content = msg.content.filter(block => {
      const candidate = replayableBlock(block);
      if (!candidate) return true;
      return !stored.some(s => s.blocks.some(b => b.type === candidate.type &&
        (b.type === CLAUDE_BLOCK.THINKING ? b.signature === candidate.signature : b.data === candidate.data)));
    });
    if (content.length === msg.content.length) return msg;
    changes.push({ kind: TURN, id, value: null });
    return { ...msg, content };
  });
  if (!changes.length) return null;
  writeThinking(changes);
  return { ...body, messages };
}
