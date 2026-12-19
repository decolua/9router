// Claude helper functions for translator
import { DEFAULT_THINKING_CLAUDE_SIGNATURE } from "../../config/defaultThinkingSignature.js";
import { ROLE, CLAUDE_BLOCK } from "../schema/index.js";
import { adjustMaxTokens } from "./maxTokens.js";
import { applyCloaking } from "../../utils/claudeCloaking.js";
import { resolveSessionId } from "../../utils/sessionManager.js";
import { isValidClaudeSignature } from "../../utils/claudeSignature.js";
import { restoreClaudeThinking, isKnownClaudeSignature } from "../../services/claudeThinkingStore.js";
import { PROVIDERS } from "../../providers/index.js";
import { getCapabilitiesForModel } from "../../providers/capabilities.js";
import { isDeepSeekModel } from "../../providers/models/helpers.js";
import { DEFAULT_MAX_TOKENS } from "../../config/runtimeConfig.js";

const CACHE_CONTROL_5M = { type: "ephemeral" };
const CACHE_CONTROL_1H = { type: "ephemeral", ttl: "1h" };

// Anthropic rejects a tool carrying BOTH defer_loading:true and cache_control
// ("Tools defer_loading cannot use prompt caching", #3567). MCP clients put
// deferred tools at the tail, which is exactly where the cache anchor lands.
// Anchor on the last tool that CAN be cached instead of dropping caching.
export function lastCacheableToolIndex(tools) {
  if (!Array.isArray(tools)) return -1;
  for (let i = tools.length - 1; i >= 0; i--) {
    if (tools[i]?.defer_loading !== true) return i;
  }
  return -1;
}

// Check if message has valid non-empty content
// A block type outside this list makes the whole message count as empty and be
// dropped by prepareClaudeRequest — so anything the caller can legitimately
// send alone must be listed. container_upload (Files API) is one of those:
// a user turn whose only block is a file reference is valid Anthropic input
// (#4316), and dropping it forwarded `messages: []` to the provider.
const CONTENTFUL_BLOCKS = new Set([
  CLAUDE_BLOCK.TOOL_USE,
  CLAUDE_BLOCK.TOOL_RESULT,
  CLAUDE_BLOCK.IMAGE,
  CLAUDE_BLOCK.DOCUMENT,
  CLAUDE_BLOCK.CONTAINER_UPLOAD,
]);

function isContentfulBlock(block) {
  if (!block) return false;
  if (block.type === CLAUDE_BLOCK.TEXT) return !!block.text?.trim();
  return CONTENTFUL_BLOCKS.has(block.type);
}

export function hasValidContent(msg) {
  if (typeof msg.content === "string" && msg.content.trim()) return true;
  if (msg.content && typeof msg.content === "object" && !Array.isArray(msg.content)) {
    return isContentfulBlock(msg.content);
  }
  if (Array.isArray(msg.content)) {
    return msg.content.some(isContentfulBlock);
  }
  return false;
}
// Content may arrive as a single content block object (spec allows string | array;
// some clients send the bare object). Wrap it as a one-block array and strip any
// client-placed cache_control: a bare-object marker must never survive
// normalization, on any path, guard or no guard.
function normalizeMessageContent(msg) {
  const c = msg?.content;
  if (c && typeof c === "object" && !Array.isArray(c)) {
    delete c.cache_control;
    msg.content = [c];
  }
  return msg;
}

// Total blocks carrying cache_control across system, tools, and messages — the
// upstream Messages API allows at most 4 markers per request.
function countCacheControlBlocks(body) {
  let n = 0;
  if (Array.isArray(body?.system)) for (const b of body.system) if (b?.cache_control) n++;
  if (Array.isArray(body?.tools)) for (const t of body.tools) if (t?.cache_control) n++;
  if (Array.isArray(body?.messages)) {
    for (const m of body.messages) {
      if (Array.isArray(m?.content)) {
        for (const b of m.content) if (b?.cache_control) n++;
      } else if (m?.content && typeof m.content === "object" && m.content.cache_control) n++;
    }
  }
  return n;
}
// Trim every marker past the 4-marker budget. The head anchors (last system
// block, last cacheable tool) are held; the remaining slots go to the tail-most
// of the other markers in document order. A plain "keep the last 4 in document
// order" rule would drop the head anchors first — they lead document order, yet
// they are exactly what re-anchoring exists to pin.
function capCacheControlBlocks(body) {
  const isHead = (b) => {
    const sys = Array.isArray(body?.system) ? body.system : [];
    if (sys.length && sys[sys.length - 1] === b) return true;
    const tools = Array.isArray(body?.tools) ? body.tools : [];
    const lastTool = lastCacheableToolIndex(tools);
    return lastTool >= 0 && tools[lastTool] === b;
  };
  const marked = [];
  if (Array.isArray(body?.system)) for (const b of body.system) if (b?.cache_control) marked.push(b);
  if (Array.isArray(body?.tools)) for (const t of body.tools) if (t?.cache_control) marked.push(t);
  if (Array.isArray(body?.messages)) {
    for (const m of body.messages) {
      if (Array.isArray(m?.content)) for (const b of m.content) if (b?.cache_control) marked.push(b);
    }
  }
  const head = marked.filter(isHead);
  const rest = marked.filter(b => !isHead(b));
  const keep = Math.max(0, 4 - head.length);
  for (const b of rest.slice(0, Math.max(0, rest.length - keep))) delete b.cache_control;
}

