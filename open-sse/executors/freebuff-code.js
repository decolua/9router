// FreeBuff Code CLI executor — drives the freebuff TUI (installed via
// `npm i -g freebuff`, binary at ~/.config/manicode/freebuff) through a pty
// and wraps one agent run into an OpenAI-style response.
//
// Why pty: the CLI has no one-shot mode (positional prompts are rejected;
// only login/doctor//import) and the upstream HTTP send path needs an
// unreversed session lifecycle. The TUI handles auth, session, model and
// streaming itself.
//
// Cost discipline: an open TUI session burns wallet hours continuously
// (observed 5:00 → 3:43 in ~2 min idle), so the child is killed in a finally
// block the moment the response is captured. One session at a time — the
// module-level lock serializes requests.
//
// v1 honesty: response extraction from the TUI stream is heuristic (ANSI
// stripping + marker slicing + noise-line filtering). Raw transcripts are
// logged at debug level so regressions are diagnosable.
import { spawn } from "node:child_process";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BaseExecutor } from "./base.js";

const BINARY_CANDIDATES = [
  "/data/home/.config/manicode/freebuff",
  `${process.env.HOME || "/data/home"}/.config/manicode/freebuff`,
  "freebuff",
];
const OVERALL_TIMEOUT_MS = 300000;
const COMPOSER_READY_MARKER = "Enter a coding task";
const RUN_ERROR_MARKERS = [
  "Freebuff Login",
  "reached your",
  "resource limit",
];
const NOISE_PATTERNS = [
  /^thinking\.+$/i,
  /^Session active$/,
  /^\d+:\d{2}\/\d+:\d{2} hours remaining$/,
  /^\d+ day streak$/,
  /Every streak day earns XP/i,
  /Give your friends unlimited free coding/i,
  /Invite \d+ friends/i,
  /Invite a friend/i,
  /Copy inv[iy]te link/i,
  /Learn More/i,
  /freebuff\.com$/,
  /^Refer friends/i,
  /hours? left/i,
  /^\d+h \d+m left$/,
  /End session$/,
  /^✕ End session/,
  /^▍?Add to the current task/,
  /^Enter a coding task/,
  /for history · \? for help/,
  /\/model to change/,
  /^Learn More/,
  /^\s*[█▄▀▀▄]+[█▄▀ \s]*$/,
  /^\d{1,2}:\d{2} [AP]M$/,
  /^[⎘✦✕🎁←→▍■△▽•│─╭╮╰╯]+$/,
  /^\/tmp\/\S+$/,
];

// Serialized sessions: the TUI must never run twice concurrently.
let sessionChain = Promise.resolve();
function enqueue(runFn) {
  const result = sessionChain.then(runFn, runFn);
  sessionChain = result.then(
    () => new Promise((resolve) => setTimeout(resolve, 500)),
    () => new Promise((resolve) => setTimeout(resolve, 500)),
  );
  return result;
}

function stripAnsi(text) {
  return text
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/\x1b[()][0-9A-B]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "");
}

function cleanLines(text) {
  return stripAnsi(text)
    .split(/\r\n|\n|\r/)
    .map((line) => line.replace(/[ \t]+$/g, "").trim())
    .filter((line) => line.length > 0 && !NOISE_PATTERNS.some((re) => re.test(line)));
}

// The TUI renders each chat message as a bubble frame: `█ <text> █⎘•<time>•…`.
// The assistant reply is the LAST such bubble in the stream. Sent-message
// echoes end with ⎘ but have no closing █, so this pattern skips them.
function extractResponse(fullOutput) {
  const stripped = stripAnsi(fullOutput);
  const matches = [...stripped.matchAll(/█\s*([^█⎘\n]+?)\s*█\s*⎘/g)];
  if (matches.length) {
    const text = matches[matches.length - 1][1]
      .replace(/^[▄▀█\s]+/, "")
      .replace(/[▄▀█\s]+$/, "")
      .trim();
    if (text) return text;
  }
  // Fallback: line-based heuristic (prompt echo → end).
  const lines = cleanLines(fullOutput).filter((line) => !NOISE_PATTERNS.some((re) => re.test(line)));
  const echoIdx = lines.findIndex((line) => line.includes("⎘"));
  if (echoIdx >= 0 && echoIdx + 1 < lines.length) return lines.slice(echoIdx + 1).join("\n").trim();
  return "";
}

