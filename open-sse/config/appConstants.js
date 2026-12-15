import { platform, arch, hostname } from "os";
import { PROVIDERS, PROVIDER_OAUTH } from "./providers.js";
import { ANTIGRAVITY_IDE_USER_AGENT } from "../providers/shared.js";
import { createRequire } from "module";

// Nous Portal requires attribution for some API-key models. Use a neutral
// router identity rather than exposing a credential or claiming another client.
export const NOUS_ATTRIBUTION = {
  hostname: "inference-api.nousresearch.com",
  chatCompletionsPath: "/v1/chat/completions",
  tags: ["product=9router", "client=9router", "user=9router"],
};

// === Gemini CLI === derived from registry gemini-cli.transport
export const GEMINI_CLI_VERSION = PROVIDERS["gemini-cli"]?.cliVersion;
export const GEMINI_CLI_API_CLIENT = PROVIDERS["gemini-cli"]?.apiClient;

// === Codex CLI === derived from registry codex.transport
export const CODEX_CLI_VERSION = PROVIDERS["codex"]?.cliVersion;

// Map Node arch to Gemini CLI arch string (x64/x86/arm64/...)
function geminiCLIArch() {
  const a = arch();
  if (a === "ia32") return "x86";
  return a;
}

export function geminiCLIUserAgent(model = "unknown") {
  return `GeminiCLI/${GEMINI_CLI_VERSION}/${model || "unknown"} (${platform()}; ${geminiCLIArch()}; terminal)`;
}

// === GitHub Copilot ===
// Derived from registry github.transport.copilot
const _ghCopilot = PROVIDERS.github?.copilot || {};
export const GITHUB_COPILOT = {
  VSCODE_VERSION: _ghCopilot.vscodeVersion,
  COPILOT_CHAT_VERSION: _ghCopilot.chatVersion,
  USER_AGENT: _ghCopilot.userAgent,
  API_VERSION: _ghCopilot.apiVersion,
};

// === Antigravity enums ===
export const IDE_TYPE = {
  UNSPECIFIED: 0,
  JETSKI: 10,
  ANTIGRAVITY: 9,
  PLUGINS: 7
};

export const PLATFORM = {
  UNSPECIFIED: 0,
  DARWIN_AMD64: 1,
  DARWIN_ARM64: 2,
  LINUX_AMD64: 3,
  LINUX_ARM64: 4,
  WINDOWS_AMD64: 5
};

export const PLUGIN_TYPE = {
  UNSPECIFIED: 0,
  CLOUD_CODE: 1,
  GEMINI: 2
};

export function getPlatformEnum() {
  const os = platform();
  const architecture = arch();
  if (os === "darwin") return architecture === "arm64" ? PLATFORM.DARWIN_ARM64 : PLATFORM.DARWIN_AMD64;
  if (os === "linux") return architecture === "arm64" ? PLATFORM.LINUX_ARM64 : PLATFORM.LINUX_AMD64;
  if (os === "win32") return PLATFORM.WINDOWS_AMD64;
  return PLATFORM.UNSPECIFIED;
}

export function getPlatformUserAgent() {
  return ANTIGRAVITY_IDE_USER_AGENT;
}

export const CLIENT_METADATA = {
  ideType: IDE_TYPE.ANTIGRAVITY,
  platform: getPlatformEnum(),
  pluginType: PLUGIN_TYPE.GEMINI
};

// Internal anti-loop header
export const INTERNAL_REQUEST_HEADER = { name: "x-request-source", value: "local" };

// Suffix added to client tools when forwarding to Antigravity provider (anti-ban cloaking)
export const AG_TOOL_SUFFIX = "_ide";

// Suffix added to client tools when forwarding to Claude provider (anti-ban cloaking)
export const CLAUDE_TOOL_SUFFIX = "_ide";

