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

export function buildPromptText(messages) {
  // Inline the whole conversation so the model has full context, including
  // prior tool_calls / tool_results so it can continue after a client round-trip.
  const lines = [];
  for (const m of messages) {
    const role = String(m.role || "user");
    let text = "";
    if (typeof m.content === "string") {
      text = m.content;
    } else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (!p || typeof p !== "object") continue;
        if (p.type === "text") text += String(p.text || "");
        else if (p.type === "tool_use") {
          text += `\n[Tool call ${p.name} id=${p.id}]\n${JSON.stringify(p.input ?? {})}\n`;
        } else if (p.type === "tool_result") {
          const c =
            typeof p.content === "string" ? p.content : JSON.stringify(p.content ?? "");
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
      const c = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
      text = `[Tool result id=${m.tool_call_id || ""}]\n${c}`;
    }
    if (!text.trim()) continue;
    if (role === "system") {
      lines.push(`[System]\n${text}`);
    } else if (role === "assistant") {
      lines.push(`[Assistant]\n${text}`);
    } else if (role === "tool") {
      lines.push(`[Tool]\n${text}`);
    } else {
      lines.push(`[User]\n${text}`);
    }
  }
  return lines.join("\n\n") || "(empty)";
}

// ─── Message history → ACP prompt content blocks ────────────────────────────

const DATA_URI_RE = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/;

// Collect inline images from OpenAI (image_url) and Claude (image/source) parts.
// ACP image blocks carry base64 data only; remote http(s) images are not
// fetched here (no network in the executor), so they stay out of the prompt.
function collectImageBlocks(messages) {
  const blocks = [];
  for (const m of messages) {
    if (!Array.isArray(m?.content)) continue;
    for (const p of m.content) {
      if (!p || typeof p !== "object") continue;
      if (p.type === "image" && p.source?.type === "base64" && p.source.data) {
        blocks.push({
          type: "image",
          data: p.source.data,
          mimeType: p.source.media_type || "image/png",
        });
        continue;
      }
      if (p.type !== "image_url") continue;
      const url = typeof p.image_url === "string" ? p.image_url : p.image_url?.url;
      if (typeof url !== "string") continue;
      const m2 = DATA_URI_RE.exec(url);
      if (!m2 || !m2[2]) continue;
      blocks.push({ type: "image", data: m2[3], mimeType: m2[1] || "image/png" });
    }
  }
  return blocks;
}

/**
 * Build `session/prompt` params.prompt for ACP agents that accept image blocks.
 * Text (whole flattened history) first, then inline images.
 */
export function buildAcpPromptBlocks(messages) {
  const blocks = [];
  const text = buildPromptText(messages);
  if (text.trim()) blocks.push({ type: "text", text });
  blocks.push(...collectImageBlocks(messages));
  return blocks.length ? blocks : [{ type: "text", text: "(empty)" }];
}