function extractOrphanToolText(content) {
  if (typeof content === "string") return content;
  const blocks = Array.isArray(content) ? content : [content];
  return blocks
    .flatMap((block) => {
      if (typeof block === "string") return [block];
      return block?.type === CLAUDE_BLOCK.TEXT && typeof block.text === "string" ? [block.text] : [];
    })
    .join("\n");
}

// Fix tool_use/tool_result ordering for Claude API
// 1. Assistant message with tool_use: remove text AFTER tool_use (Claude doesn't allow)
// 2. Merge consecutive same-role messages
// 3. Reconcile tool_result blocks against the immediately previous tool_use message
export function fixToolUseOrdering(messages) {
  if (messages.length === 0) return messages;

  // Pass 1: Fix assistant messages with tool_use - remove text after tool_use
  for (const msg of messages) {
    if (msg.role === ROLE.ASSISTANT && Array.isArray(msg.content)) {
      const hasToolUse = msg.content.some(b => b.type === CLAUDE_BLOCK.TOOL_USE);
      if (hasToolUse) {
        // Keep only: thinking blocks + tool_use blocks (remove text blocks after tool_use)
        const newContent = [];
        let foundToolUse = false;

        for (const block of msg.content) {
          if (block.type === CLAUDE_BLOCK.TOOL_USE) {
            foundToolUse = true;
            newContent.push(block);
          } else if (block.type === CLAUDE_BLOCK.THINKING || block.type === CLAUDE_BLOCK.REDACTED_THINKING) {
            newContent.push(block);
          } else if (!foundToolUse) {
            // Keep text blocks BEFORE tool_use
            newContent.push(block);
          }
          // Skip text blocks AFTER tool_use
        }

        msg.content = newContent;
      }
    }
  }

  // Pass 2: Merge consecutive same-role messages
  const merged = [];

  for (const msg of messages) {
    const last = merged[merged.length - 1];

    if (last && last.role === msg.role) {
      // Merge content arrays
      const lastContent = Array.isArray(last.content) ? last.content : [{ type: CLAUDE_BLOCK.TEXT, text: last.content }];
      const msgContent = Array.isArray(msg.content) ? msg.content : [{ type: CLAUDE_BLOCK.TEXT, text: msg.content }];

      // Put tool_result first, then other content
      const toolResults = [...lastContent.filter(b => b.type === CLAUDE_BLOCK.TOOL_RESULT), ...msgContent.filter(b => b.type === CLAUDE_BLOCK.TOOL_RESULT)];
      const otherContent = [...lastContent.filter(b => b.type !== CLAUDE_BLOCK.TOOL_RESULT), ...msgContent.filter(b => b.type !== CLAUDE_BLOCK.TOOL_RESULT)];

      last.content = [...toolResults, ...otherContent];
    } else {
      // Ensure content is array
      const content = Array.isArray(msg.content) ? msg.content : [{ type: CLAUDE_BLOCK.TEXT, text: msg.content }];
      merged.push({ role: msg.role, content: [...content] });
    }
  }

  // Claude accepts tool_result only for a tool_use in the immediately previous
  // assistant message. Compacted cross-model history can retain an output after
  // dropping its call; keep that output as user text instead of sending an
  // invalid structured reference or discarding useful context.
  for (let i = 0; i < merged.length; i++) {
    const msg = merged[i];
    if (msg.role !== ROLE.USER || !Array.isArray(msg.content)) continue;

    const previous = merged[i - 1];
    const validIds = new Set(
      previous?.role === ROLE.ASSISTANT && Array.isArray(previous.content)
        ? previous.content
          .filter((block) => block.type === CLAUDE_BLOCK.TOOL_USE && block.id)
          .map((block) => block.id)
        : []
    );
    const pairedById = new Map();
    const otherContent = [];

    for (const block of msg.content) {
      if (block.type !== CLAUDE_BLOCK.TOOL_RESULT) {
        otherContent.push(block);
        continue;
      }
      if (validIds.has(block.tool_use_id) && !pairedById.has(block.tool_use_id)) {
        pairedById.set(block.tool_use_id, block);
        continue;
      }

      const text = extractOrphanToolText(block.content);
      otherContent.push({
        type: CLAUDE_BLOCK.TEXT,
        text: `[Unpaired tool result ${block.tool_use_id || "unknown"}]${text ? `\n${text}` : ""}`,
      });
    }

    const pairedResults = [...validIds].map((id) =>
      pairedById.get(id) || { type: CLAUDE_BLOCK.TOOL_RESULT, tool_use_id: id, content: "" }
    );
    msg.content = [...pairedResults, ...otherContent];
  }

  return merged;
}

