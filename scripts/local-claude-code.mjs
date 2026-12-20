import { execFile } from "node:child_process";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { mkdtempSync, rmdirSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const models = ["claude-sonnet-5-5", "claude-opus-5-5"];
const maxBodyBytes = 1024 * 1024;
const requestTimeoutMs = 120_000;
const key = process.env.LOCAL_CLAUDE_CODE_KEY;
const port = Number(process.env.LOCAL_CLAUDE_CODE_PORT || 20129);
if (!key || key.length < 32 || !Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("Set LOCAL_CLAUDE_CODE_KEY (at least 32 characters) and use a valid LOCAL_CLAUDE_CODE_PORT.");
}

// Keep Claude Code on its own local login, even if the router shell has a key or endpoint override.
const env = { ...process.env };
for (const name of Object.keys(env)) {
  if (/^(ANTHROPIC_|CLAUDE_CODE_(USE_|OAUTH_TOKEN)|LOCAL_CLAUDE_CODE_)/.test(name)) {
    delete env[name];
  }
}
const cwd = mkdtempSync(join(tmpdir(), "9router-claude-code-"));
process.on("exit", () => {
  try { rmdirSync(cwd); } catch { /* Leave any directory that is no longer empty alone. */ }
});

const authorization = Buffer.from(`Bearer ${key}`);
const json = (response, status, body) => {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
};
const fail = (response, status, message) => json(response, status, {
  error: { message, type: status >= 500 ? "server_error" : "invalid_request_error" },
});

async function readBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBodyBytes) {
      request.resume();
      throw new RangeError("Request body exceeds 1 MiB.");
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function complete(messages, model, signal) {
  const instructions = messages.filter(({ role }) => role === "system" || role === "developer");
  const conversation = messages.slice(instructions.length);
  const prompt = conversation.length === 1
    ? conversation[0].content
    : JSON.stringify(conversation);
  const systemPrompt = [
    "You answer text chat requests. For a JSON conversation transcript, answer the final user turn.",
    ...instructions.map(({ content }) => content),
  ].join("\n\n");
  const promptFile = join(cwd, "system.txt");
  try {
    await writeFile(promptFile, systemPrompt, { mode: 0o600, signal });
    const command = run("claude", [
      "--print", "--model", model, "--output-format", "json",
      "--restricted", "--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
      "--setting-sources", "", "--settings", '{"disableAllHooks":true,"disableAllPlugins":true}',
      "--permission-mode", "dontAsk", "--no-session-persistence", "--max-turns", "1",
      "--system-prompt-file", promptFile,
    ], { cwd, env, signal, timeout: requestTimeoutMs, killSignal: "SIGKILL" });
    command.child.stdin.on("error", () => {}); // The process may exit before reading the prompt.
    command.child.stdin.end(prompt);
    const { stdout } = await command;
    const result = JSON.parse(stdout);
    if (result.is_error || result.subtype !== "success" || typeof result.result !== "string") {
      throw new Error("Claude Code did not return a successful text result.");
    }
    return result;
  } finally {
    await unlink(promptFile).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

function respondWithCompletion(response, { model, stream }, result) {
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const message = { role: "assistant", content: result.result };
  const promptTokens = (result.usage?.input_tokens || 0)
    + (result.usage?.cache_read_input_tokens || 0)
    + (result.usage?.cache_creation_input_tokens || 0);
  const completionTokens = result.usage?.output_tokens || 0;
  const usage = {
    prompt_tokens: promptTokens, completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
  if (!stream) {
    return json(response, 200, {
      id, created, model, object: "chat.completion", usage,
      choices: [{ index: 0, message, finish_reason: "stop" }],
    });
  }

  // Send the completed text in SSE format for OpenAI-compatible streaming clients.
  response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  const chunk = { id, created, model, object: "chat.completion.chunk" };
  response.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: message, finish_reason: null }] })}\n\n`);
  response.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
  response.end("data: [DONE]\n\n");
}

let active = false;
createServer(async (request, response) => {
  const token = Buffer.from(request.headers.authorization || "");
  if (token.length !== authorization.length || !timingSafeEqual(token, authorization)) {
    return fail(response, 401, "Invalid local adapter API key.");
  }
  if (request.method === "GET" && request.url === "/v1/models") {
    return json(response, 200, { object: "list", data: models.map(id => ({ id, object: "model" })) });
  }
  if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
    return fail(response, 404, "Unknown local adapter endpoint.");
  }

  let body;
  try {
    body = await readBody(request);
  } catch (error) {
    return fail(response, error instanceof RangeError ? 413 : 400, "Expected a JSON body up to 1 MiB.");
  }
  if (!models.includes(body?.model)) return fail(response, 400, "Select a model from /v1/models.");
  const { messages, tools, functions, response_format: format } = body;
  // 9Router streams upstream whenever the client omitted `stream`, and it
  // advertises that with Accept: text/event-stream even if the body flag is absent.
  const stream = body.stream === true
    || String(request.headers.accept || "").includes("text/event-stream");
  if (tools?.length || functions?.length || (format && format.type !== "text")) {
    return fail(response, 400, "The local Claude Code adapter supports text chat only.");
  }
  const firstTurn = Array.isArray(messages)
    ? messages.findIndex(message => !["system", "developer"].includes(message?.role))
    : -1;
  if (firstTurn < 0 || messages.at(-1)?.role !== "user" || !messages.every((message, index) =>
    typeof message?.content === "string" && (index < firstTurn || ["user", "assistant"].includes(message.role)),
  )) {
    return fail(response, 400, "Send text messages with instructions first and a user message last.");
  }
  if (active) return fail(response, 503, "The local Claude Code adapter is processing another request.");

  const abort = new AbortController();
  response.once("close", () => abort.abort());
  active = true;
  try {
    const result = await complete(messages, body.model, abort.signal);
    if (!response.destroyed) respondWithCompletion(response, { model: body.model, stream }, result);
  } catch (error) {
    if (response.destroyed) return;
    if (error.code === "ENOENT") return fail(response, 503, "Install Claude Code and put claude on PATH.");
    if (error.killed) return fail(response, 504, "The local Claude Code request timed out.");
    // CLI output can contain prompts or account details; do not send it over HTTP.
    fail(response, 502, "Claude Code did not complete the request. Check claude auth status and your plan's usage.");
  } finally {
    active = false;
  }
}).listen(port, "127.0.0.1", () => {
  console.log(`Local Claude Code adapter listening on http://127.0.0.1:${port}/v1`);
});
