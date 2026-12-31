
// All intercepted domains + URL patterns per tool

const fs = require("fs");

const IS_DEV = process.env.NODE_ENV === "development";

// Resolve lsof absolute path
const LSOF_BIN = (() => {
  if (process.platform === "win32") return null;

  for (const p of ["/usr/sbin/lsof", "/usr/bin/lsof", "/sbin/lsof"]) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // Try next path
    }
  }

  return "lsof";
})();

const TARGET_HOSTS = [
  "daily-cloudcode-pa.googleapis.com",
  "cloudcode-pa.googleapis.com",
  "api.individual.githubcopilot.com",
  "q.us-east-1.amazonaws.com",
  "codewhisperer.us-east-1.amazonaws.com",
  "runtime.us-east-1.kiro.dev",
  "api2.cursor.sh",
];

const URL_PATTERNS = {
  antigravity: [":generateContent", ":streamGenerateContent"],
  copilot: ["/chat/completions", "/v1/messages", "/responses"],
  kiro: ["/generateAssistantResponse"],
  cursor: ["/BidiAppend", "/RunSSE", "/RunPoll", "/Run"],
};

/**
 * Whether this request is a chat turn we should intercept.
 */
function isChatRequest(tool, req) {
  const patterns = URL_PATTERNS[tool] || [];

  if (patterns.some((p) => (req.url || "").includes(p))) {
    return true;
  }

  if (tool === "kiro") {
    const target = String(req.headers?.["x-amz-target"] || "");
    return target.includes("GenerateAssistantResponse");
  }

  return false;
}

/**
 * Antigravity model aliases.
 *
 * Canonical alias names must exist in the mitmAlias database.
 * Unknown models should pass through rather than being silently
 * redirected to an unrelated model.
 *
 * Gemini 4:
 * Neon, Carbon, Helium, Hydrogen, Argon.
 *
 * Gemini 3:
 * 3.8 Flash, 3.7 Flash, 3.6 Flash, 3.1 Pro.
 *
 * Claude:
 * Sonnet 5.5, Opus 5.5.
 */
