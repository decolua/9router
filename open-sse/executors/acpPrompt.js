/**
 * Shared helpers for ACP (Agent Client Protocol) executors: resolve the client
 * workspace cwd and flatten an OpenAI/Claude-style message history into ACP
 * prompt blocks (`session/prompt` params.prompt).
 *
 * Used by devin-cli.js and antigravity-acp.js. Text-only executors use
 * buildPromptText; executors whose agent accepts image blocks (ag/ACP) use
 * buildAcpPromptBlocks.
 */

import path from "node:path";
import os from "node:os";
import fs from "node:fs";

// Resolve workspace cwd from client request (Codex/CLI env context, body fields).
// Prefer an absolute existing path so agent file tools hit the user's project
// instead of os.tmpdir() (which made relative create/delete inconsistent).
export function resolveWorkspaceCwd(body) {
  const candidates = [];
  const push = (v) => {
    if (typeof v === "string" && v.trim()) candidates.push(v.trim());
  };
  push(body?.cwd);
  push(body?.working_directory);
  push(body?.workdir);
  push(body?.workspace);
  push(body?.metadata?.cwd);
  push(body?.metadata?.working_directory);

  const scanText = (text) => {
    if (typeof text !== "string") return;
    for (const m of text.matchAll(/<cwd>\s*([^<]+?)\s*<\/cwd>/gi)) push(m[1]);
    for (const m of text.matchAll(/(?:primary\s+|current\s+)?working\s+directory\s*[:=]\s*(['"`]?)([^\r\n'"`<>]+)\1/gi)) {
      const raw = (m[2] || "").trim();
      if (raw) {
        push(raw);
        const stripped = raw.replace(/[.,;)]+$/, "").trim();
        if (stripped && stripped !== raw) push(stripped);
      }
    }
  };
  const scanMessages = (msgs) => {
    if (!Array.isArray(msgs)) return;
    for (const msg of msgs) {
      if (!msg) continue;
      if (typeof msg.content === "string") scanText(msg.content);
      else if (Array.isArray(msg.content)) {
        for (const p of msg.content) {
          if (typeof p === "string") scanText(p);
          else if (p && typeof p === "object") {
            scanText(p.text);
            scanText(p.input_text);
            scanText(p.content);
          }
        }
      }
      // Responses API input items
      if (typeof msg === "string") scanText(msg);
      if (msg.type === "message" && Array.isArray(msg.content)) {
        for (const p of msg.content) scanText(p?.text || p?.input_text);
      }
    }
  };
  if (typeof body?.system === "string") scanText(body.system);
  else if (Array.isArray(body?.system)) {
    for (const p of body.system) {
      if (typeof p === "string") scanText(p);
      else if (p && typeof p === "object") scanText(p.text || p.content);
    }
  }
  scanMessages(body?.messages);
  scanMessages(body?.input);

  for (const c of candidates) {
    try {
      if (path.isAbsolute(c) && fs.existsSync(c) && fs.statSync(c).isDirectory()) {
        return c;
      }
    } catch {
      /* ignore */
    }
  }
  return os.tmpdir();
}

// ─── Multi-turn message → single prompt builder ─────────────────────────────

function truncateKeepEdges(str, limit, headRatio = 0.3) {
  if (str.length <= limit) return str;
  if (limit <= 80) return str.slice(-limit);
  const markerTemplate = "\n[... 999999 chars omitted ...]\n";
  const avail = Math.max(0, limit - markerTemplate.length);
  const headLen = Math.floor(avail * headRatio);
  const tailLen = avail - headLen;
  const omitted = str.length - headLen - tailLen;
  const marker = `\n[... ${omitted} chars omitted ...]\n`;
  return str.slice(0, headLen) + marker + (tailLen > 0 ? str.slice(str.length - tailLen) : "");
}

export function buildPromptText(messages, options = {}) {
  // Inline the whole conversation so the model has full context, including
  // prior tool_calls / tool_results so it can continue after a client round-trip.
  const entries = [];
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;

    // Top-level Responses API items
    if (m.type === "function_call") {
      const name = m.name || "tool";
      const args = typeof m.arguments === "string" ? m.arguments : JSON.stringify(m.arguments ?? {});
      const callId = m.call_id || m.id || "";
      entries.push({
        isSystem: false,
        text: `[Assistant]\n[Tool call ${name} id=${callId}]\n${args}`,
      });
      continue;
    }
    if (m.type === "function_call_output") {
      const out = formatToolContentText(m.output);
      entries.push({
        isSystem: false,
        text: `[Tool]\n[Tool result id=${m.call_id || ""}]\n${out}`,
      });
      continue;
    }

    const role = String(m.role || "user");
    let text = "";
    if (typeof m.content === "string") {
      text = m.content;
    } else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (!p || typeof p !== "object") continue;
        if (p.type === "text" || p.type === "input_text" || p.type === "output_text") {
          text += String(p.text ?? p.input_text ?? "");
        } else if (p.type === "tool_use") {
          text += `\n[Tool call ${p.name} id=${p.id}]\n${JSON.stringify(p.input ?? {})}\n`;
        } else if (p.type === "tool_result") {
          const c = formatToolContentText(p.content);
          text += `\n[Tool result id=${p.tool_use_id}]\n${c}\n`;
        }
      }
    }
    // OpenAI tool_calls on assistant messages
    if (role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const parts = m.tool_calls.map((tc) => {
        const name = tc.function?.name || tc.name || "tool";
        const args = tc.function?.arguments ?? tc.arguments ?? {};
        const argStr = typeof args === "string" ? args : JSON.stringify(args);
        return `[Tool call ${name} id=${tc.id}]\n${argStr}`;
      });
      text = [text, ...parts].filter(Boolean).join("\n\n");
    }
    // OpenAI role=tool messages
    if (role === "tool") {
      const c = formatToolContentText(m.content);
      text = `[Tool result id=${m.tool_call_id || ""}]\n${c}`;
    }
    if (!text.trim()) continue;
    if (role === "system" || role === "developer") {
      entries.push({ isSystem: true, text: `[System]\n${text}` });
    } else if (role === "assistant") {
      entries.push({ isSystem: false, text: `[Assistant]\n${text}` });
    } else if (role === "tool") {
      entries.push({ isSystem: false, text: `[Tool]\n${text}` });
    } else {
      entries.push({ isSystem: false, text: `[User]\n${text}` });
    }
  }

  const full = entries.map((e) => e.text).join("\n\n");
  if (!full) return "(empty)";

  const maxChars = Number(options?.maxChars) || 0;
  if (maxChars <= 0 || full.length <= maxChars) return full;

  const sysEntries = entries.filter((e) => e.isSystem);
  const convEntries = entries.filter((e) => !e.isSystem);

  let sysPart = "";
  if (sysEntries.length) {
    const sysRaw = sysEntries.map((e) => e.text).join("\n\n");
    const sysBudget = Math.floor(maxChars * 0.25);
    sysPart = sysRaw.length > sysBudget ? truncateKeepEdges(sysRaw, sysBudget, 0.7) : sysRaw;
  }

  const remaining = maxChars - (sysPart ? sysPart.length + 2 : 0) - 80;
  const keptConv = [];
  let usedConv = 0;

  for (let i = convEntries.length - 1; i >= 0; i--) {
    const entryText = convEntries[i].text;
    const sep = keptConv.length ? 2 : 0;
    if (usedConv + sep + entryText.length <= remaining) {
      keptConv.unshift(entryText);
      usedConv += sep + entryText.length;
    } else {
      break;
    }
  }

  if (convEntries.length && keptConv.length === 0) {
    const last = convEntries[convEntries.length - 1].text;
    keptConv.push(truncateKeepEdges(last, Math.max(remaining, 200), 0.2));
  }

  const omittedCount = convEntries.length - keptConv.length;
  const parts = [];
  if (sysPart) parts.push(sysPart);
  if (omittedCount > 0) {
    parts.push(`[... ${omittedCount} earlier message(s) omitted to fit prompt limit ...]`);
  }
  parts.push(...keptConv);

  return parts.join("\n\n") || "(empty)";
}

