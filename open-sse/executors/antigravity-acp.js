/**
 * AntigravityAcpExecutor — routes completions through the official Google
 * Antigravity CLI (`agy`) in Agent Client Protocol (ACP) mode: spawns
 * `agy acp` and speaks JSON-RPC 2.0 over stdio.
 *
 * This is the sanctioned transport (the CLI's own ACP server, authenticated by
 * the credentials `agy login` stores) — no OAuth replay involved.
 *
 * Protocol flow:
 *   1. Spawn `agy acp --sandbox` (+ --dangerously-skip-permissions when no client tools).
 *   2. initialize (protocolVersion 1) → session/new {cwd, mcpServers, _meta?}.
 *   3. session/new result carries models.availableModels — validate the
 *      requested model id here (agy rejects unknown ids with "Unknown model ID").
 *   4. session/set_model → session/prompt (text + inline image blocks).
 *   5. Stream session/update notifications as OpenAI-compatible SSE:
 *      agent_message_chunk → content, agent_thought_chunk → reasoning_content,
 *      tool_call/tool_call_update titles → reasoning_content trace lines
 *      (built-in agent tools; NOT client function calls).
 *   6. session/prompt resolves with {stopReason} → finish chunk + [DONE],
 *      then session/close and kill the subprocess.
 *
 * Client-tool bridge (OpenAI function calling):
 *   When body.tools is present, the schemas are exposed to the agent as an
 *   in-process loopback HTTP MCP server named "clientTools" (fast preload, no
 *   temp script or Windows env-var size limit). Built-in tools are blocked via
 *   systemPrompt append and permission rejection so AGY calls client tools
 *   instead. When the agent invokes a client tool, AGY's reported name is
 *   mapped back to the original OpenAI name and emitted as an OpenAI tool_calls
 *   chunk with finish_reason "tool_calls", ending the turn.
 *
 * Auth: noAuth — the subprocess inherits the parent env and uses the Google
 * account credentials stored by `agy login`.
 *
 * Binary discovery: CLI_AGY_BIN env → installer paths → PATH.
 * Env knobs:
 *   CLI_AGY_BIN                absolute path to the agy binary
 *   CLI_AGY_SKIP_PERMISSIONS   "1" (default) appends --dangerously-skip-permissions
 *                              when no client tools are present; "0" auto-REJECTS
 *   CLI_AGY_NO_SANDBOX         "1" omits --sandbox (NOT recommended; sandbox is
 *                              what keeps the local agent from arbitrary shell/FS)
 *   CLI_AGY_MAX_PROMPT_CHARS   positive integer prompt char budget (default 180000)
 */

import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { BaseExecutor } from "./base.js";
import { resolveWorkspaceCwd, buildAcpPromptBlocks, formatToolContentText } from "./acpPrompt.js";

const BASE_URL = "antigravity://acp/stdio";
const DEFAULT_MAX_PROMPT_CHARS = 180000;
const DEFAULT_MAX_IMAGES = 8;
// Hold the HTTP response until the first real output so a quota failure can be
// returned as a non-OK 429 (lets combos / account fallback move to the next model)
// instead of an HTTP 200 stream that ends the chat.
const QUOTA_RE = /individual quota reached|quota (?:reached|exceeded|exhausted)|resource_exhausted|upgrade your subscription/i;
const COMMIT_PROBE_CHARS = 300;
const COMMIT_SAFETY_MS = 45000;