// Haiku 3.x/4.x reject thinking.type "adaptive" + output_config.effort; Haiku 5+ accepts
// ONLY adaptive (#5183). Version may follow "haiku" (haiku-4-5, haiku-4.5) or precede it
// (claude-4.5-haiku, claude-3-5-haiku). Unversioned "haiku" keeps the old, safe downgrade.
function isAdaptiveThinkingUnsupported(model = "") {
  if (!/haiku/i.test(model)) return false;
  const m = String(model).match(/haiku[-._]?(\d+)|(?<![\d.])(\d+)(?:[-._]\d+)?[-._]?haiku/i);
  return m ? Number(m[1] || m[2]) < 5 : true;
}

function handlesThinkingBlocks(provider) {
  return provider === "claude" || provider?.startsWith("anthropic-compatible") || provider === "deepseek";
}

// Keep a signature Anthropic issued through this gateway whatever its format; otherwise fall back
// to the format check. A dropped one is warned once per prefix so a new format is noticed.
const warnedSignaturePrefixes = new Set();
const SIGNATURE_WARN_PREFIX_LEN = 4;
const MAX_WARNED_SIGNATURE_PREFIXES = 100;

function isKeepableClaudeSignature(signature, provider, model) {
  if (isKnownClaudeSignature({ signature, provider, model })) return true;
  if (isValidClaudeSignature(signature)) return true;
  const prefix = typeof signature === "string" ? signature.trim().slice(0, SIGNATURE_WARN_PREFIX_LEN) : "";
  if (prefix && !warnedSignaturePrefixes.has(prefix) && warnedSignaturePrefixes.size < MAX_WARNED_SIGNATURE_PREFIXES) {
    warnedSignaturePrefixes.add(prefix);
    console.warn(`[THINKING] ${provider}/${model}: dropped thinking with unrecognized signature (prefix "${prefix}")`);
  }
  return false;
}

// Splice stored signed thinking back in front of the tool_use it preceded. Only when thinking
// is on: replaying thinking into a thinking-off request is not something Claude emitted.
function restoreSignedThinking(msg, body, provider, connectionId) {
  const type = body.thinking?.type;
  if (type !== "enabled" && type !== "adaptive") return false;
  const toolUseIds = msg.content.filter((b) => b.type === CLAUDE_BLOCK.TOOL_USE).map((b) => b.id);
  const segments = restoreClaudeThinking({ toolUseIds, provider, model: body.model, connectionId });
  if (!segments) return false;
  let restored = false;
  let cursor = 0;
  for (const { toolUseId, blocks } of segments) {
    const owner = msg.content.findIndex((b, i) => i >= cursor && b.type === CLAUDE_BLOCK.TOOL_USE && b.id === toolUseId);
    if (owner < 0) continue;
    msg.content.splice(cursor, 0, ...blocks);
    cursor = owner + blocks.length + 1;
    restored = restored || blocks.length > 0;
  }
  return restored;
}

function buildThinkingPlaceholder(provider, unsigned = false) {
  const block = {
    type: CLAUDE_BLOCK.THINKING,
    thinking: ".",
  };

  // DeepSeek's Anthropic-compatible endpoint requires a thinking block in
  // thinking mode, but it does not need Anthropic's signed-thinking fallback.
  // The same applies to DeepSeek models served through other providers'
  // Claude transports (opencode-go /messages).
  if (provider !== "deepseek" && !unsigned) {
    block.signature = DEFAULT_THINKING_CLAUDE_SIGNATURE;
  }

  return block;
}

// Anthropic validates server_tool_use ids against this pattern and rejects the
// whole request with a 400 when one does not match. A combo that falls back to a
// provider with its own built-in tools (z.ai/glm emits OpenAI-style `call_` ids for
// its analyze_image tool) leaves such blocks in the history, so every later Claude
// turn carries a poisoned id.
const CLAUDE_SERVER_TOOL_USE_ID = /^srvtoolu_[a-zA-Z0-9_]+$/;

function hasForeignServerToolUseId(block) {
  return block?.type === CLAUDE_BLOCK.SERVER_TOOL_USE
    && !CLAUDE_SERVER_TOOL_USE_ID.test(String(block.id ?? ""));
}

// Normalize a native Claude passthrough body to match Anthropic Messages API spec.
// Newer Cowork/Claude Code clients emit beta-only shapes that OAuth endpoints reject:
// 1. thinking.type "adaptive" → unsupported on Haiku
// 2. output_config.effort → unsupported on Haiku
// 3. bare content-block objects (content: {block} instead of [{block}]) → wrapped first
// 4. role "system" messages (mid-conversation-system beta) → only top-level system is allowed
// 5. server_tool_use blocks carrying a foreign (non-srvtoolu_) id → rejected outright
const MID_CONVERSATION_SYSTEM_MODEL = /^claude-(opus|fable|sonnet-5-5|haiku-5-5)/;