function openaiResponse(model, text, stream, id) {
  const created = Math.floor(Date.now() / 1000);
  const content = text || "(FreeBuff returned an empty response)";
  if (!stream) {
    return new Response(JSON.stringify({
      id, object: "chat.completion", created, model,
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  const chunk = (delta, finish) => JSON.stringify({
    id, object: "chat.completion.chunk", created, model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
  });
  const sse = [
    chunk({ role: "assistant", content: "" }),
    chunk({ content }),
    chunk({}, "stop"),
    "data: [DONE]",
  ].map((line) => `data: ${line}\n\n`).join("");
  return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
}

function errorResponse(status, message) {
  return new Response(JSON.stringify({ error: { message, type: "upstream_error" } }), {
    status, headers: { "Content-Type": "application/json" },
  });
}

function resolveBinary() {
  for (const candidate of BINARY_CANDIDATES) {
    if (candidate === "freebuff" || existsSync(candidate)) return candidate;
  }
  return null;
}

async function runTuiSession(prompt, signal, log) {
  const binary = resolveBinary();
  if (!binary) throw new Error("freebuff CLI not found — install with `npm i -g freebuff` and run `freebuff login`");

  const cwd = mkdtempSync(join(tmpdir(), "freebuff-run-"));
  const child = spawn("script", ["-qfc", `${binary} --trust-agents`, "/dev/null"], {
    cwd, env: process.env, stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  const collect = (chunk) => { output += chunk.toString("utf8"); };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);

  const waitFor = async (marker, timeoutMs, phase) => {
    const start = Date.now();
    while (!output.includes(marker)) {
      if (signal?.aborted) throw new Error("aborted");
      if (child.exitCode !== null) throw new Error(`freebuff TUI exited during ${phase}:\n${cleanLines(output).slice(-10).join("\n")}`);
      if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${phase}:\n${cleanLines(output).slice(-10).join("\n")}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };

  try {
    // Wait for the composer, then submit the prompt.
    await waitFor(COMPOSER_READY_MARKER, 60000, "composer ready");
    child.stdin.write(prompt + "\r");
    log?.info?.("FREEBUFF-CODE", "prompt submitted, waiting for agent run");

    // Completion = output goes quiet after the "thinking" spinner phase (the
    // composer text changes at submit time, so it is not a done signal).
    const runStart = Date.now();
    let lastLen = output.length, lastGrow = Date.now(), sawThinking = false;
    while (Date.now() - runStart < OVERALL_TIMEOUT_MS) {
      if (signal?.aborted) throw new Error("aborted");
      if (child.exitCode !== null) break;
      if (/think/i.test(stripAnsi(output).slice(-3000))) sawThinking = true;
      if (output.length > lastLen) { lastLen = output.length; lastGrow = Date.now(); }
      const quietFor = Date.now() - lastGrow;
      if (sawThinking && quietFor >= 7000) break;
      if (!sawThinking && quietFor >= 20000) break;
      await new Promise((resolve) => setTimeout(resolve, 750));
    }

    const response = extractResponse(output);
    log?.info?.("FREEBUFF-CODE", `run done, extracted ${response.length} chars`);
    if (!response) throw new Error(`freebuff response could not be extracted. Raw tail:\n${cleanLines(output).slice(-15).join("\n")}`);
    return response;
  } finally {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  }
}

export class FreebuffCodeExecutor extends BaseExecutor {
  constructor() {
    super("freebuffcode", { id: "freebuffcode", baseUrl: "https://freebuff.com" });
  }

  async execute({ model, body, stream, credentials, signal, log }) {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const lastUser = [...messages].reverse().find((m) => m?.role === "user");
    const prompt = typeof lastUser?.content === "string"
      ? lastUser.content
      : lastUser?.content?.map((part) => part?.text || "").join("\n").trim();
    if (!prompt?.trim()) {
      return { response: errorResponse(400, "No user prompt found in messages"), url: "freebuff-cli", headers: {}, transformedBody: body };
    }

    const id = `chatcmpl-freebuff-${Date.now()}`;
    const queuedAt = Date.now();

    // Primary path: direct HTTP against the freebuff backend (no CLI binary —
    // works on any host, Railway included). Needs the CLI state files, which
    // the OAuth flow writes (credentials.json + device-key.json + claim).
    try {
      const http = await import("./freebuff-code-http.js");
      const result = await http.runHttpChat({
        messages,
        tools: Array.isArray(body?.tools) ? body.tools : undefined,
        toolChoice: body?.tool_choice,
        stream,
        accessToken: credentials?.accessToken,
        signal,
        log,
      });
      log?.info?.("FREEBUFF-CODE", `http chat took ${Math.round((Date.now() - queuedAt) / 1000)}s total`);
      // For streamed responses, run the FINISH hook when the stream drains.
      if (result.finish && stream === true) {
        const drained = result.response.clone();
        void drained.text().then(() => result.finish()).catch(() => {});
      }
      return { response: result.response, url: "freebuff-http", headers: {}, transformedBody: body };
    } catch (httpErr) {
      log?.info?.("FREEBUFF-CODE", `http path failed (${httpErr?.message || httpErr}) — falling back to the CLI`);
      // fall through to the CLI path
    }

    try {
      const response = await enqueue(() => runTuiSession(prompt.trim(), signal, log));
      log?.info?.("FREEBUFF-CODE", `session took ${Math.round((Date.now() - queuedAt) / 1000)}s total`);
      return { response: openaiResponse(model, response, stream, id), url: "freebuff-cli", headers: {}, transformedBody: body };
    } catch (err) {
      log?.info?.("FREEBUFF-CODE", `failed: ${err?.message || err}`);
      const status = /not logged in/.test(err?.message || "") ? 401 : 502;
      return { response: errorResponse(status, err?.message || "freebuff CLI run failed"), url: "freebuff-cli", headers: {}, transformedBody: body };
    }
  }
}

export default FreebuffCodeExecutor;
