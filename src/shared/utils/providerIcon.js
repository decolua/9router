// Provider icon paths under /public/providers.
// Alias related brands; session-cache 404s so one miss never spams again.

const ICON_ALIASES = {
  // MiMoCode Free wears the Xiaomi Tokenplan mark, same as xiaomi-tokenplan
  mimocode: "xiaomi-tokenplan",
  "mimocode-free": "xiaomi-tokenplan",
  "mimo-auto": "xiaomi-tokenplan",
  "gweb": "gemini",
  "dsw": "deepseek",
  "ocz": "opencode",
  "oc2": "opencode",
  "pa": "perplexity",
  "gitlab-duo": "gitlab",
  "vercel": "vercel",
  adcode: "adcode",
  adc: "adcode",
  "ollamasearch": "ollama",
  // ChatGPT Web wears the OpenAI mark, shipped locally as chatgpt.png
  "cg": "chatgpt",
  // QwenCloud is Alibaba's hosted Qwen endpoint; it wears the Qwen mark
  qwencloud: "qwen",
  // MiniMax Code rides the existing MiniMax brand mark
  "mm": "minimax",
  "mmg": "minimax",
  zcode: "glm",
  // Free-tier twins ship without their own art; borrow the base brand mark
  "gemini-free": "gemini",
  "freepi-search": "freepi",
  // New specialized providers and their brand aliases
  tagflow: "adcode",
  "gpt-me": "gptme",
  "gpt6-me": "gptme",
  "gptme-web": "gptme",
  kepler: "ovh",
  "ovh-kepler": "ovh",
  "kepler-ai": "ovh",
  "freebuff-code": "freebuffcode",
  fbcode: "freebuffcode",
  "kilo-free": "kfree",
  "fp-search": "freepi",
  "qianfan": "baidu",
  "ernie": "baidu",
  "hunyuan": "tencent",
};

const TYPE_PREFIX_ALIASES = {
  "openai-compatible-": "openai",
  "anthropic-compatible-": "anthropic",
  "custom-embedding-": "selfhostedembedding",
};

// Runtime only - first 404 remembers id for the whole session
const failedIds = new Set();

function normalizeId(providerId) {
  if (!providerId || typeof providerId !== "string") return "";
  return providerId.trim().toLowerCase();
}

/** Resolve icon file id (after alias). Empty if previously failed this session. */
export function resolveProviderIconId(providerId) {
  const id = normalizeId(providerId);
  if (!id) return "";
  if (failedIds.has(id)) return "";
  let aliased = ICON_ALIASES[id] || id;
  for (const [prefix, target] of Object.entries(TYPE_PREFIX_ALIASES)) {
    if (aliased.startsWith(prefix)) {
      aliased = target;
      break;
    }
  }
  if (failedIds.has(aliased)) return "";
  return aliased;
}

/** `/providers/{id}.png` or null when previously failed. */
export function getProviderIconSrc(providerId) {
  const id = resolveProviderIconId(providerId);
  return id ? `/providers/v10/${id}.png` : null;
}

/** Call from img onError so later mounts skip the request. */
export function markProviderIconMissing(providerId) {
  const id = normalizeId(providerId);
  if (id) failedIds.add(id);
  const aliased = ICON_ALIASES[id];
  if (aliased) failedIds.add(aliased);
}