function parseResetsAtMs(text) {
  const m = /resets in\s*(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?/i.exec(String(text || ""));
  if (!m || (!m[1] && !m[2] && !m[3])) return undefined;
  const ms = ((Number(m[1] || 0) * 60 + Number(m[2] || 0)) * 60 + Number(m[3] || 0)) * 1000;
  return ms > 0 ? Date.now() + ms : undefined;
}

// ACP stopReason → OpenAI finish_reason
const STOP_REASON_MAP = {
  end_turn: "stop",
  max_tokens: "length",
  max_turn_requests: "stop",
  refusal: "content_filter",
  cancelled: "stop",
};

// ─── Client-tools → Loopback HTTP MCP bridge ─────────────────────────────────
const MCP_SERVER_NAME = "clientTools";
const MCP_SERVER_PREFIX = `mcp_${MCP_SERVER_NAME}_`;

const CLIENT_TOOLS_SYSTEM_PROMPT =
  "You are acting as a tool-calling API backend for an external client harness. " +
  "When you need to call a tool, ONLY invoke tools prefixed with mcp_clientTools_ " +
  "(the client's declared tools). NEVER invoke built-in Antigravity tools " +
  "(such as read_file, edit_file, write_file, run_command, grep_search, find_by_name, search_web, browser, etc.) directly.";

// agy >= 1.6 wraps MCP calls as call_mcp_tool {ServerName, ToolName, Arguments}.
// Only our own server is unwrapped; anything else stays as-is and gets rejected.
function unwrapMcpCall(name, args) {
  if (name === "call_mcp_tool" && args?.ServerName === MCP_SERVER_NAME && args.ToolName) {
    return [`${MCP_SERVER_PREFIX}${args.ToolName}`, args.Arguments ?? {}];
  }
  return [name, args];
}

function sanitizeMcpToolName(name, usedNames) {
  let safe = String(name || "").replace(/[^A-Za-z0-9_-]/g, "_");
  if (!safe || !/^[A-Za-z_]/.test(safe)) safe = `tool_${safe}`;
  let candidate = safe;
  let suffix = 2;
  while (usedNames.has(candidate)) {
    candidate = `${safe}_${suffix++}`;
  }
  usedNames.add(candidate);
  return candidate;
}

function prepareClientTools(tools) {
  const mcpTools = [];
  const mcpNameToOrig = new Map();
  const origNameToMcp = new Map();
  const acceptsSummary = new Set();
  const usedNames = new Set();

  for (const t of tools) {
    if (!t) continue;
    const f = t.function || t;
    if (!f?.name) continue;
    const origName = String(f.name);
    const mcpName = sanitizeMcpToolName(origName, usedNames);
    const inputSchema = f.parameters || f.input_schema || { type: "object", properties: {} };
    if (inputSchema?.properties?.toolSummary) {
      acceptsSummary.add(origName);
    }
    mcpNameToOrig.set(mcpName, origName);
    origNameToMcp.set(origName, mcpName);
    mcpTools.push({
      name: mcpName,
      description: f.description || "",
      inputSchema,
    });
  }

  if (!mcpTools.length) return null;
  return { mcpTools, mcpNameToOrig, origNameToMcp, acceptsSummary };
}

function parseJsonArgs(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function cleanToolArgs(origName, rawArgs, acceptsSummary) {
  if (
    rawArgs &&
    typeof rawArgs === "object" &&
    !Array.isArray(rawArgs) &&
    "toolSummary" in rawArgs &&
    !acceptsSummary?.has(origName)
  ) {
    const { toolSummary: _ignored, ...rest } = rawArgs;
    return rest;
  }
  return rawArgs ?? {};
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

function makeCallKey(origName, args, acceptsSummary) {
  const cleaned = cleanToolArgs(origName, parseJsonArgs(args), acceptsSummary);
  return `${origName}\0${stableStringify(cleaned)}`;
}

// Extract tool_result content keyed by `${origName}\0${stableStringify(args)}`.
function extractClientToolResults(messages, acceptsSummary) {
  const idToCall = new Map();
  const results = new Map();

  for (const m of messages) {
    if (!m || typeof m !== "object") continue;

    // Responses API function_call / function_call_output
    if (m.type === "function_call" && (m.call_id || m.id) && m.name) {
      idToCall.set(m.call_id || m.id, {
        name: m.name,
        args: parseJsonArgs(m.arguments),
      });
      continue;
    }
    if (m.type === "function_call_output" && m.call_id) {
      const call = idToCall.get(m.call_id);
      if (call) {
        results.set(makeCallKey(call.name, call.args, acceptsSummary), formatToolContentText(m.output));
      }
      continue;
    }

    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        const name = tc?.function?.name || tc?.name;
        const args = tc?.function?.arguments ?? tc?.arguments;
        if (tc?.id && name) {
          idToCall.set(tc.id, { name, args: parseJsonArgs(args) });
        }
      }
    }
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b?.type === "tool_use" && b.id && b.name) {
          idToCall.set(b.id, { name: b.name, args: parseJsonArgs(b.input) });
        }
      }
    }
    if (m.role === "tool" && m.tool_call_id) {
      const call = idToCall.get(m.tool_call_id);
      if (call) {
        results.set(makeCallKey(call.name, call.args, acceptsSummary), formatToolContentText(m.content));
      }
    }
    if (m.role === "user" && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b?.type === "tool_result" && b.tool_use_id) {
          const call = idToCall.get(b.tool_use_id);
          if (call) {
            results.set(makeCallKey(call.name, call.args, acceptsSummary), formatToolContentText(b.content));
          }
        }
      }
    }
  }
  return results;
}