// ─── Message history → ACP prompt content blocks ────────────────────────────

const DATA_URI_RE = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/;

function isImagePart(part) {
  return part?.type === "image" || part?.type === "image_url" || part?.type === "input_image";
}

function extractImageBlock(part) {
  if (!part || typeof part !== "object") return null;
  if (part.type === "image" && part.source?.type === "base64" && part.source.data) {
    return {
      type: "image",
      data: part.source.data,
      mimeType: part.source.media_type || "image/png",
    };
  }
  if (part.type === "image_url" || part.type === "input_image") {
    const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
    if (typeof url !== "string") return null;
    const m2 = DATA_URI_RE.exec(url);
    if (!m2 || !m2[2]) return null;
    return { type: "image", data: m2[3], mimeType: m2[1] || "image/png" };
  }
  return null;
}

export function formatToolContentText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      if (typeof item === "string") {
        if (item) parts.push(item);
      } else if (item && typeof item === "object") {
        if (item.type === "text" || item.type === "input_text" || item.type === "output_text") {
          const t = String(item.text ?? item.input_text ?? "");
          if (t) parts.push(t);
        } else if (isImagePart(item)) {
          parts.push("[image attached]");
        } else {
          parts.push(JSON.stringify(item));
        }
      }
    }
    return parts.join("\n");
  }
  return JSON.stringify(value ?? "");
}

function collectFromParts(parts, out) {
  for (const p of parts) {
    if (!p || typeof p !== "object") continue;
    const img = extractImageBlock(p);
    if (img) {
      out.push(img);
    } else if (p.type === "tool_result" && Array.isArray(p.content)) {
      collectFromParts(p.content, out);
    }
  }
}

// Collect inline images from OpenAI (image_url), Responses (input_image), and
// Claude (image/source) parts, including nested tool_result / function_call_output.
// ACP image blocks carry base64 data only; remote http(s) images are not
// fetched here (no network in the executor), so they stay out of the prompt.
function collectImageBlocks(messages, maxImages = 0) {
  const blocks = [];
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    if (Array.isArray(m.content)) collectFromParts(m.content, blocks);
    if (m.type === "function_call_output" && Array.isArray(m.output)) {
      collectFromParts(m.output, blocks);
    }
  }
  if (maxImages > 0 && blocks.length > maxImages) {
    return blocks.slice(-maxImages);
  }
  return blocks;
}

/**
 * Build `session/prompt` params.prompt for ACP agents that accept image blocks.
 * Text (whole flattened history) first, then inline images (capped to recent maxImages).
 */
export function buildAcpPromptBlocks(messages, options = {}) {
  const blocks = [];
  const text = buildPromptText(messages, options);
  if (text.trim()) blocks.push({ type: "text", text });
  const maxImages = options?.maxImages !== undefined ? Number(options.maxImages) || 0 : 8;
  blocks.push(...collectImageBlocks(messages, maxImages));
  return blocks.length ? blocks : [{ type: "text", text: "(empty)" }];
}