// Newer Claude models accept role:"system" turns behind the
// mid-conversation-system beta. Keeping them preserves operator-level
// authority; folding them into a user turn changes their meaning. Only keep
// them when the shape is one Anthropic accepts: a top-level system prompt,
// tools, the model capability, and at least one real user turn before the
// first system message.
export function shouldUseMidConversationSystem(body, model = "") {
  const hasSystem = typeof body?.system === "string"
    ? body.system.trim().length > 0
    : Array.isArray(body?.system) && body.system.length > 0;
  const hasTools = Array.isArray(body?.tools) && body.tools.length > 0;
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const firstSystem = messages.findIndex((message) => message?.role === ROLE.SYSTEM);
  const hasUserBefore = firstSystem > 0 && messages
    .slice(0, firstSystem)
    .some((message) => message?.role === ROLE.USER);
  return hasSystem && hasTools && hasUserBefore && MID_CONVERSATION_SYSTEM_MODEL.test(String(model));
}

export function normalizeClaudePassthrough(body, model = "", provider = null) {
  const keepSystemRole = provider === "claude" && shouldUseMidConversationSystem(body, model);
  if (!body || typeof body !== "object") return body;

  // 1. Downgrade adaptive thinking for models that don't support it
  if (body.thinking?.type === "adaptive" && isAdaptiveThinkingUnsupported(model)) {
    body.thinking = { type: "enabled", budget_tokens: 10000 };
  }

  // 2. Strip effort param for models that don't support it (keep other output_config fields)
  if (isAdaptiveThinkingUnsupported(model) && body.output_config?.effort != null) {
    delete body.output_config.effort;
    if (Object.keys(body.output_config).length === 0) delete body.output_config;
  }

  const originalLastRole = Array.isArray(body.messages) ? body.messages[body.messages.length - 1]?.role : undefined;

  // 3. Wrap bare content-block objects as one-element arrays before folding.
  // Some clients send content: {block} instead of content: [{block}]; the
  // mid-conversation-system fold below assumes the array shape, so it must
  // run first — a bare-object neighbor would otherwise be zeroed to [].
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) normalizeMessageContent(msg);
  }

  // 4. Fold mid-conversation system messages into the neighbouring turn.
  // Hoisting them into body.system would insert volatile content (token counters,
  // reminders) ahead of the whole conversation and invalidate the prefix cache on
  // every request. Folding in place keeps the cached prefix stable. Models that
  // accept the mid-conversation-system beta keep the role intact instead.
  if (Array.isArray(body.messages) && !keepSystemRole) {
    const messages = [];
    for (const msg of body.messages) {
      if (msg.role !== ROLE.SYSTEM) {
        messages.push(msg);
        continue;
      }
      const text = typeof msg.content === "string"
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content.map(b => (typeof b === "string" ? b : b?.text || "")).join("\n")
          : "";
      if (!text.trim()) continue;

      // Copy-on-write: the caller's body is reused across account-fallback
      // attempts, so folding must never mutate the original message.
      const block = { type: CLAUDE_BLOCK.TEXT, text };
      const prev = messages[messages.length - 1];
      if (prev?.role === ROLE.USER) {
        const content = typeof prev.content === "string"
          ? [{ type: CLAUDE_BLOCK.TEXT, text: prev.content }]
          : Array.isArray(prev.content) ? [...prev.content] : [];
        messages[messages.length - 1] = { ...prev, content: [...content, block] };
        continue;
      }
      messages.push({ role: ROLE.USER, content: [block] });
    }
    body.messages = messages;
  }

  // 5. Drop thinking blocks whose signature is not Claude's (combo mixes models,
  // so foreign signatures leak into history and Anthropic rejects them).
  const thinkingEnabled = body.thinking?.type === "enabled";
  const droppedServerToolUseIds = new Set();
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (msg.role !== ROLE.ASSISTANT || !Array.isArray(msg.content)) continue;
      let hasToolUse = false;
      let hasKeptThinking = false;
      const kept = [];
      for (const block of msg.content) {
        if (block.type === CLAUDE_BLOCK.THINKING || block.type === CLAUDE_BLOCK.REDACTED_THINKING) {
          if (isKeepableClaudeSignature(block.signature, provider, model)) {
            hasKeptThinking = true;
            kept.push(block);
          }
          continue;
        }
        if (hasForeignServerToolUseId(block)) {
          if (block.id != null) droppedServerToolUseIds.add(String(block.id));
          continue;
        }
        if (block.type === CLAUDE_BLOCK.TOOL_USE) hasToolUse = true;
        kept.push(block);
      }
      msg.content = kept;
      if (thinkingEnabled && !hasKeptThinking && hasToolUse) {
        msg.content.unshift(buildThinkingPlaceholder("claude"));
      }
    }
  }

  // A dropped server_tool_use leaves its result behind; Anthropic rejects a
  // tool_result that references an id no block declares, so both halves must go.
  if (droppedServerToolUseIds.size > 0 && Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (!Array.isArray(msg.content)) continue;
      const kept = msg.content.filter(block => !(
        (block?.type === CLAUDE_BLOCK.TOOL_RESULT || block?.type === CLAUDE_BLOCK.WEB_SEARCH_TOOL_RESULT)
        && droppedServerToolUseIds.has(String(block.tool_use_id ?? ""))
      ));
      if (kept.length !== msg.content.length) {
        msg.content = kept;
      }
    }
  }

  // 6. Drop empty text blocks and any message left with no content at all.
  // Anthropic rejects `messages.N.content` blocks with empty text (400
  // "text content blocks must be non-empty"); a message whose blocks were all
  // stripped above must be dropped, not padded with an empty placeholder.
  // The same applies to thinking blocks: Anthropic rejects a block with no visible
  // text (400 "each thinking block must contain non-whitespace thinking"), and such
  // a block rides along in the client's replayed history on every later turn.
  // Exception: real Anthropic accepts an empty-text thinking block whose signature is genuine.
  const keepSignedEmptyThinking = provider === "claude" || provider === "anthropic";
  if (Array.isArray(body.messages)) {
    body.messages = body.messages.filter(msg => {
      if (typeof msg.content === "string") return msg.content.trim().length > 0;
      if (!Array.isArray(msg.content)) return true;
      msg.content = msg.content.filter(block =>
        !(block?.type === CLAUDE_BLOCK.TEXT && !String(block.text ?? "").trim())
        && !(block?.type === CLAUDE_BLOCK.THINKING && !String(block.thinking ?? "").trim()
          && !(keepSignedEmptyThinking && isKeepableClaudeSignature(block.signature, provider, model))));
      return msg.content.length > 0;
    });
    body.messages = ensureTrailingUserTurn(body.messages, originalLastRole);
  }

  return body;
}