function startClientToolsHttpServer({ mcpTools, mcpNameToOrig, seededCalls, acceptsSummary }) {
  const heldResponses = new Set();
  const httpServedKeys = new Set();
  let closed = false;

  const server = http.createServer((req, res) => {
    if (closed) {
      res.destroy();
      return;
    }
    if (req.method === "GET") {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }

    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      if (closed) {
        res.destroy();
        return;
      }
      let m;
      try {
        m = JSON.parse(raw);
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      if (m.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }

      const replyJson = (payload) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      if (m.method === "initialize") {
        replyJson({
          jsonrpc: "2.0",
          id: m.id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: MCP_SERVER_NAME, version: "1.0" },
          },
        });
      } else if (m.method === "tools/list") {
        replyJson({
          jsonrpc: "2.0",
          id: m.id,
          result: { tools: mcpTools },
        });
      } else if (m.method === "tools/call") {
        const mcpName = m.params?.name || "";
        const origName = mcpNameToOrig.get(mcpName) || mcpName;
        const callKey = makeCallKey(origName, m.params?.arguments, acceptsSummary);
        if (seededCalls.has(callKey) && !httpServedKeys.has(callKey)) {
          httpServedKeys.add(callKey);
          replyJson({
            jsonrpc: "2.0",
            id: m.id,
            result: { content: [{ type: "text", text: seededCalls.get(callKey) }] },
          });
        } else {
          // Hold unseeded client tool call open so agy never starts a 2nd LLM turn
          // before finish() tears down the subprocess.
          heldResponses.add(res);
          res.on("close", () => heldResponses.delete(res));
        }
      } else {
        replyJson({
          jsonrpc: "2.0",
          id: m.id,
          error: { code: -32601, message: "Method not found" },
        });
      }
    });
  });

  server.unref();

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const close = () => {
        if (closed) return;
        closed = true;
        for (const r of heldResponses) {
          try {
            r.destroy();
          } catch {
            /* ignore */
          }
        }
        heldResponses.clear();
        try {
          server.close();
        } catch {
          /* ignore */
        }
      };
      resolve({ url: `http://127.0.0.1:${port}/mcp`, close });
    });
  });
}

function resolveAgyBin() {
  // 1. Explicit override
  const envBin = process.env.CLI_AGY_BIN?.trim();
  if (envBin) return envBin;

  const isWin = process.platform === "win32";
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");

  // 2. Known installer locations (spawn without shell on macOS/Linux can miss
  //    user install dirs when the server runs detached).
  const candidates = isWin
    ? [
      // Official installer: %LOCALAPPDATA%\agy\bin\agy.exe
      path.join(localAppData, "agy", "bin", "agy.exe"),
      path.join(localAppData, "Programs", "agy", "agy.exe"),
      path.join(home, ".local", "bin", "agy.exe"),
    ]
    : [
      path.join(home, ".local", "bin", "agy"),
      "/usr/local/bin/agy",
      "/opt/homebrew/bin/agy",
      path.join(home, ".antigravity", "bin", "agy"),
    ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }

  // 3. Fallback — rely on process.env.PATH
  return isWin ? "agy.exe" : "agy";
}

