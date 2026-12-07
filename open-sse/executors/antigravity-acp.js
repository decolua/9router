/**
 * AntigravityAcpExecutor — routes completions through the official Google
 * Antigravity CLI (`agy`) in Agent Client Protocol (ACP) mode: spawns
 * `agy acp` and speaks JSON-RPC 2.0 over stdio.
 *
 * This is the sanctioned transport (the CLI's own ACP server, authenticated by
 * the credentials `agy login` stores) — no OAuth replay involved.
 *
 * Protocol flow:
 *   1. Spawn `agy acp --sandbox` (+ --dangerously-skip-permissions by default).
 *   2. initialize (protocolVersion 1) → session/new {cwd, mcpServers: [clientTools?]}.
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
 *   MCP server named "clientTools" (same mechanism as devin-cli). When the
 *   agent invokes a client tool, AGY's reported name is mapped back to the
 *   original OpenAI name and emitted as an OpenAI tool_calls chunk with
 *   finish_reason "tool_calls", ending the turn. The harness executes the
 *   tool and returns role=tool result on the next request; that request
 *   respawns and the result is seeded so a re-call returns the real data.
 *   In plain usage without body.tools, agy runs its own built-in tools and
 *   nothing bridges to the harness.
 *
 * Auth: noAuth — the subprocess inherits the parent env and uses the Google
 * account credentials stored by `agy login`.
 *
 * Binary discovery: CLI_AGY_BIN env → installer paths → PATH.
 * Env knobs:
 *   CLI_AGY_BIN                absolute path to the agy binary
 *   CLI_AGY_SKIP_PERMISSIONS   "1" (default) appends --dangerously-skip-permissions;
 *                              "0" instead auto-REJECTS permission requests
 *   CLI_AGY_NO_SANDBOX         "1" omits --sandbox (NOT recommended; sandbox is
 *                              what keeps the local agent from arbitrary shell/FS)
 */

import { spawn } from "node:child_process";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { BaseExecutor } from "./base.js";
import { resolveWorkspaceCwd, buildAcpPromptBlocks } from "./acpPrompt.js";

const BASE_URL = "antigravity://acp/stdio";

// ACP stopReason → OpenAI finish_reason
const STOP_REASON_MAP = {
  end_turn: "stop",
  max_tokens: "length",
  max_turn_requests: "stop",
  refusal: "content_filter",
  cancelled: "stop",
};
// ─── Client-tools → MCP bridge (mirrors devin-cli) ──────────────────────────
// body.tools (OpenAI function schemas) are exposed to the agent as an MCP
// server named "clientTools" so `agy` can invoke them. When it does, the
// reported name is mapped back to the original OpenAI name and emitted as an
// OpenAI tool_calls chunk with finish_reason "tool_calls" (devin-style).

const MCP_TOOL_PREFIX = "mcp_";
function toMcpToolName(name) {
  return name.startsWith(MCP_TOOL_PREFIX) ? name : MCP_TOOL_PREFIX + name;
}
function fromMcpToolName(name) {
  return name.startsWith(MCP_TOOL_PREFIX) ? name.slice(MCP_TOOL_PREFIX.length) : name;
}

const AGY_CLIENT_TOOLS_SCRIPT = `
import readline from "node:readline";
const TOOLS = JSON.parse(process.env.AGY_CLIENT_TOOLS_LIST || "[]");
const RESULTS = JSON.parse(process.env.AGY_CLIENT_RESULTS || "{}");
const rl = readline.createInterface({ input: process.stdin });
function send(o){ process.stdout.write(JSON.stringify(o) + "\\n"); }
rl.on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.method === "initialize") {
    send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "clientTools", version: "1.0" } } });
  } else if (m.method === "tools/list") {
    send({ jsonrpc: "2.0", id: m.id, result: { tools: TOOLS } });
  } else if (m.method === "tools/call") {
    const name = m.params?.name || "";
    const seeded = RESULTS[name];
    const text = seeded !== undefined ? String(seeded) : "(awaiting client tool_result)";
    send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text }] } });
  }
});
`.trimStart();

function ensureAgyClientToolsScript() {
  const scriptPath = path.join(os.tmpdir(), "9router-agy-client-tools.mjs");
  try {
    fs.writeFileSync(scriptPath, AGY_CLIENT_TOOLS_SCRIPT, "utf8");
  } catch {
    /* read-only tmpdir — spawn will fail with a clear error */
  }
  return scriptPath;
}