// Newer Claude models reject a body that ends on an assistant turn ("does not
// support assistant message prefill"). Cleanup passes delete messages left empty,
// so a trailing user turn that was empty (or held only dropped blocks) silently
// turns the previous assistant turn into the last one. Restore a user turn only
// when the client did not itself end on assistant (real prefill is its choice).
const TRAILING_USER_PLACEHOLDER = "Continue.";

export function ensureTrailingUserTurn(messages, originalLastRole) {
  if (!Array.isArray(messages) || originalLastRole === ROLE.ASSISTANT) return messages;
  if (messages[messages.length - 1]?.role !== ROLE.ASSISTANT) return messages;
  return [...messages, { role: ROLE.USER, content: [{ type: CLAUDE_BLOCK.TEXT, text: TRAILING_USER_PLACEHOLDER }] }];
}

// Put a 5m breakpoint on the last cache-eligible block of a message.
// thinking/redacted_thinking blocks do not accept cache_control.
function markLastCacheableBlock(msg) {
  if (!Array.isArray(msg?.content)) return false;
  for (let i = msg.content.length - 1; i >= 0; i--) {
    const block = msg.content[i];
    if (typeof block !== "object" || block === null) continue;
    if (block.type === CLAUDE_BLOCK.THINKING || block.type === CLAUDE_BLOCK.REDACTED_THINKING) continue;
    block.cache_control = { ...CACHE_CONTROL_5M };
    return true;
  }
  return false;
}

// In an agent's tool loop, a request ends with the results of the last
// assistant turn's tool calls -- after that turn's breakpoint. They go at the
// full input price, and the next request (which appends to them) writes them
// into the cache. When the 4-marker budget has room, a 5m breakpoint on that
// final user turn caches them now, and the next request reads them.
function markFinalToolResults(body) {
  const messages = body?.messages;
  const last = Array.isArray(messages) ? messages[messages.length - 1] : null;
  if (last?.role !== ROLE.USER || !Array.isArray(last.content)) return false;
  if (!last.content.some((block) => block?.type === CLAUDE_BLOCK.TOOL_RESULT)) return false;
  if (last.content.some((block) => block?.cache_control)) return false;
  if (countCacheControlBlocks(body) >= 4) return false;
  return markLastCacheableBlock(last);
}