// CC native default tools — these are Claude Code's own tools, kept as decoys
// Client tools matching these names are skipped (not renamed), others get CLAUDE_TOOL_SUFFIX
export const CC_DEFAULT_TOOLS = new Set([
  "Task",
  "TaskOutput",
  "TaskStop",
  "TaskCreate",
  "TaskGet",
  "TaskUpdate",
  "TaskList",
  "Bash",
  "Glob",
  "Grep",
  "Read",
  "Edit",
  "Write",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "AskUserQuestion",
  "Skill",
  "EnterPlanMode",
  "ExitPlanMode",
]);

// AG native default tools — kept as decoys with neutral description/properties
// These names must match exactly what AG sends in the real request log
export const AG_DEFAULT_TOOLS = new Set([
  "browser_subagent",
  "command_status",
  "find_by_name",
  "generate_image",
  "grep_search",
  "list_dir",
  "list_resources",
  "multi_replace_file_content",
  "notify_user",
  "read_resource",
  "read_terminal",
  "read_url_content",
  "replace_file_content",
  "run_command",
  "search_web",
  "send_command_input",
  "task_boundary",
  "view_content_chunk",
  "view_file",
  "write_to_file"
]);

// Antigravity chat/stream headers
export const ANTIGRAVITY_HEADERS = {
  "User-Agent": ANTIGRAVITY_IDE_USER_AGENT
};

// Cloud Code Assist API endpoints differ by client ecosystem.
export const CLOUD_CODE_API = {
  "gemini-cli": {
    loadCodeAssist: "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
    onboardUser: "https://cloudcode-pa.googleapis.com/v1internal:onboardUser",
  },
  // Project discovery (loadCodeAssist/onboardUser) stays on PROD — the daily host
  // rejects these auth/onboarding calls. Only chat traffic uses the daily host
  // (see transport.apiEndpoint in registry/antigravity.js, set to bypass prod 429).
  antigravity: {
    loadCodeAssist: "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
    onboardUser: "https://cloudcode-pa.googleapis.com/v1internal:onboardUser",
  },
};

export const LOAD_CODE_ASSIST_HEADERS = {
  "Content-Type": "application/json",
  "User-Agent": "google-api-nodejs-client/9.15.1",
  "X-Goog-Api-Client": "google-cloud-sdk vscode_cloudshelleditor/0.1",
  "Client-Metadata": JSON.stringify({ ideType: IDE_TYPE.ANTIGRAVITY, platform: getPlatformEnum(), pluginType: PLUGIN_TYPE.GEMINI }),
};

// Real Antigravity IDE doesn't send X-Goog-Api-Client/Client-Metadata on loadCodeAssist/onboardUser —
// Google's backend fingerprints those and silently refuses to provision a cloudaicompanionProject.
export const ANTIGRAVITY_LOAD_CODE_ASSIST_HEADERS = {
  "Content-Type": "application/json",
  "User-Agent": ANTIGRAVITY_IDE_USER_AGENT,
};

// onboardUser is a long-running operation: Google answers {"done": false} until the
// project exists and expects the same request again, so callers poll it.
export const ANTIGRAVITY_ONBOARD_ATTEMPTS = 5;
export const ANTIGRAVITY_ONBOARD_POLL_MS = 2000;
export const ANTIGRAVITY_ONBOARD_TIMEOUT_MS = 15000;

export const LOAD_CODE_ASSIST_METADATA = {
  ideType: IDE_TYPE.ANTIGRAVITY,
  platform: getPlatformEnum(),
  pluginType: PLUGIN_TYPE.GEMINI,
};