// Env tri-state flag: absent → defaultValue; truthy ("1"/"true"/...) → true; else false.
function envFlag(name, defaultValue) {
  const raw = (process.env[name] ?? "").trim().toLowerCase();
  if (!raw) return defaultValue;
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function appendNoProxy(existing) {
  const parts = String(existing || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const host of ["127.0.0.1", "localhost"]) {
    if (!parts.includes(host)) parts.push(host);
  }
  return parts.join(",");
}

function rpc(method, params, id) {
  const msg = { jsonrpc: "2.0", method, params };
  if (id !== undefined) msg.id = id;
  return JSON.stringify(msg) + "\n";
}

function pickPermissionOption(options, approve) {
  if (!Array.isArray(options) || !options.length) return null;
  if (approve) {
    return options.find((o) => /allow/i.test(String(o.kind || ""))) || options[0];
  }
  return options.find((o) => /reject|deny/i.test(String(o.kind || ""))) || options[0];
}

export class AntigravityAcpExecutor extends BaseExecutor {
  constructor() {
    super("antigravity-acp", { id: "antigravity-acp", baseUrl: BASE_URL });
  }

  buildUrl() {
    return BASE_URL;
  }

  buildHeaders() {
    return {};
  }

  transformRequest() {
    return null;
  }

  // Surface the exact quota reset time so the router cools this model down precisely.
  parseError(response, bodyText) {
    let message = bodyText;
    try {
      const j = JSON.parse(bodyText);
      message = j?.error?.message || j?.message || bodyText;
    } catch { /* keep raw text */ }
    return { status: response.status, message, resetsAtMs: parseResetsAtMs(message) };
  }

  async execute({ model, body, credentials, signal, log }) {
    const b = body ?? {};
    const messages = Array.isArray(b.messages)
      ? b.messages
      : Array.isArray(b.input)
        ? b.input
        : [];
    const envMaxPrompt = Number.parseInt(process.env.CLI_AGY_MAX_PROMPT_CHARS || "", 10);
    const maxPromptChars = Number.isFinite(envMaxPrompt) && envMaxPrompt > 0 ? envMaxPrompt : DEFAULT_MAX_PROMPT_CHARS;
    const envMaxImages = Number.parseInt(process.env.CLI_AGY_MAX_IMAGES || "", 10);
    const maxImages = Number.isFinite(envMaxImages) && envMaxImages > 0 ? envMaxImages : DEFAULT_MAX_IMAGES;
    const promptBlocks = buildAcpPromptBlocks(messages, { maxChars: maxPromptChars, maxImages });
    const workspaceCwd = resolveWorkspaceCwd(b);
    const agyBin = resolveAgyBin();
    const skipPermissions = envFlag("CLI_AGY_SKIP_PERMISSIONS", true);
    const noSandbox = envFlag("CLI_AGY_NO_SANDBOX", false);

    const clientTools = Array.isArray(b.tools) ? b.tools.filter(Boolean) : [];
    const preparedTools = prepareClientTools(clientTools);
    const hasClientTools = !!preparedTools;
    const seededCalls = hasClientTools
      ? extractClientToolResults(messages, preparedTools.acceptsSummary)
      : new Map();

    let clientToolsServer = null;
    if (hasClientTools) {
      clientToolsServer = await startClientToolsHttpServer({
        mcpTools: preparedTools.mcpTools,
        mcpNameToOrig: preparedTools.mcpNameToOrig,
        seededCalls,
        acceptsSummary: preparedTools.acceptsSummary,
      });
      log?.info?.(
        "AGY",
        `exposing ${preparedTools.mcpTools.length} client tool(s) via HTTP MCP (${clientToolsServer.url})` +
          (seededCalls.size ? ` (seeded ${seededCalls.size} result(s))` : "")
      );
    }

    log?.info?.(
      "AGY",
      `agy acp → model=${model}, bin=${agyBin}, cwd=${workspaceCwd}, ` +
        `sandbox=${!noSandbox}, skipPermissions=${skipPermissions && !hasClientTools}`
    );

    let childRef = null;
    let streamFinished = false;

    // Outcome gate: resolves once the stream is safe to return as HTTP 200, or with
    // { quota } when the agent reported quota exhaustion before producing output.
    let committed = false;
    let resolveOutcome;
    const outcome = new Promise((r) => { resolveOutcome = r; });
    const commit = () => {
      if (committed) return;
      committed = true;
      resolveOutcome({ ok: true });
    };
    const failQuota = (message) => {
      if (committed) return false;
      committed = true;
      resolveOutcome({ quota: String(message || "Quota reached") });
      return true;
    };
    const safetyTimer = setTimeout(commit, COMMIT_SAFETY_MS);
    safetyTimer.unref?.();

    const sseStream = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        let quotaAborted = false;
        const emit = (data) => {
          if (quotaAborted) return;
          controller.enqueue(enc.encode(data));
        };

        // Inherit the parent env so the subprocess picks up the Google account
        // credentials stored by `agy login` (app data under %LOCALAPPDATA%\agy).
        const env = { ...process.env };
        // Force plain output; any ANSI banner must not break NDJSON parsing.
        env.NO_COLOR = env.NO_COLOR || "1";
        env.TERM = "dumb";
        // Ensure corporate proxies never intercept the loopback HTTP MCP server.
        env.NO_PROXY = appendNoProxy(env.NO_PROXY);
        env.no_proxy = appendNoProxy(env.no_proxy);

        // --sandbox is mandatory by default (terminal restrictions).
        // When client tools are present, omit --dangerously-skip-permissions so
        // agy must request permission before invoking tools, allowing us to
        // reject built-in tools and steer it to mcp_clientTools_*.
        const acpArgs = ["acp"];
        if (!noSandbox) acpArgs.push("--sandbox");
        if (skipPermissions && !hasClientTools) acpArgs.push("--dangerously-skip-permissions");

        const child = spawn(agyBin, acpArgs, {
          env,
          cwd: workspaceCwd,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
        childRef = child;

        let spawnError = null;
        let finished = false;
        const closeMcpServer = () => {
          clientToolsServer?.close();
          clientToolsServer = null;
        };

        child.on("error", (err) => {
          spawnError = err;
          closeMcpServer();
          if (finished) return;
          finished = true;
          streamFinished = true;
          commit();
          const msg =
            err.message.includes("ENOENT") || err.message.includes("not found")
              ? `Antigravity CLI not found: ${agyBin}. Install the Antigravity CLI or set CLI_AGY_BIN env var.`
              : `Antigravity CLI spawn error: ${err.message}`;
          emit(
            `data: ${JSON.stringify({ error: { message: msg, type: "antigravity_acp_error", code: "spawn_failed" } })}\n\n`
          );
          emit("data: [DONE]\n\n");
          controller.close();
        });

        if (signal) {
          signal.addEventListener("abort", () => {
            commit();
            closeMcpServer();
            if (!child.killed) child.kill("SIGTERM");
          });
        }

        // ── JSON-RPC state machine (id-tracked, order-independent) ─────────
        let idCounter = 1;
        const inflight = new Map(); // request id → method name
        let sessionId = null;
        let availableModels = [];
        let promptSent = false;
        const responseId = `chatcmpl-antigravity-acp-${Date.now()}`;
        const created = Math.floor(Date.now() / 1000);
        let roleEmitted = false;
        let totalContentChars = 0;
        let totalReasoningChars = 0;
        let totalToolCallChars = 0;
        let probeText = "";
        let usageInfo = null;
        let lastContextUsed = 0;

        const sendRpc = (method, params) => {
          if (child.stdin.destroyed) return;
          const id = idCounter++;
          inflight.set(id, method);
          try {
            child.stdin.write(rpc(method, params, id));
          } catch {
            /* ignore write errors after close */
          }
          return id;
        };

        // Quota exhaustion reported before any output: close quietly and let
        // execute() return a non-OK 429 so the caller can fall back to another model.
        const abortWithQuota = (message) => {
          if (!failQuota(message)) return false;
          quotaAborted = true;
          finished = true;
          streamFinished = true;
          closeMcpServer();
          try { child.stdin.end(); } catch { /* ignore */ }
          const killTimer = setTimeout(() => { if (!child.killed) child.kill("SIGKILL"); }, 500);
          killTimer.unref?.();
          try { controller.close(); } catch { /* ignore */ }
          return true;
        };

        const emitDelta = (delta, field = "content") => {
          if (!committed) {
            if (field === "content") {
              probeText += delta;
              if (probeText.length < COMMIT_PROBE_CHARS && QUOTA_RE.test(probeText)) {
                abortWithQuota(probeText.trim());
                return;
              }
              if (probeText.length >= COMMIT_PROBE_CHARS) commit();
            } else {
              commit(); // reasoning means the agent is really running
            }
          }
          if (!roleEmitted) {
            emit(
              `data: ${JSON.stringify({
                id: responseId,
                object: "chat.completion.chunk",
                created,
                model,
                choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
              })}\n\n`
            );
            roleEmitted = true;
          }
          if (field === "content") totalContentChars += delta.length;
          else totalReasoningChars += delta.length;
          emit(
            `data: ${JSON.stringify({
              id: responseId,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [{ index: 0, delta: field === "content" ? { content: delta } : { reasoning_content: delta }, finish_reason: null }],
            })}\n\n`
          );
        };

        // ── Client-tool bridge state ────────────────────────────────────
        const pendingClientTools = new Map(); // tcId -> origName
        const activeSeededCallIds = new Set(); // tcId of seeded replay in progress
        const consumedSeededKeys = new Set(); // callKey already replayed once

        const emitToolUse = (toolName, args, toolCallId) => {
          const argsStr = typeof args === "string" ? args : JSON.stringify(args ?? {});
          totalToolCallChars += toolName.length + argsStr.length + 12;
          if (!roleEmitted) {
            emit(
              `data: ${JSON.stringify({
                id: responseId,
                object: "chat.completion.chunk",
                created,
                model,
                choices: [{ index: 0, delta: { role: "assistant", content: null }, finish_reason: null }],
              })}\n\n`
            );
            roleEmitted = true;
          }
          emit(
            `data: ${JSON.stringify({
              id: responseId,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [
                {
                  index: 0,
                  delta: { tool_calls: [{ index: 0, id: toolCallId, type: "function", function: { name: toolName, arguments: argsStr } }] },
                  finish_reason: null,
                },
              ],
            })}\n\n`
          );
        };
        let toolUseEmitted = false;

        const finish = (error, finishReason = "stop") => {
          if (finished) return;
          if (!committed) {
            const quotaText = error || (QUOTA_RE.test(probeText) ? probeText.trim() : "");
            if (quotaText && QUOTA_RE.test(quotaText) && abortWithQuota(quotaText)) return;
          }
          finished = true;
          streamFinished = true;
          commit();
          closeMcpServer();

          if (error) {
            emit(
              `data: ${JSON.stringify({ error: { message: error, type: "antigravity_acp_error" } })}\n\n`
            );
          } else {
            const promptChars = promptBlocks
              .filter((x) => x.type === "text")
              .reduce((n, x) => n + (x.text?.length || 0), 0);
            const fallbackPromptTokens = lastContextUsed > 0 ? lastContextUsed : Math.ceil(promptChars / 4);
            const estReasoningTokens = Math.ceil(totalReasoningChars / 4);
            const estOutputTokens = Math.ceil((totalContentChars + totalToolCallChars) / 4);
            const fallbackCompletionTokens = estOutputTokens + estReasoningTokens;
            const usage = usageInfo || {
              prompt_tokens: fallbackPromptTokens,
              completion_tokens: fallbackCompletionTokens,
              total_tokens: fallbackPromptTokens + fallbackCompletionTokens,
              ...(estReasoningTokens > 0 ? { completion_tokens_details: { reasoning_tokens: estReasoningTokens } } : {}),
              estimated: true,
            };
            emit(
              `data: ${JSON.stringify({
                id: responseId,
                object: "chat.completion.chunk",
                created,
                model,
                choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
                usage,
              })}\n\n`
            );
          }
          emit("data: [DONE]\n\n");

          // Best-effort ACP teardown: close the session, close stdin, kill.
          try {
            if (sessionId && !child.stdin.destroyed) {
              child.stdin.write(rpc("session/close", { sessionId }, idCounter++));
            }
          } catch {
            /* ignore */
          }
          try {
            child.stdin.end();
          } catch {
            /* ignore */
          }
          const killTimer = setTimeout(() => {
            if (!child.killed) child.kill("SIGKILL");
          }, 2000);
          killTimer.unref?.();

          controller.close();
        };

        const finishFromStopReason = (stopReason) => {
          finish(null, STOP_REASON_MAP[stopReason] || "stop");
        };

        const sendPrompt = () => {
          promptSent = true;
          sendRpc("session/prompt", { sessionId, prompt: promptBlocks });
        };

        const modelErrorText = (requested) => {
          const ids = availableModels.map((m) => m.modelId).filter(Boolean);
          const list = ids.length ? `\nAvailable models:\n${ids.join("\n")}` : "";
          return `Antigravity ACP: unknown model "${requested}".${list}`;
        };

        const resolveDeclaredClientTool = (rawName, title) => {
          if (!preparedTools) return null;
          if (typeof rawName === "string" && rawName.startsWith(MCP_SERVER_PREFIX)) {
            const mcpName = rawName.slice(MCP_SERVER_PREFIX.length);
            if (preparedTools.mcpNameToOrig.has(mcpName)) {
              return preparedTools.mcpNameToOrig.get(mcpName);
            }
          }
          if (typeof title === "string") {
            const m = title.match(/mcp_clientTools_([^\s]+)/);
            if (m && preparedTools.mcpNameToOrig.has(m[1])) {
              return preparedTools.mcpNameToOrig.get(m[1]);
            }
          }
          return null;
        };

        const handleClientToolEvent = (tcId, rawName, title, rawArgsInput) => {
          if (!hasClientTools || toolUseEmitted) return false;
          [rawName, rawArgsInput] = unwrapMcpCall(rawName, rawArgsInput);
          const matchedOrig = resolveDeclaredClientTool(rawName, title);
          if (matchedOrig && tcId) {
            pendingClientTools.set(tcId, matchedOrig);
          }
          const origName = (tcId ? pendingClientTools.get(tcId) : null) || matchedOrig;
          if (!origName || rawArgsInput == null) return false;

          const cleanedArgs = cleanToolArgs(origName, rawArgsInput, preparedTools.acceptsSummary);
          const callKey = makeCallKey(origName, cleanedArgs, preparedTools.acceptsSummary);
          if (seededCalls.has(callKey) && (!consumedSeededKeys.has(callKey) || (tcId && activeSeededCallIds.has(tcId)))) {
            consumedSeededKeys.add(callKey);
            if (tcId) activeSeededCallIds.add(tcId);
            return true;
          }

          toolUseEmitted = true;
          if (tcId) pendingClientTools.delete(tcId);
          emitToolUse(origName, cleanedArgs, tcId || `call_${Date.now()}`);
          finish(null, "tool_calls");
          return true;
        };

        // ── stdout reader (newline-delimited JSON-RPC) ─────────────────────
        let buffer = "";

        child.stdout.on("data", (chunk) => {
          buffer += chunk.toString("utf8");
          let nl;
          while ((nl = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (!line) continue;

            let msg;
            try {
              msg = JSON.parse(line);
            } catch {
              continue; // non-JSON line (banner text etc.)
            }

            // ── Agent → client requests ──────────────────────────────────
            if (msg.method !== undefined && msg.id !== undefined) {
              if (msg.method === "session/request_permission") {
                const options = msg.params?.options;
                let approve = skipPermissions;

                if (hasClientTools) {
                  const tc = msg.params?.toolCall || {};
                  const [tcName, tcArgs] = unwrapMcpCall(String(tc.name || ""), tc.rawInput ?? tc.args ?? {});
                  const tcId = tc.toolCallId;
                  const origName = resolveDeclaredClientTool(tcName, tc.title);

                  if (origName) {
                    const callKey = makeCallKey(origName, tcArgs, preparedTools.acceptsSummary);
                    const isSeededReplay =
                      (tcId && activeSeededCallIds.has(tcId)) ||
                      (seededCalls.has(callKey) && !consumedSeededKeys.has(callKey));
                    if (isSeededReplay) {
                      approve = true;
                    } else {
                      approve = false;
                      if (!toolUseEmitted) {
                        const cleanedArgs = cleanToolArgs(origName, tcArgs, preparedTools.acceptsSummary);
                        toolUseEmitted = true;
                        if (tcId) pendingClientTools.delete(tcId);
                        emitToolUse(origName, cleanedArgs, tcId || `call_${Date.now()}`);
                        finish(null, "tool_calls");
                        return;
                      }
                    }
                  } else {
                    // Reject built-in tools or unrelated MCP servers during client-tool turns.
                    approve = false;
                  }
                }

                const option = pickPermissionOption(options, approve);
                if (option) {
                  try {
                    child.stdin.write(
                      JSON.stringify({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { outcome: { outcome: "selected", optionId: option.optionId } },
                      }) + "\n"
                    );
                  } catch {
                    /* ignore */
                  }
                }
              } else {
                // fs/read_text_file and friends: clientCapabilities advertise no
                // fs/terminal, so anything arriving here is answered with an
                // empty result (agent treats it as unavailable).
                try {
                  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\n");
                } catch {
                  /* ignore */
                }
              }
              continue;
            }

            // ── Responses to our requests ────────────────────────────────
            if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
              const kind = inflight.get(msg.id);
              inflight.delete(msg.id);

              if (msg.error) {
                const unknownModel =
                  kind === "session/set_model" && /unknown model/i.test(String(msg.error.message || ""));
                finish(unknownModel ? modelErrorText(model) : `Antigravity ACP error ${msg.error.code}: ${msg.error.message}`);
                return;
              }

              if (kind === "initialize") {
                const sessionParams = {
                  cwd: workspaceCwd,
                  mcpServers: clientToolsServer
                    ? [{ type: "http", name: MCP_SERVER_NAME, url: clientToolsServer.url, headers: [] }]
                    : [],
                };
                if (hasClientTools) {
                  sessionParams._meta = {
                    antigravity: {
                      systemPrompt: { append: CLIENT_TOOLS_SYSTEM_PROMPT },
                    },
                  };
                }
                sendRpc("session/new", sessionParams);
              } else if (kind === "session/new") {
                sessionId = msg.result?.sessionId || null;
                if (!sessionId) {
                  finish("Antigravity ACP: session/new returned no sessionId");
                  return;
                }
                availableModels = msg.result?.models?.availableModels || [];
                const currentModel = msg.result?.models?.currentModelId;
                if (model && availableModels.length && !availableModels.some((m) => m.modelId === model)) {
                  finish(modelErrorText(model));
                  return;
                }
                if (model && model !== currentModel) {
                  sendRpc("session/set_model", { sessionId, modelId: model });
                } else {
                  sendPrompt();
                }
              } else if (kind === "session/set_model") {
                sendPrompt();
              } else if (kind === "session/prompt") {
                // Final result: {stopReason, usage?}
                if (msg.result?.usage) {
                  const u = msg.result.usage;
                  const promptTokens = (u.inputTokens ?? 0) + (u.cachedReadTokens ?? 0);
                  let completionTokens = (u.outputTokens ?? 0) + (u.thoughtTokens ?? 0);
                  let totalTokens = u.totalTokens ?? promptTokens + completionTokens;
                  if (completionTokens === 0 && (totalContentChars + totalReasoningChars + totalToolCallChars) > 0) {
                    completionTokens = Math.ceil((totalContentChars + totalToolCallChars) / 4) + Math.ceil(totalReasoningChars / 4);
                    totalTokens = promptTokens + completionTokens;
                  }
                  usageInfo = {
                    prompt_tokens: promptTokens,
                    completion_tokens: completionTokens,
                    total_tokens: totalTokens,
                  };
                  if ((u.cachedReadTokens ?? 0) > 0) {
                    usageInfo.prompt_tokens_details = { cached_tokens: u.cachedReadTokens };
                  }
                  if ((u.thoughtTokens ?? 0) > 0) {
                    usageInfo.completion_tokens_details = { reasoning_tokens: u.thoughtTokens };
                  }
                }
                finishFromStopReason(msg.result?.stopReason);
                return;
              }
              continue;
            }

            // ── Streaming notifications (session/update) ─────────────────
            if (msg.method === "session/update" || msg.method === "$/update") {
              const update = msg.params?.update || {};
              const type = update.sessionUpdate || msg.params?.type;
              const contentField = update.content !== undefined ? update.content : msg.params?.content;
              const text =
                typeof contentField === "string"
                  ? contentField
                  : contentField?.text ?? "";

              if (type === "agent_message_chunk") {
                if (text) emitDelta(text, "content");
              } else if (type === "agent_thought_chunk") {
                if (text) emitDelta(text, "reasoning");
              } else if (type === "tool_call" || type === "tool_call_update") {
                if (hasClientTools) {
                  const rawArgsInput = update.rawInput ?? update.args ?? null;
                  handleClientToolEvent(update.toolCallId, update.name || "", update.title, rawArgsInput);
                  if (finished) return;
                  continue;
                }
                // No client tools: surface the agent's built-in tool activity
                // as a reasoning trace.
                if (update.title) emitDelta(`[tool] ${update.title}`, "reasoning");
              } else if (type === "usage_update") {
                const used = update.used;
                if (typeof used === "number" && used > 0) {
                  lastContextUsed = used;
                } else if (used && typeof used === "object" && (used.inputTokens !== undefined || used.outputTokens !== undefined)) {
                  usageInfo = {
                    prompt_tokens: used.inputTokens ?? usageInfo?.prompt_tokens ?? 0,
                    completion_tokens: used.outputTokens ?? usageInfo?.completion_tokens ?? 0,
                    total_tokens:
                      (used.inputTokens ?? 0) + (used.outputTokens ?? 0),
                  };
                }
              }
              continue;
            }

            // ── Turn-complete notifications (defensive; ACP resolves via
            //    the session/prompt response, but older builds may notify) ──
            if (msg.method === "session/stop" && promptSent && !finished) {
              finishFromStopReason(msg.params?.stopReason);
              return;
            }
          }
        });

        child.stderr.on("data", (chunk) => {
          log?.debug?.("AGY", `stderr: ${chunk.toString("utf8").slice(0, 200)}`);
        });

        child.on("close", (code) => {
          closeMcpServer();
          if (!finished) {
            if (code !== 0 && !spawnError) {
              finish(roleEmitted ? undefined : `Antigravity CLI exited with code ${code}`);
            } else {
              finish();
            }
          }
        });

        // ── Handshake ─────────────────────────────────────────────────────
        sendRpc("initialize", {
          protocolVersion: 1,
          clientInfo: { name: "9router", version: "1.0" },
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        });
      },
      cancel() {
        commit();
        streamFinished = true;
        clientToolsServer?.close();
        clientToolsServer = null;
        if (childRef && !childRef.killed) {
          try {
            childRef.kill("SIGTERM");
          } catch {
            /* ignore */
          }
        }
      },
    });

    const result = await outcome;
    clearTimeout(safetyTimer);
    if (result.quota) {
      return {
        response: new Response(
          JSON.stringify({ error: { message: result.quota, type: "rate_limit_error", code: "quota_exceeded" } }),
          { status: 429, headers: { "Content-Type": "application/json" } }
        ),
        url: BASE_URL,
        headers: {},
        transformedBody: { model, cwd: workspaceCwd, quotaExceeded: true },
      };
    }

    return {
      response: new Response(sseStream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      }),
      url: BASE_URL,
      headers: {},
      transformedBody: {
        model,
        cwd: workspaceCwd,
        sandbox: !noSandbox,
        skipPermissions: skipPermissions && !hasClientTools,
        promptBlocks: promptBlocks.map((x) => x.type),
      },
    };
  }
}

export default AntigravityAcpExecutor;