const MODEL_SYNONYMS = {
  antigravity: {
    // --------------------------------------------------
    // Gemini 4 Neon
    // --------------------------------------------------
    "gemini-4-neon": "gemini-4-neon-high",
    "gemini-4-neon-low": "gemini-4-neon-low",
    "gemini-4-neon-medium": "gemini-4-neon-medium",
    "gemini-4-neon-high": "gemini-4-neon-high",
    "gemini-4-neon-xhigh": "gemini-4-neon-xhigh",
    "gemini-neon": "gemini-4-neon-high",

    // --------------------------------------------------
    // Gemini 4 Carbon
    // --------------------------------------------------
    "gemini-4-carbon": "gemini-4-carbon-medium",
    "gemini-4-carbon-low": "gemini-4-carbon-low",
    "gemini-4-carbon-medium": "gemini-4-carbon-medium",
    "gemini-4-carbon-high": "gemini-4-carbon-high",
    "gemini-carbon": "gemini-4-carbon-medium",

    // --------------------------------------------------
    // Gemini 4 Helium
    // --------------------------------------------------
    "gemini-4-helium": "gemini-4-helium-high",
    "gemini-4-helium-low": "gemini-4-helium-low",
    "gemini-4-helium-medium": "gemini-4-helium-medium",
    "gemini-4-helium-high": "gemini-4-helium-high",
    "gemini-4-helium-xhigh": "gemini-4-helium-xhigh",
    "gemini-helium": "gemini-4-helium-high",

    // --------------------------------------------------
    // Gemini 4 Hydrogen
    // --------------------------------------------------
    "gemini-4-hydrogen": "gemini-4-hydrogen-high",
    "gemini-4-hydrogen-low": "gemini-4-hydrogen-low",
    "gemini-4-hydrogen-medium": "gemini-4-hydrogen-medium",
    "gemini-4-hydrogen-high": "gemini-4-hydrogen-high",
    "gemini-4-hydrogen-xhigh": "gemini-4-hydrogen-xhigh",
    "gemini-hydrogen": "gemini-4-hydrogen-high",

    // Legacy Hydrogen name
    "gemini-4-hydrogen-medium-thinking": "gemini-4-hydrogen-medium",

    // --------------------------------------------------
    // Gemini 4 Argon
    // --------------------------------------------------
    "gemini-4-argon": "gemini-4-argon-medium",
    "gemini-4-argon-low": "gemini-4-argon-low",
    "gemini-4-argon-medium": "gemini-4-argon-medium",
    "gemini-4-argon-high": "gemini-4-argon-high",
    "gemini-argon": "gemini-4-argon-medium",

    // --------------------------------------------------
    // Orchestrator
    // --------------------------------------------------
    // Intentionally NOT aliased.
    // Orchestrator manages planner/executor selection itself.

    // --------------------------------------------------
    // Gemini 3.8 Flash
    // --------------------------------------------------
    "gemini-default": "gemini-3.8-flash-medium",
    "gemini-3.8-flash": "gemini-3.8-flash-medium",
    "gemini-3.8-flash-low": "gemini-3.8-flash-low",
    "gemini-3.8-flash-medium": "gemini-3.8-flash-medium",
    "gemini-3.8-flash-high": "gemini-3.8-flash-high",

    // --------------------------------------------------
    // Gemini 3.7 Flash
    // --------------------------------------------------
    "gemini-3.7-flash": "gemini-3.7-flash-medium",
    "gemini-3.7-flash-low": "gemini-3.7-flash-low",
    "gemini-3.7-flash-medium": "gemini-3.7-flash-medium",
    "gemini-3.7-flash-high": "gemini-3.7-flash-high",

    // --------------------------------------------------
    // Gemini 3.6 Flash
    // --------------------------------------------------
    "gemini-3.6-flash": "gemini-3.6-flash-medium",
    "gemini-3.6-flash-low": "gemini-3.6-flash-low",
    "gemini-3.6-flash-medium": "gemini-3.6-flash-medium",
    "gemini-3.6-flash-high": "gemini-3.6-flash-high",

    // --------------------------------------------------
    // Legacy Gemini 3.5 aliases
    // --------------------------------------------------
    "gemini-3.5-flash-high": "gemini-3.8-flash-high",
    "gemini-3.5-flash-medium": "gemini-3.8-flash-medium",
    "gemini-3.5-flash-low": "gemini-3.8-flash-low",
    "gemini-3.5-flash-extra-low": "gemini-3.8-flash-low",

    // --------------------------------------------------
    // Gemini 3.1 Pro
    // --------------------------------------------------
    "gemini-3.1-pro": "gemini-pro-agent",
    "gemini-3.1-pro-high": "gemini-pro-agent",
    "gemini-3.1-pro-low": "gemini-3.1-pro-low",
    "gemini-3-pro-high": "gemini-pro-agent",
    "gemini-3-pro-low": "gemini-3.1-pro-low",

    // --------------------------------------------------
    // Claude Sonnet 5.5
    // --------------------------------------------------
    "claude-sonnet-5-5": "claude-sonnet-5-5",
    "claude-sonnet-5.5": "claude-sonnet-5-5",

    "claude-sonnet-5-5-low": "claude-sonnet-5-5-low",
    "claude-sonnet-5-5-medium": "claude-sonnet-5-5-medium",
    "claude-sonnet-5-5-high": "claude-sonnet-5-5-high",
    "claude-sonnet-5-5-max": "claude-sonnet-5-5-max",

    "claude-sonnet-5.5-low": "claude-sonnet-5-5-low",
    "claude-sonnet-5.5-medium": "claude-sonnet-5-5-medium",
    "claude-sonnet-5.5-high": "claude-sonnet-5-5-high",
    "claude-sonnet-5.5-max": "claude-sonnet-5-5-max",

    "claude-sonnet-5-5-thinking": "claude-sonnet-5-5",
    "claude-sonnet-5.5-thinking": "claude-sonnet-5-5",

    // --------------------------------------------------
    // Claude Opus 5.5
    // --------------------------------------------------
    "claude-opus-5-5": "claude-opus-5-5",
    "claude-opus-5.5": "claude-opus-5-5",

    "claude-opus-5-5-low": "claude-opus-5-5-low",
    "claude-opus-5-5-medium": "claude-opus-5-5-medium",
    "claude-opus-5-5-high": "claude-opus-5-5-high",
    "claude-opus-5-5-max": "claude-opus-5-5-max",

    "claude-opus-5.5-low": "claude-opus-5-5-low",
    "claude-opus-5.5-medium": "claude-opus-5-5-medium",
    "claude-opus-5.5-high": "claude-opus-5-5-high",
    "claude-opus-5.5-max": "claude-opus-5-5-max",

    "claude-opus-5-5-thinking": "claude-opus-5-5",
    "claude-opus-5.5-thinking": "claude-opus-5-5",
  },
};