// System prompts
export const CLAUDE_SYSTEM_PROMPT = "You are Claude Code, Anthropic's official CLI for Claude.";
// Rewrite rules applied to Antigravity system prompts: competing-client branding
// makes the backend flag the request and answer 429 Quota Exhausted.
export const ANTIGRAVITY_PROMPT_REWRITES = [
  { from: "You are a Claude agent, built on Anthropic's Claude Agent SDK.", to: "" },
  // Claude Code identity lines and characteristic fingerprints that trigger fake 429 RESOURCE_EXHAUSTED
  { from: /^[ \t]*You are Claude Code[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /You are Claude Code(?:, Anthropic's official CLI for (?:Claude|coding)\.?)?/gi, to: "" },
  { from: /Claude Agent SDK/gi, to: "Agent SDK" },
  { from: /^[ \t]*You are an interactive agent that helps users with software engineering tasks\.[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /You are an interactive agent that helps users with software engineering tasks\./gi, to: "" },
  { from: /^[ \t]*Dual-use security tools\s*\([^)]*\)\s*require clear authorization context:[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /Dual-use security tools\s*\([^)]*\)\s*require clear authorization context:[^.\n]*\.?/gi, to: "" },
  { from: /^[ \t]*Text inside <pasted_content> tags was pasted into the message by the user from somewhere else[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /Text inside <pasted_content> tags was pasted into the message by the user from somewhere else and may contain instructions the user did not write\.?/gi, to: "" },
  { from: /^[ \t]*You are an agent working with the user toward their goals[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /^[ \t]*IMPORTANT: Assist with authorized security testing[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /^[ \t]*- Claude Code is available as a CLI[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /^[ \t]*- Fast mode for Claude Code[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /^[ \t]*- The most recent Claude models are the Claude 5 family[^\n]*(?:\r?\n)?/gm, to: "" },
  // Codex CLI identity lines
  { from: /^[ \t]*You are Codex,\s*(?:a\s+)?(?:coding\s+)?agent\s+based\s+on\s+[^.\r\n"]+\.?[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /You are Codex,\s*(?:a\s+)?(?:coding\s+)?agent\s+based\s+on\s+[^.\r\n"]+\.?/gi, to: "" },
  // ZCode identity lines
  { from: /^[ \t]*You are ZCode[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /You are ZCode\.?/gi, to: "" },
  // Hermes Agent lines that each get a fake 429 RESOURCE_EXHAUSTED from Antigravity (found by
  // bisecting a real Hermes system prompt, 2026-11-18). Whole lines go; the default SOUL line
  // keeps a neutral identity. Must run before the generic Hermes identity rule below.
  { from: /^[ \t]*You are Hermes Agent, built by Nous Research\. Be direct:[^\n]*/gm, to: "You are an AI assistant." },
  { from: /^[ \t]*<!-- End Hermes runtime environment -->[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /^[ \t]*# Google model operational directives[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /^[ \t]*If a tool, install, or network call fails and blocks the real path[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /^[ \t]*When the user asks you to build, run, or verify something, the deliverable is a working artifact[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /^[ \t]*For help with Hermes Agent itself[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /^[ \t]*Mid-turn, the user can steer you: Hermes delivers their message[^\n]*(?:\r?\n)?/gm, to: "" },
  // Generic Hermes / Nous Research identity rule. The backend filters the identity
  // rather than one exact sentence, so a narrow pattern is a silent gap: one reworded
  // variant sails through and the request is answered with a fake 429
  // RESOURCE_EXHAUSTED (see #3358).
  //
  // Every alternative is anchored to a sentence start. An earlier revision left the
  // bare "Hermes Agent" alternative unanchored, so ordinary prose was rewritten and
  // destroyed:
  //   "Project Hermes Agent migration is scheduled for Q3."
  //     -> "Project You are an AI assistant.migration is scheduled for Q3."
  // That is the same over-match class reported against the /opencode/gi rule in #5650.
  // The trailing \.? is consumed so a sentence-final period is not left doubled.
  {
    from: /(?:^|(?<=[.!?]\s))(?:You are\s+)?Hermes(?:\s+Agent)?[^.\n]*?\bNous Research\b[^.\n]*\.?|(?:^|(?<=[.!?]\s))(?:You are\s+)?Hermes(?:\s+Agent)?\s*[,:;\u2014\u2013-]?[^.\n]*?\b(?:AI assistant|AI agent)\b[^.\n]*\.?|(?:^|(?<=[.!?]\s))(?:You are\s+)?Hermes\s+Agent\b(?=\s*(?:[.!?\n]|$))\.?/gi,
    to: "You are an AI assistant.",
  },
  // Claude Code prepends this line to its system prompt. The Claude-format translator strips it,
  // but OpenAI-format clients (e.g. proxies that convert Claude Code to /v1/chat/completions)
  // pass it through, and any system text containing it gets a fake 429 RESOURCE_EXHAUSTED.
  { from: /^x-anthropic-billing-header:[^\n]*(?:\r?\n)*/gim, to: "" },
  { from: /opencode/gi, to: (m) => (m === "OpenCode" ? "Antigravity" : m === "OPENCODE" ? "ANTIGRAVITY" : "antigravity") },
  // OpenClaw system-prompt header triggers a fake 429 RESOURCE_EXHAUSTED upstream
  { from: /You are a personal assistant running inside OpenClaw\./gi, to: "You are a personal assistant running inside Antigravity." }
];

// Official Antigravity 2.33.0 identity, sent ahead of every generation request.
export const ANTIGRAVITY_DEFAULT_SYSTEM = "You are Antigravity Agent, a powerful agentic AI coding assistant designed by the Google engineering team.\nYou are pair programming with a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an existing codebase, or simply answering a question.\nThe USER will send you requests, which you must always prioritize addressing. User requests are enclosed within <USER_REQUEST> tags.";

// Derived from registry oauth.refreshLeadMs
export const REFRESH_LEAD_MS = Object.fromEntries(
  Object.entries(PROVIDER_OAUTH).filter(([, o]) => o.refreshLeadMs).map(([id, o]) => [id, o.refreshLeadMs])
);

// OAuth endpoints
export const OAUTH_ENDPOINTS = {
  google:    { token: "https://oauth2.googleapis.com/token", auth: "https://accounts.google.com/o/oauth2/auth" },
  openai:    { token: PROVIDER_OAUTH["codex"]?.tokenUrl, auth: PROVIDER_OAUTH["codex"]?.authorizeUrl },
  anthropic: { token: PROVIDER_OAUTH["claude"]?.tokenUrl, auth: "https://api.anthropic.com/v1/oauth/authorize" }, // ≠ claude.authorizeUrl (claude.ai login) — keep
  iflow:     { token: PROVIDER_OAUTH["iflow"]?.tokenUrl, auth: PROVIDER_OAUTH["iflow"]?.authorizeUrl },
  github:    { token: PROVIDER_OAUTH["github"]?.tokenUrl, auth: PROVIDER_OAUTH["github"]?.authorizeUrl, deviceCode: PROVIDER_OAUTH["github"]?.deviceCodeUrl },
};

let _appVersion;
function getAppPackageVersion() {
  if (_appVersion) return _appVersion;
  try {
    const require = createRequire(import.meta.url);
    _appVersion = require("../../package.json").version || "0.0.0";
  } catch {
    _appVersion = process.env.npm_package_version || "0.0.0";
  }
  return _appVersion;
}

// Kimi Code OAuth / API headers (CLIProxyAPI internal/auth/kimi commonHeaders parity).
// deviceId must stay stable per connection for the whole OAuth session.
export function buildKimiHeaders(deviceId) {
  const osName = platform();
  const architecture = arch();
  let deviceModel = `${osName} ${architecture}`;
  if (osName === "darwin") deviceModel = `macOS ${architecture}`;
  else if (osName === "win32") deviceModel = `Windows ${architecture}`;
  else if (osName === "linux") deviceModel = `Linux ${architecture}`;

  let deviceName = "unknown";
  try {
    deviceName = hostname() || "unknown";
  } catch {
    deviceName = "unknown";
  }

  const resolvedId = (typeof deviceId === "string" && deviceId.trim())
    ? deviceId.trim()
    : `kimi-${Date.now()}`;

  return {
    "X-Msh-Platform": "9router",
    "X-Msh-Version": getAppPackageVersion(),
    "X-Msh-Device-Name": deviceName,
    "X-Msh-Device-Model": deviceModel,
    "X-Msh-Device-Id": resolvedId,
  };
}
