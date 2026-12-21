import {
  claudeSignedValue as signedValue, isClaudeThinkingBlock, digest, historySeed, isSignature, issuerMatches,
  issuerChanges, MAX_THINKING_ITEMS, MAX_FRAME_CHARS, observeThinking,
} from "./thoughtSignatureStore.js";
import { readThinking, writeThinking } from "../../src/lib/db/repos/thinkingRepo.js";
import { CLAUDE_BLOCK, CLAUDE_DELTA, CLAUDE_EVENT, CLAUDE_STOP, CLAUDE_SIGNATURE_FIELDS, ROLE } from "../translator/schema/index.js";

const TURN = "claude-turn";
const SIGNATURE = CLAUDE_SIGNATURE_FIELDS.get(CLAUDE_BLOCK.THINKING);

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
  return binding.owner || digest([provider, m, connectionId, sessionKey]);
}

function replayableBlock(block) {
  const key = CLAUDE_SIGNATURE_FIELDS.get(block?.type);
  if (!key || !isSignature(block[key])) return null;
  if (block.type === CLAUDE_BLOCK.THINKING) {
    return { type: block.type, thinking: typeof block.thinking === "string" ? block.thinking : "", [key]: block[key] };
  }
  return { type: block.type, [key]: block[key] };
}

// Store the positions of all signed blocks or none, including redactions and empty text.
function collectBlocks(content, textOnly) {
  const blocks = [];
  let skipped = 0;
  for (const [index, part] of content.entries()) {
    if (!isClaudeThinkingBlock(part)) continue;
    if (textOnly) {
      if (part.type === CLAUDE_BLOCK.THINKING && typeof part.thinking === "string" && part.thinking.trim()) {
        blocks.push({ index: index - skipped, block: { type: part.type, thinking: part.thinking } });
      } else skipped++;
      continue;
    }
    const block = replayableBlock(part);
    if (!block) return null;
    blocks.push({ index, block });
  }
  if (!blocks.length || blocks.at(-1).index === content.length - skipped - 1 || JSON.stringify(blocks).length > MAX_FRAME_CHARS) return null;
  return blocks;
}

function toolIds(content) {
  return content.filter(b => b?.type === CLAUDE_BLOCK.TOOL_USE).map(b => b.id);
}

// Bind a turn to the complete ordered set of tool IDs, without duplicating parallel tool data.
function turnId(binding, ids) {
  const owner = bindingKey(binding);
  if (!owner || !Array.isArray(ids) || new Set(ids).size !== ids.length || !ids.every(id => typeof id === "string" && id)) return null;
  if (binding.owner) return binding.prefix ? [owner, binding.prefix, ids] : null;
  return ids.length ? [owner, ids] : null;
}

// Ignore transient cache breakpoints, but bind the exact visible content, tools and results.
function advance(prefix, role, content) {
  const parts = typeof content === "string" ? [{ type: CLAUDE_BLOCK.TEXT, text: content }] : content;
  if (!prefix || !Array.isArray(parts) || parts.some(block => !block || typeof block !== "object")) return null;
  const visible = parts.filter(b => !isClaudeThinkingBlock(b))
    .map(({ cache_control, ...block }) => {
      if (block.type === CLAUDE_BLOCK.TOOL_USE) return [block.type, block.id, block.name, block.input];
      return block.type === CLAUDE_BLOCK.TEXT ? [block.type, block.text] : block;
    });
  return digest([prefix, role, visible]);
}

export function storeClaudeThinking({ content, ...binding }, storeBlocks = true) {
  const owner = bindingKey(binding);
  if (!owner || !Array.isArray(content) || content.length > MAX_THINKING_ITEMS) return false;
  const textOnly = binding.policy?.textOnly;
  const changes = textOnly ? [] : issuerChanges(content.map(signedValue), { owner });
  if (!changes) return false;
  const blocks = storeBlocks && collectBlocks(content, textOnly);
  if (binding.owner) binding.prefix = advance(binding.prefix, ROLE.ASSISTANT, content);
  const ids = toolIds(content);
  const id = turnId(binding, ids);
  if (blocks && id) {
    changes.push({ kind: TURN, id, value: { blocks, tools: content.flatMap((block, i) => block?.type === CLAUDE_BLOCK.TOOL_USE ? [i] : []) } });
  } else if (id && readThinking(TURN, id)) changes.push({ kind: TURN, id, value: null });
  return writeThinking(changes) && !!blocks && !!id;
}

export function restoreClaudeThinking({ toolUseIds, ...binding }) {
  const saved = readThinking(TURN, turnId(binding, toolUseIds));
  if (!saved?.blocks || !saved.tools) return null;
  return toolUseIds.map((toolUseId, i) => ({ toolUseId, blocks: saved.blocks
    .filter(({ index }) => index > (saved.tools[i - 1] ?? -1) && index < saved.tools[i]).map(entry => entry.block) }));
}

