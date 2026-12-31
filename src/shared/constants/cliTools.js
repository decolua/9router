// MITM Tools — IDE tools intercepted via MITM proxy
export const MITM_TOOLS = {
  antigravity: {
    id: "antigravity",
    name: "Antigravity",
    image: "/providers/antigravity.png",
    color: "#4285F4",
    description: "Google Antigravity IDE with MITM",
    configType: "mitm",
    mitmDomain: "daily-cloudcode-pa.googleapis.com",
    modelAliases: ["gemini-4-carbon-high", "gemini-4-carbon-medium", "gemini-4-carbon-low", "gemini-4-argon-high", "gemini-4-argon-medium", "gemini-4-argon-low", "gemini-4-neon-xhigh", "gemini-4-neon-high", "gemini-4-neon-medium", "gemini-4-neon-low", "gemini-4-hydrogen-xhigh", "gemini-4-hydrogen-high", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-low", "gemini-3.8-flash-high", "gemini-3.8-flash-medium", "gemini-3.8-flash-low", "gemini-3.7-flash-high", "gemini-3.7-flash-medium", "gemini-3.7-flash-low", "gemini-3.6-flash-high", "gemini-3.6-flash-medium", "gemini-3.6-flash-low", "gemini-3.1-pro-high", "gemini-3.1-pro-low", "gemini-pro-agent", "claude-sonnet-5-5", "claude-sonnet-5-5-low", "claude-sonnet-5-5-medium", "claude-sonnet-5-5-high", "claude-sonnet-5-5-max", "claude-opus-5-5", "claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-opus-5-5-high", "claude-opus-5-5-max", "claude-sonnet-4-6", "claude-opus-4-6-thinking", "gpt-oss-120b-medium"],
    defaultModels: [
      { id: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)", alias: "gemini-4-carbon-high" },
      { id: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)", alias: "gemini-4-carbon-medium" },
      { id: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)", alias: "gemini-4-carbon-low" },
      { id: "gemini-4-argon-high", name: "Gemini 4 Argon (High)", alias: "gemini-4-argon-high" },
      { id: "gemini-4-argon-medium", name: "Gemini 4 Argon (Medium)", alias: "gemini-4-argon-medium" },
      { id: "gemini-4-argon-low", name: "Gemini 4 Argon (Low)", alias: "gemini-4-argon-low" },
      { id: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)", alias: "gemini-4-neon-xhigh" },
      { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)", alias: "gemini-4-neon-high" },
      { id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)", alias: "gemini-4-neon-medium" },
      { id: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)", alias: "gemini-4-neon-low" },
      { id: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)", alias: "gemini-4-hydrogen-xhigh" },
      { id: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)", alias: "gemini-4-hydrogen-high" },
      { id: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)", alias: "gemini-4-hydrogen-medium" },
      { id: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)", alias: "gemini-4-hydrogen-low" },
      { id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)", alias: "gemini-3.8-flash-high" },
      { id: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium) / Default", alias: "gemini-3.8-flash-medium", mandatory: true },
      { id: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)", alias: "gemini-3.8-flash-low" },
      { id: "gemini-3.7-flash-high", name: "Gemini 3.7 Flash (High)", alias: "gemini-3.7-flash-high" },
      { id: "gemini-3.7-flash-medium", name: "Gemini 3.7 Flash (Medium)", alias: "gemini-3.7-flash-medium" },
      { id: "gemini-3.7-flash-low", name: "Gemini 3.7 Flash (Low)", alias: "gemini-3.7-flash-low" },
      { id: "gemini-3.6-flash-high", name: "Gemini 3.6 Flash (High)", alias: "gemini-3.6-flash-high" },
      { id: "gemini-3.6-flash-medium", name: "Gemini 3.6 Flash (Medium)", alias: "gemini-3.6-flash-medium" },
      { id: "gemini-3.6-flash-low", name: "Gemini 3.6 Flash (Low)", alias: "gemini-3.6-flash-low" },
      { id: "gemini-3.1-pro-high", name: "Gemini 3.1 Pro (High)", alias: "gemini-3.1-pro-high" },
      { id: "gemini-3.1-pro-low", name: "Gemini 3.1 Pro (Low)", alias: "gemini-3.1-pro-low" },
      { id: "gemini-pro-agent", name: "Gemini 3.1 Pro (High) / Legacy", alias: "gemini-pro-agent" },
      { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5 (Thinking)", alias: "claude-sonnet-5-5" },
      { id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)", alias: "claude-sonnet-5-5-low" },
      { id: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)", alias: "claude-sonnet-5-5-medium" },
      { id: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)", alias: "claude-sonnet-5-5-high" },
      { id: "claude-sonnet-5-5-max", name: "Claude Sonnet 5.5 (Max)", alias: "claude-sonnet-5-5-max" },
      { id: "claude-opus-5-5", name: "Claude Opus 5.5 (Thinking)", alias: "claude-opus-5-5" },
      { id: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)", alias: "claude-opus-5-5-low" },
      { id: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)", alias: "claude-opus-5-5-medium" },
      { id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)", alias: "claude-opus-5-5-high" },
      { id: "claude-opus-5-5-max", name: "Claude Opus 5.5 (Max)", alias: "claude-opus-5-5-max" },
      { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 (Thinking)", alias: "claude-sonnet-4-6" },
      { id: "claude-opus-4-6-thinking", name: "Claude Opus 4.6 (Thinking)", alias: "claude-opus-4-6-thinking" },
      { id: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)", alias: "gpt-oss-120b-medium" },
    ],
  },
  kiro: {
    id: "kiro",
    name: "Kiro",
    image: "/providers/kiro.png",
    color: "#FF6B00",
    description: "Kiro IDE with MITM",
    configType: "mitm",
    mitmDomain: "runtime.us-east-1.kiro.dev",
    defaultModels: [
      // Kiro's agent/"vibe" mode sends modelId "auto" for the main turn and "simple-task"
      // for background sub-tasks (verified via MITM request dump of generateAssistantResponse).
      // Both need a mappable slot — otherwise getMappedModel returns null and the chat call
      // is passed through to AWS instead of being routed to the chosen provider.
      { id: "auto", name: "Auto (Kiro Agent)", alias: "auto" },
      { id: "claude-sonnet-5", name: "Claude Sonnet 5", alias: "claude-sonnet-5" },
      { id: "claude-sonnet-4.5", name: "Claude Sonnet 4.5", alias: "claude-sonnet-4.5" },
      { id: "claude-sonnet-4", name: "Claude Sonnet 4", alias: "claude-sonnet-4" },
      { id: "claude-haiku-4.5", name: "Claude Haiku 4.5", alias: "claude-haiku-4.5" },
      { id: "deepseek-3.2", name: "DeepSeek 3.2", alias: "deepseek-3.2" },
      { id: "minimax-m2.1", name: "MiniMax M2.1", alias: "minimax-m2.1" },
      { id: "gpt-5.6-sol", name: "GPT 5.6 Sol", alias: "gpt-5.6-sol", contextLength: 272000, rateMultiplier: 2.4 },
      { id: "gpt-5.6-terra", name: "GPT 5.6 Terra", alias: "gpt-5.6-terra", contextLength: 272000, rateMultiplier: 1.2 },
      { id: "gpt-5.6-luna", name: "GPT 5.6 Luna", alias: "gpt-5.6-luna", contextLength: 272000, rateMultiplier: 0.6 },
      { id: "simple-task", name: "Qwen3 Coder Next", alias: "simple-task" },
    ],
  },
  // cursor: {
  //   id: "cursor",
  //   name: "Cursor",
  //   image: "/providers/cursor.png",
  //   color: "#000000",
  //   description: "Cursor IDE with MITM",
  //   configType: "mitm",
  //   mitmDomain: "api2.cursor.sh",
  //   defaultModels: [
  //     { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", alias: "claude-sonnet-4-5" },
  //     { id: "claude-opus-4", name: "Claude Opus 4", alias: "claude-opus-4" },
  //     { id: "gpt-4o", name: "GPT-4o", alias: "gpt-4o" },
  //   ],
  // },
};

// Send the preference from the configured CLI, not from a gateway-wide setting.
export const CLAUDE_COMPACT_HEADER = "x-9router-compact-model";
export const CLAUDE_COMPACT_TRIGGERS = ["auto", "manual", "reactive"];
const MAX_COMPACT_MODEL_LENGTH = 512;

export function isValidClaudeCompactModel(model) {
  return typeof model === "string" && model.length <= MAX_COMPACT_MODEL_LENGTH &&
    /^[\x20-\x7E]+$/.test(model) && !model.includes(",") &&
    model.trim().replace(/\[1m\]$/i, "").trim().length > 0;
}

export function readCompactHeaders(env) {
  const headers = env?.ANTHROPIC_CUSTOM_HEADERS;
  const other = [];
  let model = "";
  for (const line of typeof headers === "string" ? headers.split(/\r?\n/) : []) {
    const colon = line.indexOf(":");
    if (colon < 0 || line.slice(0, colon).trim().toLowerCase() !== CLAUDE_COMPACT_HEADER) {
      other.push(line);
      continue;
    }
    model = line.slice(colon + 1).trim();
  }
  return { model, other: other.join("\n") };
}

// Return only the compact-related fields for both Apply and Manual Config.
export function claudeCompactConfig(model, settings = {}) {
  const { other } = readCompactHeaders(settings.env);
  const previous = settings._9routerCompactRestore;
  return {
    _9routerCompactRestore: {
      hints: previous ? previous.hints : settings.env?.CLAUDE_CODE_GATEWAY_HINT_HEADERS,
      precompute: previous ? previous.precompute : settings.precomputeCompactionEnabled,
    },
    precomputeCompactionEnabled: false,
    env: {
      CLAUDE_CODE_GATEWAY_HINT_HEADERS: "1",
      ANTHROPIC_CUSTOM_HEADERS: [other, `${CLAUDE_COMPACT_HEADER}: ${model}`].filter(Boolean).join("\n"),
    },
  };
}

// CLI Tools configuration
export const CLI_TOOLS = {
  claude: {
    id: "claude",
    name: "Claude Code",
    image: "/providers/claude.png",
    color: "#D97757",
    description: "Anthropic Claude Code CLI",
    configType: "env",
    envVars: {
      baseUrl: "ANTHROPIC_BASE_URL",
      model: "ANTHROPIC_MODEL",
      opusModel: "ANTHROPIC_DEFAULT_OPUS_MODEL",
      sonnetModel: "ANTHROPIC_DEFAULT_SONNET_MODEL",
      fableModel: "ANTHROPIC_DEFAULT_FABLE_MODEL",
      haikuModel: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    },
    modelAliases: ["default", "sonnet", "opus", "fable", "haiku", "opusplan"],
    settingsFile: "~/.claude/settings.json",
    defaultModels: [
      { id: "fable", name: "Claude Fable", alias: "fable", envKey: "ANTHROPIC_DEFAULT_FABLE_MODEL", defaultValue: "cc/claude-fable-5" },
      { id: "opus", name: "Claude Opus", alias: "opus", envKey: "ANTHROPIC_DEFAULT_OPUS_MODEL", defaultValue: "cc/claude-opus-5" },
      { id: "sonnet", name: "Claude Sonnet", alias: "sonnet", envKey: "ANTHROPIC_DEFAULT_SONNET_MODEL", defaultValue: "cc/claude-sonnet-5" },
      { id: "haiku", name: "Claude Haiku", alias: "haiku", envKey: "ANTHROPIC_DEFAULT_HAIKU_MODEL", defaultValue: "cc/claude-haiku-4-5-20251001" },
    ],
  },
  openclaw: {
    id: "openclaw",
    name: "Open Claw",
    image: "/providers/openclaw.png",
    color: "#FF6B35",
    description: "Open Claw AI Assistant",
    configType: "custom",
  },
  codex: {
    id: "codex",
    name: "OpenAI Codex CLI / App",
    image: "/providers/codex.png",
    color: "#10A37F",
    description: "OpenAI Codex CLI",
    configType: "custom",
  },
  "antigravity-desktop": {
    id: "antigravity-desktop",
    name: "Antigravity (Custom Models)",
    image: "/providers/antigravity.png",
    color: "#4285F4",
    description: "Add 9Router models and combos alongside Google models in Antigravity Desktop.",
    configType: "custom",
    maxModels: 32,
  },
  copilot: {
    id: "copilot",
    name: "GitHub Copilot",
    image: "/providers/copilot.png",
    color: "#1F6FEB",
    description: "GitHub Copilot in VS Code via 9Router extension",
    configType: "guide",
    docsUrl: "https://marketplace.visualstudio.com/items?itemName=hotrungnhan.9router-for-github-copilot",
    guideSteps: [
      {
        step: 1,
        title: "Install Extension",
        desc: "In VS Code, open Extensions (Ctrl+Shift+X or Cmd+Shift+X), search for '9Router for Github Copilot' and click Install.",
      },
      {
        step: 2,
        title: "Configure Server",
        desc: "Press Cmd+Shift+P (or Ctrl+Shift+P), run '9Router: Configure Server', then enter your Server URL and API Key:",
        value: "{{baseUrl}}",
        copyable: true,
      },
      {
        step: 3,
        title: "Select Model in Copilot Chat",
        desc: "Open Copilot Chat, click the model picker at the bottom → 'Manage Models...' → check the 9Router models to use.",
      },
    ],
  },
  opencode: {
    id: "opencode",
    name: "OpenCode",
    image: "/providers/opencode.png",
    color: "#E87040",
    description: "OpenCode AI Terminal Assistant",
    configType: "custom",
  },
  cowork: {
    id: "cowork",
    name: "Claude Cowork",
    image: "/providers/claude.png",
    color: "#D97757",
    description: "Claude Desktop Cowork (third-party inference)",
    configType: "custom",
  },
  hermes: {
    id: "hermes",
    name: "Hermes Agent",
    image: "/providers/hermes.png",
    color: "#8B5CF6",
    description: "Nous Research self-improving AI agent",
    configType: "custom",
    // Model slots Hermes supports besides the default ("model:" block).
    // "default" is not listed — the card renders it as the main model picker.
    // Mirrors the "auxiliary" defaults in hermes_cli/config_defaults.py (Hermes 0.21.5):
    // web_extract/session_search no longer call an LLM (their leftover blocks are ignored,
    // so exposing them only invites dead config), MoA slots are preset-driven and not listed.
    roles: [
      { id: "delegation", label: "Delegation (subagents)" },
      { id: "vision", label: "Vision" },
      { id: "compression", label: "Compression" },
      { id: "title_generation", label: "Title Generation" },
      { id: "approval", label: "Approval" },
      { id: "skills_hub", label: "Skills Hub" },
      { id: "mcp", label: "MCP" },
      { id: "review", label: "Review (/review subagent)" },
      { id: "memory_query_rewrite", label: "Memory Query Rewrite" },
      { id: "background_review", label: "Background Review" },
      { id: "curator", label: "Curator" },
      { id: "monitor", label: "Monitor" },
      { id: "tts_audio_tags", label: "TTS Audio Tags" },
      { id: "triage_specifier", label: "Triage Specifier" },
      { id: "kanban_decomposer", label: "Kanban Decomposer" },
      { id: "profile_describer", label: "Profile Describer" },
      { id: "goal_judge", label: "Goal Judge" },
    ],
  },
  droid: {
    id: "droid",
    name: "Factory Droid",
    image: "/providers/droid.png",
    color: "#00D4FF",
    description: "Factory Droid AI Assistant",
    configType: "custom",
  },
  cursor: {
    id: "cursor",
    name: "Cursor",
    image: "/providers/cursor.png",
    color: "#000000",
    description: "Cursor AI Code Editor",
    configType: "guide",
    requiresExternalUrl: true,
    notes: [
      { type: "warning", text: "Requires Cursor Pro account to use this feature." },
      { type: "cloudCheck", text: "Cursor routes requests through its own server, so local endpoint is not supported. Please enable Tunnel or Cloud Endpoint in Settings." },
    ],
    guideSteps: [
      { step: 1, title: "Open Settings", desc: "Go to Settings → Models" },
      { step: 2, title: "Enable OpenAI API", desc: "Enable \"OpenAI API key\" option" },
      { step: 3, title: "Base URL", value: "{{baseUrl}}", copyable: true },
      { step: 4, title: "API Key", type: "apiKeySelector" },
      { step: 5, title: "Add Custom Model", desc: "Click \"View All Model\" → \"Add Custom Model\"" },
      { step: 6, title: "Select Model", type: "modelSelector" },
    ],
  },
  cline: {
    id: "cline",
    name: "Cline",
    image: "/providers/cline.png",
    color: "#5B9BD5",
    description: "Cline AI Coding Assistant",
    configType: "custom",
  },
  kilo: {
    id: "kilo",
    name: "Kilo Code",
    image: "/providers/kilocode.png",
    color: "#FF6B6B",
    description: "Kilo Code AI Assistant",
    configType: "custom",
  },
  roo: {
    id: "roo",
    name: "Roo",
    image: "/providers/roo.png",
    color: "#FF6B6B",
    description: "Roo AI Assistant",
    configType: "guide",
    guideSteps: [
      { step: 1, title: "Open Settings", desc: "Go to Roo Settings panel" },
      { step: 2, title: "Select Provider", desc: "Choose API Provider → Ollama" },
      { step: 3, title: "Base URL", value: "{{baseUrl}}", copyable: true },
      { step: 4, title: "API Key", type: "apiKeySelector" },
      { step: 5, title: "Select Model", type: "modelSelector" },
    ],
  },
  continue: {
    id: "continue",
    name: "Continue",
    image: "/providers/continue.png",
    color: "#7C3AED",
    description: "Continue AI Assistant",
    configType: "guide",
    guideSteps: [
      { step: 1, title: "Open Config", desc: "Open Continue configuration file" },
      { step: 2, title: "API Key", type: "apiKeySelector" },
      { step: 3, title: "Select Model", type: "modelSelector" },
      { step: 4, title: "Add Model Config", desc: "Add the following configuration to your models array:" },
    ],
    codeBlock: {
      language: "json",
      code: `{
  "apiBase": "{{baseUrl}}",
  "title": "{{model}}",
  "model": "{{model}}",
  "provider": "openai",
  "apiKey": "{{apiKey}}"
}`,
    },
  },
  amp: {
    id: "amp",
    name: "Amp CLI",
    image: "/providers/amp.png",
    color: "#F97316",
    description: "Sourcegraph Amp coding assistant CLI",
    docsUrl: "/docs?section=cli-tools&tool=amp",
    configType: "guide",
    defaultCommand: "amp",
    modelAliases: ["g25p", "g25f", "cs45", "g54"],
    notes: [
      { type: "info", text: "Use 9Router model aliases to keep Amp shorthand mappings stable across provider updates." },
      { type: "warning", text: "Suggested shorthand examples: g25p → gemini/gemini-2.5-pro, g25f → gemini/gemini-2.5-flash, cs45 → cc/claude-sonnet-4-5-20250929." },
    ],
    guideSteps: [
      { step: 1, title: "Install Amp", desc: "Install the Amp CLI using the package manager supported by your environment." },
      { step: 2, title: "API Key", type: "apiKeySelector" },
      { step: 3, title: "Base URL", value: "{{baseUrl}}", copyable: true },
      { step: 4, title: "Select Model", type: "modelSelector" },
      { step: 5, title: "Add Shorthands", desc: "Map Amp shorthand names such as g25p or cs45 to 9Router aliases in your local config." },
    ],
    codeBlock: {
      language: "bash",
      code: `export OPENAI_API_KEY="{{apiKey}}"
export OPENAI_BASE_URL="{{baseUrl}}"
amp --model "{{model}}"
# Example shorthand aliases you can map locally:
# g25p -> gemini/gemini-2.5-pro
# cs45 -> cc/claude-sonnet-4-5-20250929`,
    },
  },
  qwen: {
    id: "qwen",
    name: "Qwen Code",
    image: "/providers/qwen.png",
    color: "#10B981",
    description: "Alibaba Qwen Code CLI — supports OpenAI, Anthropic & Gemini providers via 9Router",
    docsUrl: "https://qwenlm.github.io/qwen-code-docs/en/users/configuration/model-providers/",
    configType: "guide",
    defaultCommand: "qwen",
    notes: [
      { type: "info", text: "Qwen Code supports multiple provider types (openai, anthropic, gemini) via modelProviders in settings.json. 9Router works as an OpenAI-compatible endpoint." },
      { type: "info", text: "Any model available in 9Router can be used — not just Qwen models. Select from Qwen, Claude, Gemini, GPT, and more." },
      { type: "warning", text: "Config path: Linux/macOS ~/.qwen/settings.json • Windows %USERPROFILE%\\.qwen\\settings.json" },
      { type: "error", text: "Qwen OAuth free tier was discontinued on 2026-04-15. Use 9Router with alicode/openrouter/anthropic/gemini providers instead." },
    ],
    modelAliases: ["coder-model", "qwen3-coder-plus", "qwen3-coder-flash", "vision-model", "claude-sonnet-4-6", "claude-opus-4-6-thinking", "gemini-3-flash", "gemini-3.1-pro-high"],
    defaultModels: [
      { id: "coder-model", name: "Coder Model (Qwen 3.6 Plus)", alias: "coder-model", envKey: "OPENAI_MODEL", defaultValue: "coder-model", isTopLevel: true },
      { id: "qwen3-coder-plus", name: "Qwen 3 Coder Plus", alias: "qwen3-coder-plus", envKey: "OPENAI_MODEL", defaultValue: "qwen3-coder-plus" },
      { id: "qwen3-coder-flash", name: "Qwen 3 Coder Flash", alias: "qwen3-coder-flash", envKey: "OPENAI_MODEL", defaultValue: "qwen3-coder-flash" },
      { id: "vision-model", name: "Vision Model (Multimodal)", alias: "vision-model", envKey: "OPENAI_MODEL", defaultValue: "vision-model" },
      { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", alias: "claude-sonnet-4-6", envKey: "OPENAI_MODEL", defaultValue: "claude-sonnet-4-6" },
      { id: "claude-opus-4-6-thinking", name: "Claude Opus 4.6 Thinking", alias: "claude-opus-4-6-thinking", envKey: "OPENAI_MODEL", defaultValue: "claude-opus-4-6-thinking" },
      { id: "gemini-3.1-pro-high", name: "Gemini 3.1 Pro High", alias: "gemini-3.1-pro-high", envKey: "OPENAI_MODEL", defaultValue: "gemini-3.1-pro-high" },
      { id: "gemini-3-flash", name: "Gemini 3 Flash", alias: "gemini-3-flash", envKey: "OPENAI_MODEL", defaultValue: "gemini-3-flash" },
    ],
    guideSteps: [
      { step: 1, title: "Install Qwen Code", desc: "npm install -g @qwen-code/qwen-code" },
      { step: 2, title: "API Key", type: "apiKeySelector" },
      { step: 3, title: "Base URL", value: "{{baseUrl}}", copyable: true },
      { step: 4, title: "Select Model", type: "modelSelector" },
      { step: 5, title: "Save Config", desc: "Copy the JSON below to your ~/.qwen/settings.json file." },
    ],
    codeBlock: {
      language: "json",
      code: `{
  "security": {
    "auth": {
      "selectedType": "openai",
      "apiKey": "{{apiKey}}",
      "baseUrl": "{{baseUrl}}"
    }
  },
  "model": {
    "name": "{{model}}"
  }
}`,
    },
  },
  "mistral-vibe": {
    id: "mistral-vibe", name: "Mistral Vibe CLI", image: "/providers/mistral.png", color: "#F97316",
    description: "Use 9Router models and combos in Vibe and Vibe ACP.",
    configType: "custom", defaultCommand: "vibe", managedSettings: true,
    docsUrl: "https://docs.mistral.ai/studio/vibe", installCommand: "uv tool install mistral-vibe",
    setupNote: "Vibe reads the key from its private .env file. Restart Vibe after applying.",
  },
  aider: {
    id: "aider", name: "Aider", image: "/providers/aider.png", color: "#0D9488",
    description: "Choose a default model or combo for Aider pair programming.",
    configType: "custom", defaultCommand: "aider", managedSettings: true, singleModel: true,
    docsUrl: "https://aider.chat/docs/install.html", installCommand: "pipx install aider-chat",
    setupNote: "Aider loads the key from a separate private file. Project settings can override the home configuration.",
  },
  goose: {
    id: "goose", name: "Goose", image: "/providers/goose.png", color: "#EA580C",
    description: "Add 9Router as a custom OpenAI-compatible provider in Goose.",
    configType: "custom", defaultCommand: "goose", managedSettings: true, nativeKey: true,
    docsUrl: "https://block.github.io/goose/", installCommand: "brew install block-goose-cli",
    setupNote: "After applying, save your key for custom_9router in Goose or set CUSTOM_9ROUTER_API_KEY in its environment. Restore leaves your keyring unchanged.",
  },
  "cursor-cli": {
    id: "cursor-cli", name: "Cursor Agent CLI", image: "/providers/cursor.png", color: "#111827",
    description: "Connect Cursor Agent CLI to Cursor through a local forwarding endpoint.",
    configType: "custom", defaultCommand: "cursor-agent", managedSettings: true, nativeKey: true,
    docsUrl: "https://cursor.com/docs/cli",
    setupNote: "Use your own Cursor API key in CURSOR_API_KEY, not a 9Router key. The local relay forwards authenticated traffic only to Cursor. Only Cursor models are available. Requires a CLI version supporting CURSOR_API_ENDPOINT and HTTP/1.1.",
  },
  zed: {
    id: "zed", name: "Zed", image: "/providers/zed.png", color: "#2563EB",
    description: "Configure 9Router models and combos for Zed Agent.",
    configType: "custom", defaultCommand: "zed", managedSettings: true, nativeKey: true,
    docsUrl: "https://zed.dev/download", installCommand: "brew install --cask zed",
    setupNote: "After applying, open Zed → Settings → AI → LLM Providers → 9Router and save your API key. Zed stores the key in your system keychain. Restore leaves it unchanged.",
  },
  "deepseek-harness": {
    id: "deepseek-harness",
    name: "DeepSeek Harness",
    image: "/providers/deepseek.png",
    color: "#4D6BFE",
    description: "Use 9Router models and combos in DeepSeek Harness Web and Headless.",
    configType: "custom",
    defaultCommand: "dsh",
    docsUrl: "https://github.com/deepseek-ai/deepseek-harness",
    installCommand: "npm install -g @deepseek-ai/dsh",
    nodeRequirement: "Node.js 24.22.3–24.x or 26.13.1 and later",
  },
  "deepseek-tui": {
    id: "deepseek-tui",
    name: "DeepSeek TUI",
    image: "/providers/deepseek-tui.png",
    color: "#4D6BFE",
    description: "DeepSeek Terminal Coding Agent (Rust TUI)",
    docsUrl: "https://github.com/DeepSeek-TUI/DeepSeek-TUI",
    configType: "custom",
    defaultCommand: "deepseek",
    modelAliases: ["deepseek-v4-pro", "deepseek-v4-flash", "deepseek-chat", "deepseek-reasoner"],
    defaultModels: [
      { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", alias: "deepseek-v4-pro" },
      { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", alias: "deepseek-v4-flash" },
      { id: "deepseek-chat", name: "DeepSeek V3 Chat", alias: "deepseek-chat" },
    ],
    notes: [
      { type: "info", text: "DeepSeek TUI uses ~/.deepseek/config.toml for configuration. 9Router will update the provider to 'openai' mode with your base_url, api_key, and model." },
      { type: "warning", text: "Config path: Linux/macOS ~/.deepseek/config.toml • Windows %USERPROFILE%\\.deepseek\\config.toml" },
    ],
  },
  jcode: {
    id: "jcode",
    name: "jcode",
    image: "/providers/jcode.png",
    color: "#FF6B35",
    description: "High-performance Rust-based coding agent harness",
    configType: "custom",
    docsUrl: "https://github.com/1jehuang/jcode",
    notes: [
      {
        type: "info",
        text: "jcode is a Rust-based coding agent with semantic memory, multi-agent swarms, and extreme performance (27.8 MB RAM, 14ms boot)."
      },
      {
        type: "info",
        text: "Configure 9router as an OpenAI-compatible provider to route all jcode requests through 9router's optimization layer."
      },
      {
        type: "warning",
        text: "Requires jcode installed. Install via: curl -fsSL https://raw.githubusercontent.com/1jehuang/jcode/master/scripts/install.sh | bash"
      },
    ],
    defaultModels: [
      { id: "claude-opus-5", name: "Claude Opus 5", alias: "opus", defaultValue: "cc/claude-opus-5" },
      { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", alias: "sonnet", defaultValue: "cc/claude-sonnet-4-6" },
      { id: "gpt-6.1-sol", name: "GPT 6.1 Sol", alias: "gpt6", defaultValue: "cx/gpt-6.1-sol" },
      { id: "gemini-3.1-pro", name: "Gemini 3.1 Pro", alias: "gemini", defaultValue: "gemini/gemini-3.1-pro" },
    ],
  },
  "grok-build": {
    id: "grok-build",
    name: "Grok Build",
    image: "/providers/grok-cli.png",
    color: "#1DA1F2",
    description: "xAI Grok Build TUI coding agent",
    configType: "custom",
    docsUrl: "https://x.ai/cli",
    defaultCommand: "grok",
    notes: [
      {
        type: "info",
        text: "Grok Build uses ~/.grok/config.toml. 9Router writes a [model.9router] custom model and sets it as the default.",
      },
      {
        type: "info",
        text: "After Apply, run grok (or /model 9router) to use the routed model. Switch back anytime with /model grok-build.",
      },
      {
        type: "warning",
        text: "Config path: Linux/macOS ~/.grok/config.toml • Windows %USERPROFILE%\\.grok\\config.toml",
      },
    ],
  },
  devin: {
    id: "devin",
    name: "Devin CLI",
    image: "/providers/devin-cli.png",
    color: "#6366F1",
    description: "Cognition Devin CLI — local binary called by the Devin CLI provider via ACP/stdio",
    configType: "guide",
    installUrl: "https://cli.devin.ai",
    notes: [
      { type: "info", text: "This is a local dependency, not a routed CLI. The Devin CLI provider spawns `devin acp --agent-type summarizer` and relays its output." },
      { type: "warning", text: "Install the Devin CLI and run `devin auth login` — without it, the provider returns a spawn error on first request." },
    ],
    guideSteps: [
      { step: 1, title: "Install Devin CLI", desc: "Install via the official installer at cli.devin.ai.", docsUrl: "https://cli.devin.ai" },
      { step: 2, title: "Authenticate", desc: "Log in once so the binary stores its own credentials." },
      { step: 3, title: "Use the provider", desc: "Pick any Devin CLI model under the Providers tab — no API key field needed." },
    ],
    codeBlock: {
      language: "bash",
      code: `# Install Devin CLI (see https://cli.devin.ai for options)
devin auth login

# Verify detection (optional)
devin --version`,
    },
  },
  opendesign: {
    id: "opendesign",
    name: "OpenDesign",
    image: "/providers/opendesign.png",
    color: "#7C3AED",
    description: "OpenDesign — claude.ai/design open-sourced! Agent-native design skills pack",
    docsUrl: "https://github.com/manalkaff/opendesign",
    configType: "guide",
    notes: [
      { type: "info", text: "OpenDesign ships as a plugin/skills pack installed into Claude Code, Cursor, OpenAI Codex, Gemini CLI, or OpenCode. It inherits the host agent's model config, so once your host points at 9Router, /opendesign design sessions route through 9Router automatically — no extra env vars needed." },
      { type: "info", text: "Invoke with /opendesign <brief>. Covers decks, wireframes, interactive prototypes, design-system extraction, and brand systems, with a verifier subagent that checks output against the brief." },
    ],
    guideSteps: [
      { step: 1, title: "Install the plugin", desc: "Pick your host below and run the matching install command from the matrix." },
      { step: 2, title: "No config needed", desc: "OpenDesign runs inside your host agent and uses its model config. If the host already routes through 9Router, /opendesign traffic does too." },
      { step: 3, title: "Start designing", desc: "Invoke OpenDesign from your agent:", value: "/opendesign make a pitch deck for a seed-stage AI company, 10 slides", copyable: true },
    ],
    codeBlock: {
      language: "bash",
      code: `# Claude Code
/plugin marketplace add manalkaff/opendesign
/plugin install opendesign@opendesign

# Cursor
/add-plugin opendesign

# OpenAI Codex CLI
/plugins   # search "opendesign" -> Install Plugin

# OpenAI Codex App
# Plugins sidebar -> OpenDesign (Design section) -> +

# Gemini CLI
gemini extensions install https://github.com/manalkaff/opendesign

# OpenCode
# Fetch and follow .opencode/INSTALL.md from the repo`,
    },
  },
  pi: {
    id: "pi",
    name: "Pi (pi-coding-agent)",
    image: "/providers/pi.svg",
    color: "#6366F1",
    description: "Pi coding agent — minimal, extensible agent harness (pi.dev)",
    configType: "custom",
    docsUrl: "https://pi.dev",
    notes: [
      {
        type: "info",
        text: "Pi uses ~/.pi/agent/models.json. 9Router is configured under providers.9router as an OpenAI-compatible endpoint.",
      },
    ],
  },
  omp: {
    id: "omp",
    name: "Oh My Pi",
    image: "/providers/omp.png",
    color: "#EC4899",
    description: "Oh My Pi terminal AI agent with auto-discovery support",
    configType: "custom",
    docsUrl: "https://github.com/can1357/oh-my-pi",
    notes: [
      {
        type: "info",
        text: "Oh My Pi uses ~/.omp/agent/models.yml and agent.db. 9Router is configured with proxy discovery so all models appear automatically under /model.",
      },
    ],
  },
  crush: {
    id: "crush",
    name: "Crush",
    image: "/providers/crush.png",
    color: "#FB923C",
    description: "Charm Crush terminal AI coding agent",
    configType: "custom",
    docsUrl: "https://github.com/charmbracelet/crush",
    notes: [
      {
        type: "info",
        text: "Crush uses ~/.config/crush/crush.json. 9Router registers as an openai-compat provider.",
      },
    ],
  },
  forge: {
    id: "forge",
    name: "ForgeCode",
    image: "/providers/forge.png",
    color: "#EAB308",
    description: "Antinomy HQ ForgeCode agent harness",
    configType: "custom",
    docsUrl: "https://github.com/antinomyhq/forge",
    notes: [
      {
        type: "info",
        text: "ForgeCode uses ~/.forge/config.toml. 9Router updates the [openai] section with your baseUrl, apiKey, and model.",
      },
    ],
  },
  smelt: {
    id: "smelt",
    name: "Smelt",
    image: "/providers/smelt.svg",
    color: "#EF4444",
    description: "Smelt terminal AI coding assistant",
    configType: "custom",
    docsUrl: "https://github.com/leonardcser/smelt",
    notes: [
      {
        type: "info",
        text: "Smelt uses ~/.smelt/config.json for OpenAI-compatible endpoint configuration.",
      },
    ],
  },
  codewhale: {
    id: "codewhale",
    name: "CodeWhale",
    image: "/providers/codewhale.svg",
    color: "#4F46E5",
    description: "CodeWhale terminal coding agent (successor to DeepSeek TUI)",
    configType: "custom",
    docsUrl: "https://github.com/Hmbown/CodeWhale",
    notes: [
      {
        type: "info",
        text: "CodeWhale uses ~/.codewhale/config.toml. 9Router configures the [openai] provider with your base_url, api_key, and model.",
      },
    ],
  },
  // HIDDEN: gemini-cli
  // "gemini-cli": {
  //   id: "gemini-cli",
  //   name: "Gemini CLI",
  //   icon: "terminal",
  //   color: "#4285F4",
  //   description: "Google Gemini CLI",
  //   configType: "env",
  //   envVars: {
  //     baseUrl: "GEMINI_API_BASE_URL",
  //     model: "GEMINI_MODEL",
  //   },
  //   defaultModels: [
  //     { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", alias: "pro" },
  //     { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", alias: "flash" },
  //   ],
  // },
};

// Get all provider models for mapping dropdown
export const getProviderModelsForMapping = (providers) => {
  const result = [];
  providers.forEach(conn => {
    if (conn.isActive && (conn.testStatus === "active" || conn.testStatus === "success")) {
      result.push({
        connectionId: conn.id,
        provider: conn.provider,
        name: conn.name,
        models: conn.models || [],
      });
    }
  });
  return result;
};