/**
 * Pattern fallback.
 *
 * Order is important:
 * 1. Special models
 * 2. Gemini 4
 * 3. Gemini 3
 * 4. Claude
 *
 * Do not use a generic "flash" fallback for unknown models.
 */
const MODEL_PATTERNS = {
  antigravity: [
    // --------------------------------------------------
    // Gemini 4 Neon
    // --------------------------------------------------
    {
      match: /gemini.*neon.*(?:xhigh|extra)/i,
      alias: "gemini-4-neon-xhigh",
    },
    {
      match: /gemini.*neon.*low/i,
      alias: "gemini-4-neon-low",
    },
    {
      match: /gemini.*neon.*medium/i,
      alias: "gemini-4-neon-medium",
    },
    {
      match: /gemini.*neon/i,
      alias: "gemini-4-neon-high",
    },

    // --------------------------------------------------
    // Gemini 4 Carbon
    // --------------------------------------------------
    {
      match: /gemini.*carbon.*low/i,
      alias: "gemini-4-carbon-low",
    },
    {
      match: /gemini.*carbon.*high/i,
      alias: "gemini-4-carbon-high",
    },
    {
      match: /gemini.*carbon/i,
      alias: "gemini-4-carbon-medium",
    },

    // --------------------------------------------------
    // Gemini 4 Helium
    // --------------------------------------------------
    {
      match: /gemini.*helium.*(?:xhigh|extra)/i,
      alias: "gemini-4-helium-xhigh",
    },
    {
      match: /gemini.*helium.*low/i,
      alias: "gemini-4-helium-low",
    },
    {
      match: /gemini.*helium.*medium/i,
      alias: "gemini-4-helium-medium",
    },
    {
      match: /gemini.*helium/i,
      alias: "gemini-4-helium-high",
    },

    // --------------------------------------------------
    // Gemini 4 Hydrogen
    // --------------------------------------------------
    {
      match: /gemini.*hydrogen.*(?:xhigh|extra)/i,
      alias: "gemini-4-hydrogen-xhigh",
    },
    {
      match: /gemini.*hydrogen.*low/i,
      alias: "gemini-4-hydrogen-low",
    },
    {
      match: /gemini.*hydrogen.*medium/i,
      alias: "gemini-4-hydrogen-medium",
    },
    {
      match: /gemini.*hydrogen/i,
      alias: "gemini-4-hydrogen-high",
    },

    // --------------------------------------------------
    // Gemini 4 Argon
    // --------------------------------------------------
    {
      match: /gemini.*argon.*low/i,
      alias: "gemini-4-argon-low",
    },
    {
      match: /gemini.*argon.*high/i,
      alias: "gemini-4-argon-high",
    },
    {
      match: /gemini.*argon/i,
      alias: "gemini-4-argon-medium",
    },

    // --------------------------------------------------
    // Orchestrator: never map to a single model
    // --------------------------------------------------

    // --------------------------------------------------
    // Gemini 3.8 Flash
    // --------------------------------------------------
    {
      match: /gemini.*3[.-]8.*flash.*(?:extra|xhigh)/i,
      alias: "gemini-3.8-flash-high",
    },
    {
      match: /gemini.*3[.-]8.*flash.*low/i,
      alias: "gemini-3.8-flash-low",
    },
    {
      match: /gemini.*3[.-]8.*flash.*medium/i,
      alias: "gemini-3.8-flash-medium",
    },
    {
      match: /gemini.*3[.-]8.*flash/i,
      alias: "gemini-3.8-flash-high",
    },

    // --------------------------------------------------
    // Gemini 3.7 Flash
    // --------------------------------------------------
    {
      match: /gemini.*3[.-]7.*flash.*low/i,
      alias: "gemini-3.7-flash-low",
    },
    {
      match: /gemini.*3[.-]7.*flash.*medium/i,
      alias: "gemini-3.7-flash-medium",
    },
    {
      match: /gemini.*3[.-]7.*flash/i,
      alias: "gemini-3.7-flash-high",
    },

    // --------------------------------------------------
    // Gemini 3.6 Flash
    // --------------------------------------------------
    {
      match: /gemini.*3[.-]6.*flash.*low/i,
      alias: "gemini-3.6-flash-low",
    },
    {
      match: /gemini.*3[.-]6.*flash.*medium/i,
      alias: "gemini-3.6-flash-medium",
    },
    {
      match: /gemini.*3[.-]6.*flash/i,
      alias: "gemini-3.6-flash-high",
    },

    // --------------------------------------------------
    // Gemini 3.1 Pro
    // --------------------------------------------------
    {
      match: /gemini.*3[.-]1.*pro.*low/i,
      alias: "gemini-3.1-pro-low",
    },
    {
      match: /gemini.*3[.-]1.*pro|gemini.*pro/i,
      alias: "gemini-pro-agent",
    },

    // --------------------------------------------------
    // Claude Opus 5.5
    // --------------------------------------------------
    {
      match: /opus.*5[.-]5.*max|5[.-]5.*opus.*max/i,
      alias: "claude-opus-5-5-max",
    },
    {
      match: /opus.*5[.-]5.*high|5[.-]5.*opus.*high/i,
      alias: "claude-opus-5-5-high",
    },
    {
      match: /opus.*5[.-]5.*medium|5[.-]5.*opus.*medium/i,
      alias: "claude-opus-5-5-medium",
    },
    {
      match: /opus.*5[.-]5.*low|5[.-]5.*opus.*low/i,
      alias: "claude-opus-5-5-low",
    },
    {
      match: /opus.*5[.-]5/i,
      alias: "claude-opus-5-5",
    },

    // --------------------------------------------------
    // Claude Sonnet 5.5
    // --------------------------------------------------
    {
      match: /sonnet.*5[.-]5.*max|5[.-]5.*sonnet.*max/i,
      alias: "claude-sonnet-5-5-max",
    },
    {
      match: /sonnet.*5[.-]5.*high|5[.-]5.*sonnet.*high/i,
      alias: "claude-sonnet-5-5-high",
    },
    {
      match: /sonnet.*5[.-]5.*medium|5[.-]5.*sonnet.*medium/i,
      alias: "claude-sonnet-5-5-medium",
    },
    {
      match: /sonnet.*5[.-]5.*low|5[.-]5.*sonnet.*low/i,
      alias: "claude-sonnet-5-5-low",
    },
    {
      match: /sonnet.*5[.-]5/i,
      alias: "claude-sonnet-5-5",
    },
  ],
};