// Re-anchor cache breakpoints on a Claude passthrough body (same policy as
// prepareClaudeRequest): last tool + last system block at 1h, last assistant at 5m.
// The client's own markers point at pre-normalization offsets, so they are dropped.
// Must run LAST, after every step that can reshape system/tools/messages
// (normalize, tool dedupe, token savers) — otherwise the anchor drifts off the tail.
export function anchorClaudeCache(body) {
  if (!body || typeof body !== "object") return body;
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) normalizeMessageContent(msg);
  }
  // Invalid markers first, whatever the budget: Anthropic rejects a tool that
  // carries BOTH defer_loading and cache_control (#3567). The re-anchor path
  // below strips them anyway; the over-budget early return used to forward
  // them untouched.
  if (Array.isArray(body.tools)) {
    for (const t of body.tools) {
      if (t?.defer_loading === true) delete t.cache_control;
    }
  }

  // Head anchors first, before any budget guard: the 1h TTL on system/tools is
  // the point of re-anchoring, and skipping it because the client spent its
  // budget would silently downgrade a cache hit to the 5m default.
  if (Array.isArray(body.system)) {
    const last = body.system.length - 1;
    body.system.forEach((block, i) => {
      if (typeof block !== "object" || block === null) return;
      if (i === last) block.cache_control = { ...CACHE_CONTROL_1H };
      else delete block.cache_control;
    });
  }

  if (Array.isArray(body.tools)) {
    const last = lastCacheableToolIndex(body.tools);
    body.tools.forEach((tool, i) => {
      if (i === last) tool.cache_control = { ...CACHE_CONTROL_1H };
      else delete tool.cache_control;
    });
  }

  // Budget guard AFTER the head anchors: with the last system block and last
  // tool pinned, at most 2 slots remain. At >= 4 markers the client has spent
  // the rest of the budget and every remaining marker is itself a valid
  // breakpoint — re-anchoring the tail could only exceed 4, so trim instead.
  if (countCacheControlBlocks(body) >= 4) {
    capCacheControlBlocks(body);
    return body;
  }

  if (Array.isArray(body.messages)) {
    let anchored = null;
    for (let i = body.messages.length - 1; i >= 0; i--) {
      const msg = body.messages[i];
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content) delete block.cache_control;

      // Prefer the last assistant turn: it ends a completed exchange, so the
      // prefix up to it stays byte-stable across the following requests.
      if (anchored || msg.role !== ROLE.ASSISTANT) continue;
      anchored = markLastCacheableBlock(msg);
    }

    // First turn of a conversation has no assistant yet — anchor the final
    // message instead, so the opening prompt is cached rather than paid twice.
    if (!anchored) {
      for (let i = body.messages.length - 1; i >= 0 && !anchored; i--) {
        anchored = markLastCacheableBlock(body.messages[i]);
      }
    }

    // ...and a tool loop's final tool results, so the next step reads them.
    markFinalToolResults(body);
  }

  return body;
}

// Prepare request for Claude format endpoints
// - Cleanup cache_control
// - Filter empty messages
// - Add thinking block for Anthropic endpoint (provider === "claude")
// - Fix tool_use/tool_result ordering
// - Apply cloaking (billing header + fake user ID) for OAuth tokens
export function hoistToolResultImages(body) {
  if (!Array.isArray(body?.messages)) return body;
  let touched = false;
  const messages = body.messages.map((msg) => {
    if (msg?.role !== ROLE.USER || !Array.isArray(msg.content)) return msg;
    const hoisted = [];
    const content = msg.content.map((block) => {
      if (block?.type !== CLAUDE_BLOCK.TOOL_RESULT || !Array.isArray(block.content)) return block;
      const images = block.content.filter((c) => c?.type === CLAUDE_BLOCK.IMAGE);
      if (!images.length) return block;
      const rest = block.content.filter((c) => c?.type !== CLAUDE_BLOCK.IMAGE);
      hoisted.push({ type: CLAUDE_BLOCK.TEXT, text: `[Image from tool result ${block.tool_use_id}]` }, ...images);
      return { ...block, content: rest.length ? rest : [{ type: CLAUDE_BLOCK.TEXT, text: "(image attached below)" }] };
    });
    if (!hoisted.length) return msg;
    touched = true;
    // tool_result blocks must lead a user message; the hoisted image follows them.
    return { ...msg, content: [...content, ...hoisted] };
  });
  return touched ? { ...body, messages } : body;
}