export function claudeSignatureMatch(signature, binding) {
  if (!isSignature(signature)) return null;
  return binding?.allowHistory === false ? false : issuerMatches(signature, { owner: bindingKey(binding) });
}

export function prepareClaudeTurns(body, binding) {
  if (!binding?.capture || !Array.isArray(body.messages)) return;
  let prefix = historySeed(binding, body);
  binding.restored = new Map();
  const textOnly = binding.policy.textOnly;
  const active = binding.replay && body.thinking?.type !== "disabled" && (!textOnly || body.tools?.length);
  body.messages = body.messages.map((msg, messageIndex) => {
    prefix = advance(prefix, msg.role, msg.content);
    if (!active || !prefix || msg.role !== ROLE.ASSISTANT) return msg;
    const parts = typeof msg.content === "string" ? [{ type: CLAUDE_BLOCK.TEXT, text: msg.content }] : msg.content;
    const ids = toolIds(parts);
    const id = turnId({ ...binding, prefix }, ids);
    const saved = readThinking(TURN, id);
    if (!saved?.blocks?.length) return msg;
    if (textOnly && parts.some(b => isClaudeThinkingBlock(b) && b.thinking?.trim?.())) return msg;
    const content = parts.filter(b => !isClaudeThinkingBlock(b));
    const supplied = parts.filter(b => signedValue(b));
    if (supplied.some(b => !saved.blocks.some(entry => signedValue(entry.block) === signedValue(b)))) return msg;
    for (const { index, block } of saved.blocks) {
      if (index > content.length || (!textOnly && !issuerMatches(signedValue(block), binding))) return msg;
      content.splice(index, 0, block);
    }
    if (supplied.length === saved.blocks.length && saved.blocks.every(({ index, block }) => signedValue(parts[index]) === signedValue(block))) return msg;
    binding.restored.set(messageIndex, { id, blocks: saved.blocks.map(entry => entry.block) });
    return { ...msg, content };
  });
  binding.prefix = prefix;
}

export function captureClaudeThinking(response, binding, storeBlocks = true) {
  const blocks = [];
  let stop;
  return observeThinking(response, (ev, json, type) => {
    if (ev.error || ev.done) return false;
    if (type === CLAUDE_EVENT.CONTENT_BLOCK_START || type === CLAUDE_EVENT.CONTENT_BLOCK_DELTA) {
      if (!Number.isSafeInteger(ev.index) || ev.index < 0 || ev.index >= MAX_THINKING_ITEMS) return false;
      if (type === CLAUDE_EVENT.CONTENT_BLOCK_START) blocks[ev.index] = { ...ev.content_block };
      else {
        const block = blocks[ev.index], delta = ev.delta;
        if (!block || !delta) return false;
        if (delta.type === CLAUDE_DELTA.THINKING) block.thinking = (block.thinking || "") + delta.thinking;
        if (delta.type === CLAUDE_DELTA.SIGNATURE) block[SIGNATURE] = (block[SIGNATURE] || "") + delta[SIGNATURE];
        if (delta.type === CLAUDE_DELTA.TEXT) block.text = (block.text || "") + delta.text;
        if (delta.type === CLAUDE_DELTA.INPUT_JSON) block.partial = (block.partial || "") + delta.partial_json;
      }
    }
    if (type === CLAUDE_EVENT.MESSAGE_DELTA) stop = ev.delta?.stop_reason;
    if (!json && type !== CLAUDE_EVENT.MESSAGE_STOP) return;
    const reason = ev.stop_reason || stop;
    if (reason && reason !== CLAUDE_STOP.END_TURN && reason !== CLAUDE_STOP.TOOL_USE && reason !== CLAUDE_STOP.STOP_SEQUENCE) return false;
    for (const block of blocks) {
      if (!block) return false;
      if (block.partial) { block.input = JSON.parse(block.partial); delete block.partial; }
    }
    storeClaudeThinking({ ...binding, content: json ? ev.content : blocks }, storeBlocks);
    return false;
  });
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
  const rejectedIndex = /messages\.(\d+)\.content/.exec(errorText)?.[1];
  const changes = [];
  const messages = body.messages.map((msg, messageIndex) => {
    if (rejectedIndex != null && Number(rejectedIndex) !== messageIndex) return msg;
    if (msg?.role !== ROLE.ASSISTANT || !Array.isArray(msg.content)) return msg;
    const restored = binding.restored?.get(messageIndex);
    const id = binding.owner ? restored?.id : turnId(binding, toolIds(msg.content));
    const stored = restored?.blocks || readThinking(TURN, id)?.blocks?.map(entry => entry.block);
    if (!stored) return msg;
    const content = msg.content.filter(block => !signedValue(block) || !stored.some(b => signedValue(b) === signedValue(block)));
    if (content.length === msg.content.length) return msg;
    changes.push({ kind: TURN, id, value: null });
    return { ...msg, content };
  });
  if (!changes.length) return null;
  writeThinking(changes);
  return { ...body, messages };
}