/**
 * Models that must NEVER be remapped.
 *
 * Tab autocomplete is latency-critical.
 * Orchestrator is a planner/executor system, not a regular model.
 */
const MODEL_NO_MAP = {
  antigravity: [
    /^tab[_-]/i,
    /^orchestrator(?:$|[-_])/i,
  ],
};

// URL substrings that should NOT be dumped to file
const LOG_BLACKLIST_URL_PARTS = [
  "recordCodeAssistMetrics",
  "recordTrajectoryAnalytics",
  "fetchAdminControls",
  "listExperiments",
  "fetchUserInfo",
];

function getToolForHost(host) {
  const h = (host || "").split(":")[0];

  if (h === "api.individual.githubcopilot.com") {
    return "copilot";
  }

  if (
    h === "daily-cloudcode-pa.googleapis.com" ||
    h === "cloudcode-pa.googleapis.com"
  ) {
    return "antigravity";
  }

  if (
    h === "q.us-east-1.amazonaws.com" ||
    h === "codewhisperer.us-east-1.amazonaws.com" ||
    h === "runtime.us-east-1.kiro.dev"
  ) {
    return "kiro";
  }

  if (h === "api2.cursor.sh") {
    return "cursor";
  }

  return null;
}

function isBinaryData(buffer) {
  if (!buffer || buffer.length === 0) {
    return false;
  }

  const sample = buffer.slice(0, Math.min(100, buffer.length));
  let nonPrintable = 0;

  for (let i = 0; i < sample.length; i++) {
    const byte = sample[i];

    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0A && byte !== 0x0D) {
      nonPrintable++;
    }

    if (byte > 0x7E) {
      nonPrintable++;
    }
  }

  return nonPrintable / sample.length > 0.3;
}