export function prepareClaudeRequest(body, provider = null, apiKey = null, connectionId = null, rawHeaders = null, sessionId = null) {
  // Older MiniMax models reject output_config, while M4 accepts output_config.effort.
  if (PROVIDERS[provider]?.quirks?.dropOutputConfig && body.model !== "MiniMax-M4") {
    delete body.output_config;
  }

  // Claude Code puts a `context_management` block (context-editing strategy) in
  // every request; only Anthropic accepts it — gateways fronting other engines
  // answer 400 "context_management: Extra inputs are not permitted". Same-format
  // claude→claude requests skip body rebuilding in the translator, so the field
  // rides through to every non-Anthropic provider on the Claude transport.
  const isAnthropicServing = provider === "claude" || provider?.startsWith?.("anthropic-compatible-");
  if (!isAnthropicServing) {
    delete body.context_management;
  }

  // Models whose API rejects thinking "disabled" and forced tool use with a 400
  // (Sonnet 5.5). Runs on every Claude-bound body, so OpenAI clients, native
  // passthrough and the provider-level "off" override are all covered.
  const modelCaps = getCapabilitiesForModel(provider, body.model);
  if (modelCaps.thinkingOffType && body.thinking?.type === "disabled") {
    body.thinking = { type: modelCaps.thinkingOffType };
    // between_tools only accepts effort up to high.
    const effort = body.output_config?.effort;
    if (effort === "xhigh" || effort === "max") body.output_config.effort = "high";
  }
  if (modelCaps.forcedToolChoice === false && (body.tool_choice?.type === "any" || body.tool_choice?.type === "tool")) {
    const { disable_parallel_tool_use } = body.tool_choice;
    body.tool_choice = { type: "auto", ...(disable_parallel_tool_use !== undefined ? { disable_parallel_tool_use } : {}) };
  }

  // Clamp max_tokens to the model's real output ceiling. Models whose caps
  // declare a higher maxOutput (e.g. Opus 4.8 / Sonnet 4.6 = 128000) are allowed
  // up to it, so max-effort thinking gets full budget; others fall back to the
  // conservative 64000 default.
  if (body.max_tokens) {
    const ceiling = modelCaps.maxOutput || DEFAULT_MAX_TOKENS;
    if (body.max_tokens > ceiling) body.max_tokens = ceiling;

    // Reconcile against thinking budget. applyThinking (thinkingUnified.js) runs
    // AFTER adjustMaxTokens capped max_tokens, and the claude-budget format maps
    // max effort → budget_tokens 128000 — larger than the clamped max_tokens.
    // Anthropic requires max_tokens strictly greater than budget_tokens (else 400).
    // Prefer raising max_tokens to preserve the requested thinking depth; if the
    // budget alone meets/exceeds the ceiling, cap output and shrink the budget so
    // some tokens remain for the answer.
    if (body.thinking?.type === "enabled" && body.thinking.budget_tokens && body.thinking.budget_tokens >= body.max_tokens) {
      body.max_tokens = Math.min(body.thinking.budget_tokens + 1024, ceiling);
      if (body.thinking.budget_tokens >= body.max_tokens) {
        body.thinking.budget_tokens = Math.max(1024, body.max_tokens - 1024);
      }
    }
  }

  // 1. System: remove all cache_control, add only to last block with ttl 1h
  if (body.system && Array.isArray(body.system)) {
    body.system = body.system.map((block, i) => {
      const { cache_control, ...rest } = block;
      if (i === body.system.length - 1) {
        return { ...rest, cache_control: { type: "ephemeral", ttl: "1h" } };
      }
      return rest;
    });
  }

  // 2. Messages: process in optimized passes
  if (body.messages && Array.isArray(body.messages)) {
    const len = body.messages.length;
    const originalLastRole = body.messages[len - 1]?.role;
    let filtered = [];

    // Pass 1: remove cache_control + filter empty messages
    for (let i = 0; i < len; i++) {
      const msg = body.messages[i];
      normalizeMessageContent(msg);

      // Remove cache_control from content blocks
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          delete block.cache_control;
        }
      }

      // Keep final assistant even if empty, otherwise check valid content
      const isFinalAssistant = i === len - 1 && msg.role === "assistant";
      if (isFinalAssistant || hasValidContent(msg)) {
        filtered.push(msg);
      }
    }

    // Pass 1.5: Fix tool_use/tool_result ordering
    // Each tool_use must have tool_result in the NEXT message (not same message with other content)
    filtered = fixToolUseOrdering(filtered);
    filtered = ensureTrailingUserTurn(filtered, originalLastRole);

    body.messages = filtered;

    // Check if thinking is enabled AND last message is from user
    const lastMessage = filtered[filtered.length - 1];
    const lastMessageIsUser = lastMessage?.role === "user";

    // DeepSeek models also arrive behind OpenCode Go's /messages transport.
    // They carry the same thinking pass-back constraint as the official
    // DeepSeek provider (verified live 2026-08-15, PR #3332 discussion), so
    // they get the identical keep/placeholder handling below.
    const deepSeekServed =
      provider === "deepseek" ||
      (provider === "opencode-go" && isDeepSeekModel(body?.model));
    const thinkingEnabled = lastMessageIsUser && (
      body.thinking?.type === "enabled" ||
      (deepSeekServed && body.thinking?.type === "adaptive")
    );

    // Pass 2 (reverse): add cache_control to last assistant + handle thinking for Anthropic
    let lastAssistantProcessed = false;
    for (let i = filtered.length - 1; i >= 0; i--) {
      const msg = filtered[i];

      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        // Add cache_control to last non-thinking block of first (from end) assistant with content
        // thinking/redacted_thinking blocks do not support cache_control
        if (!lastAssistantProcessed && msg.content.length > 0) {
          for (let j = msg.content.length - 1; j >= 0; j--) {
            const block = msg.content[j];
            if (block.type !== CLAUDE_BLOCK.THINKING && block.type !== CLAUDE_BLOCK.REDACTED_THINKING) {
              block.cache_control = { type: "ephemeral" };
              break;
            }
          }
          lastAssistantProcessed = true;
        }

        // Handle thinking blocks for Anthropic-compatible endpoints.
        if (handlesThinkingBlocks(provider) || deepSeekServed) {
          let hasToolUse = false;
          let hasKeptThinking = false;

          // Claude native: preserve valid signatures, drop invalid blocks.
          // anthropic-compatible: replace with default (safe fallback for lenient upstreams).
          // DeepSeek (official + opencode-go models): keep existing thinking as-is;
          // add an unsigned placeholder only if missing.
          // Every branch: a block with no visible thinking text goes — the upstream
          // Messages API rejects it outright (400 "each thinking block must contain
          // non-whitespace thinking"), and a valid signature does not save it.
          const isClaudeNative = provider === "claude";
          const kept = [];
          for (const block of msg.content) {
            const isThinking = block.type === CLAUDE_BLOCK.THINKING || block.type === CLAUDE_BLOCK.REDACTED_THINKING;
            if (isThinking) {
              // Anthropic accepts an empty-text block when its signature is genuine (newest models stream no thinking text).
              const hasText = !!String(block.thinking ?? "").trim();
              if (!hasText && !(isClaudeNative && isKeepableClaudeSignature(block.signature, provider, body.model))) continue;
              if (isClaudeNative) {
                if (isKeepableClaudeSignature(block.signature, provider, body.model)) {
                  hasKeptThinking = true;
                  kept.push(block);
                }
              } else if (deepSeekServed) {
                hasKeptThinking = true;
                kept.push(block);
              } else {
                block.signature = DEFAULT_THINKING_CLAUDE_SIGNATURE;
                hasKeptThinking = true;
                kept.push(block);
              }
              continue;
            }
            if (block.type === CLAUDE_BLOCK.TOOL_USE) hasToolUse = true;
            kept.push(block);
          }
          msg.content = kept;

          // Non-Claude clients drop the signed blocks; put back the ones Anthropic issued for this turn.
          if (isClaudeNative && !hasKeptThinking && hasToolUse && restoreSignedThinking(msg, body, provider, connectionId)) {
            hasKeptThinking = true;
          }

          // Add thinking block if thinking enabled + has tool_use but no thinking
          if (thinkingEnabled && !hasKeptThinking && hasToolUse) {
            msg.content.unshift(buildThinkingPlaceholder(provider, deepSeekServed));
          }
        }
      }
    }
  }

  // 3. Tools: filter built-in tools for non-Anthropic providers, then handle cache_control
  if (body.tools && Array.isArray(body.tools)) {
    // Strip built-in tools (e.g. web_search_20250305) and normalize to Anthropic-native shape
    // (drop `type` field, fold `function.{name,description,parameters}`) for non-Anthropic providers
    if (provider !== "claude") {
      // Provider-specific whitelist of Anthropic tool `type` values that the
      // upstream actually accepts. When the provider declares it
      // (e.g. DeepSeek — only web_search_*), keep only listed types; otherwise
      // keep the prior behaviour of dropping every non-function tool, which is
      // correct for OpenAI-compatible targets reached through this Claude-format
      // pass (their tools get normalized below to function-style).
      const supportedTypes = PROVIDERS[provider]?.quirks?.claudeSupportedToolTypes;
      const hasWhitelist = Array.isArray(supportedTypes);
      body.tools = body.tools
        .filter(tool => {
          const t = tool?.type;
          if (!t || t === "function") return true;
          if (hasWhitelist) return supportedTypes.includes(t);
          return false;
        })
        .map(tool => {
          if (tool.function) {
            return {
              name: tool.function.name,
              description: tool.function.description,
              input_schema: tool.function.parameters,
            };
          }
          // When the provider declared a supportedToolTypes whitelist, keep
          // the surviving tools' `type` field intact — the upstream
          // Anthropic-compatible endpoint (e.g. DeepSeek) requires it to
          // route built-ins like web_search_* correctly. Without a
          // whitelist, preserve prior behaviour and strip `type` so the
          // tool is normalized to plain Anthropic shape.
          if (hasWhitelist) return tool;
          const { type, ...rest } = tool;
          return rest;
        });
    }

    const lastCacheable = lastCacheableToolIndex(body.tools);
    body.tools = body.tools.map((tool, i) => {
      const { cache_control, ...rest } = tool;
      if (i === lastCacheable) {
        return { ...rest, cache_control: { type: "ephemeral", ttl: "1h" } };
      }
      return rest;
    });

    // Remove tools array and tool_choice if empty after filtering
    if (body.tools.length === 0) {
      delete body.tools;
      delete body.tool_choice;
    }
  }

  // Anthropic itself reads images inside tool_result; other Anthropic-compatible
  // endpoints (OpenCode Go, Kimi, DeepSeek, GLM, MiniMax) accept image blocks
  // only as user content and silently drop them inside a tool result. Move a
  // tool's screenshot out of the result and into the same user turn.
  if (provider !== "claude" && !provider?.startsWith("anthropic-compatible")) {
    body = hoistToolResultImages(body);
  }

  // A tool loop's final tool results: cached now, so the next step reads them.
  markFinalToolResults(body);

  // Apply cloaking for OAuth tokens (billing header + fake user ID)
  // session_id in user_id must match X-Claude-Code-Session-Id for fingerprint consistency
  if ((provider === "claude" || provider?.startsWith("anthropic-compatible")) && apiKey) {
    const sid = sessionId || resolveSessionId({ headers: rawHeaders, body, connectionId, scope: "claude" });
    body = applyCloaking(body, apiKey, sid);
  }

  return body;
}