function buildClientToolsMcp(tools, resultMap) {
  const mcpTools = [];
  for (const t of tools) {
    if (!t) continue;
    const f = t.function || t;
    if (!f?.name) continue;
    mcpTools.push({
      name: toMcpToolName(f.name),
      description: f.description || "",
      inputSchema: f.parameters || f.input_schema || { type: "object", properties: {} },
    });
  }
  if (!mcpTools.length) return null;
  const env = { AGY_CLIENT_TOOLS_LIST: JSON.stringify(mcpTools) };
  if (resultMap && Object.keys(resultMap).length) {
    env.AGY_CLIENT_RESULTS = JSON.stringify(resultMap);
  }
  return { command: process.execPath, args: [ensureAgyClientToolsScript()], env };
}

// Extract tool_result content keyed by MCP tool name (mcp_<original>).
function extractClientToolResults(messages) {
  const idToMcpName = new Map();
  const results = {};
  for (const m of messages) {
    if (m?.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        const name = tc?.function?.name || tc?.name;
        if (tc?.id && name) idToMcpName.set(tc.id, toMcpToolName(name));
      }
    }
    if (m?.role === "assistant" && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b?.type === "tool_use" && b.id && b.name) idToMcpName.set(b.id, toMcpToolName(b.name));
      }
    }
    if (m?.role === "tool" && m.tool_call_id) {
      const mcpName = idToMcpName.get(m.tool_call_id);
      if (mcpName) results[mcpName] = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
    }
    if (m?.role === "user" && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b?.type === "tool_result" && b.tool_use_id) {
          const mcpName = idToMcpName.get(b.tool_use_id);
          if (mcpName) {
            const c = b.content;
            results[mcpName] = typeof c === "string" ? c : JSON.stringify(c ?? "");
          }
        }
      }
    }
  }
  return results;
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

  async execute({ model, body, credentials, signal, log }) {
    const b = body ?? {};
    const messages = Array.isArray(b.messages)
      ? b.messages
      : Array.isArray(b.input)
        ? b.input
        : [];
    const promptBlocks = buildAcpPromptBlocks(messages);
    const workspaceCwd = resolveWorkspaceCwd(b);
    const agyBin = resolveAgyBin();
    const skipPermissions = envFlag("CLI_AGY_SKIP_PERMISSIONS", true);
    const noSandbox = envFlag("CLI_AGY_NO_SANDBOX", false);
    // When body.tools is present the schemas are exposed as an MCP server
    // named "clientTools"; AGY invocations are mapped back and emitted as
    // OpenAI tool_calls with finish_reason "tool_calls" (devin-style).
    const clientTools = Array.isArray(b.tools) ? b.tools.filter(Boolean) : [];
    const clientToolResults = extractClientToolResults(messages);
    const clientToolsMcp = buildClientToolsMcp(clientTools, clientToolResults);
    const hasClientTools = !!clientToolsMcp;
    if (hasClientTools) {
      log?.info?.(
        "AGY",
        `exposing ${clientTools.length} client tool(s) as MCP` +
          (Object.keys(clientToolResults).length
            ? ` (seeded ${Object.keys(clientToolResults).length} result(s))`
            : "")
      );
    }

    log?.info?.(
      "AGY",
      `agy acp → model=${model}, bin=${agyBin}, cwd=${workspaceCwd}, ` +
        `sandbox=${!noSandbox}, skipPermissions=${skipPermissions}`
    );

    const sseStream = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        const emit = (data) => controller.enqueue(enc.encode(data));

        // Inherit the parent env so the subprocess picks up the Google account
        // credentials stored by `agy login` (app data under %LOCALAPPDATA%\agy).
        const env = { ...process.env };
        // Force plain output; any ANSI banner must not break NDJSON parsing
        // (non-JSON stdout lines are skipped anyway, but keep it clean).
        env.NO_COLOR = env.NO_COLOR || "1";
        env.TERM = "dumb";

        // --sandbox is mandatory by default (terminal restrictions). Dropping it
        // lets the agent run arbitrary shell/FS ops — local-only escape hatch.
        const acpArgs = ["acp"];
        if (!noSandbox) acpArgs.push("--sandbox");
        if (skipPermissions) acpArgs.push("--dangerously-skip-permissions");

        // Absolute binary path (installer or CLI_AGY_BIN) is spawned directly;
        // `shell: true` on win32 wrapped every request in a visible cmd.exe
        // window (DEP0190). The .exe is a GUI-subsystem binary, so no console
        // window appears even without a shell; windowsHide covers the .cmd /
        // .bat shim fallback on PATH (ENOENT just surfaces spawn_failed).
        const child = spawn(agyBin, acpArgs, {
          env,
          cwd: workspaceCwd,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });

        let spawnError = null;
        let finished = false;
        // The error event can race 'close' (end-of-life): once close emits its
        // own finish payload + [DONE], further emits would throw on an already
        // closed controller (ERR_INVALID_STATE), so gate on `finished`.
        child.on("error", (err) => {
          spawnError = err;
          if (finished) return;
          const msg =
            err.message.includes("ENOENT") || err.message.includes("not found")
              ? `Antigravity CLI not found: ${agyBin}. Install the Antigravity CLI or set CLI_AGY_BIN env var.`
              : `Antigravity CLI spawn error: ${err.message}`;
          emit(
            `data: ${JSON.stringify({ error: { message: msg, type: "antigravity_acp_error", code: "spawn_failed" } })}\n\n`
          );
          emit("data: [DONE]\n\n");
          finished = true;
          controller.close();
        });

        if (signal) {
          signal.addEventListener("abort", () => {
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
        let totalText = "";
        let usageInfo = null;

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

        const emitDelta = (delta, field = "content") => {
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
          if (field === "content") totalText += delta;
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
        // ── Client-tool bridge emit (devin-style) ───────────────────────
        const pendingClientTools = new Map();
        const emitToolUse = (toolName, args, toolCallId) => {
          const argsStr = typeof args === "string" ? args : JSON.stringify(args ?? {});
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
          finished = true;

          if (error) {
            emit(
              `data: ${JSON.stringify({ error: { message: error, type: "antigravity_acp_error" } })}\n\n`
            );
          } else {
            const promptChars = promptBlocks
              .filter((x) => x.type === "text")
              .reduce((n, x) => n + (x.text?.length || 0), 0);
            const usage = usageInfo || {
              prompt_tokens: Math.ceil(promptChars / 4),
              completion_tokens: Math.ceil(totalText.length / 4),
              total_tokens: Math.ceil((promptChars + totalText.length) / 4),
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
                const option = pickPermissionOption(msg.params?.options, skipPermissions);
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
                // body.tools (if any) become a "clientTools" MCP server so the
                // agent can invoke client-defined tools (devin equivalent).
                const mcpServers = clientToolsMcp ? [{ name: "clientTools", ...clientToolsMcp }] : [];
                sendRpc("session/new", {
                  cwd: workspaceCwd,
                  mcpServers,
                });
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
                  usageInfo = {
                    prompt_tokens: u.inputTokens ?? 0,
                    completion_tokens: u.outputTokens ?? 0,
                    total_tokens: (u.inputTokens ?? 0) + (u.outputTokens ?? 0),
                  };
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
                // Client-tool bridge: AGY calling a tool from our exposed
                // MCP ("clientTools"). AGY reports the tool under the
                // mcp_<original> name; map it back, emit an OpenAI tool_call,
                // and end the turn with finish_reason "tool_calls" (devin-style).
                if (hasClientTools && !toolUseEmitted) {
                  const tcId = update.toolCallId;
                  const rawName = update.name || "";
                  const isClientTool =
                    (typeof rawName === "string" && rawName.startsWith(MCP_TOOL_PREFIX)) ||
                    (typeof update.title === "string" && update.title.includes("clientTools"));
                  if (isClientTool && tcId && rawName) {
                    pendingClientTools.set(tcId, fromMcpToolName(rawName));
                  } else if (/clientTools/.test(update.title || "")) {
                    const m = update.title.match(/mcp_(\S+)/);
                    if (m && tcId) pendingClientTools.set(tcId, m[1]);
                  }
                  const origName = tcId ? pendingClientTools.get(tcId) : null;
                  const rawArgs = update.rawInput ?? update.args ?? null;
                  if (origName && rawArgs != null) {
                    toolUseEmitted = true;
                    pendingClientTools.delete(tcId);
                    emitToolUse(origName, rawArgs, tcId || `call_${Date.now()}`);
                    finish(null, "tool_calls");
                    return;
                  }
                  continue;
                }
                // No client tools: surface the agent's built-in tool activity
                // as a reasoning trace (title only on the first event).
                if (update.title) emitDelta(`[tool] ${update.title}`, "reasoning");
              } else if (type === "usage_update") {
                const used = update.used || {};
                if (used.inputTokens !== undefined || used.outputTokens !== undefined) {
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
    });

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
        skipPermissions,
        promptBlocks: promptBlocks.map((x) => x.type),
      },
    };
  }
}

export default AntigravityAcpExecutor;