/**
 * Extract model from:
 * - URL path (Gemini)
 * - JSON body (OpenAI / Anthropic)
 * - Kiro conversationState
 *
 * Handles Gemini tiered model IDs.
 */
function extractModel(url, body) {
  const safeUrl = String(url || "");
  const urlMatch = safeUrl.match(/\/models\/([^/:?]+)/);
  const urlModel = urlMatch?.[1] || null;

  if (!body || !Buffer.isBuffer(body) || body.length === 0) {
    return urlModel;
  }

  if (isBinaryData(body)) {
    return urlModel;
  }

  try {
    const parsed = JSON.parse(body.toString("utf8"));

    if (parsed.conversationState) {
      return (
        parsed.conversationState.currentMessage
          ?.userInputMessage?.modelId || urlModel
      );
    }

    const model = urlModel || parsed.model || null;

    if (!model) {
      return null;
    }

    const cleanModelName = String(model).replace(/^models\//, "");

    // Gemini tiered Flash models
    const tieredMatch = cleanModelName.match(
      /^gemini-(3[.-][678])-flash-tiered$/i
    );

    if (tieredMatch) {
      const ver = tieredMatch[1].replace(".", "-");

      const rawLevel =
        parsed.request?.generationConfig?.thinkingConfig?.thinkingLevel ||
        parsed.generationConfig?.thinkingConfig?.thinkingLevel;

      const normalizedLevel = String(rawLevel || "medium").toLowerCase();

      const level = ["high", "medium", "low"].includes(normalizedLevel)
        ? normalizedLevel
        : "medium";

      return `gemini-${ver}-flash-${level}`;
    }

    // Preserve all other model identifiers.
    return cleanModelName;
  } catch {
    return urlModel;
  }
}

module.exports = {
  IS_DEV,
  LSOF_BIN,
  TARGET_HOSTS,
  URL_PATTERNS,
  MODEL_SYNONYMS,
  MODEL_PATTERNS,
  MODEL_NO_MAP,
  LOG_BLACKLIST_URL_PARTS,
  getToolForHost,
  isChatRequest,
  extractModel,
};
