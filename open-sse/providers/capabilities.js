// Model capabilities — what each model can read/do beyond plain text.
//
// Fallback order (first match wins), result merged over DEFAULT_CAPABILITIES:
//   1. PROVIDER_CAPABILITIES[provider][model]  — provider-specific override
//   2. MODEL_CAPABILITIES[model]               — canonical exact id (handles exceptions)
//   3. PATTERN_CAPABILITIES                     — glob match, ordered specific -> generic
//   4. DEFAULT_CAPABILITIES                     — safe floor (always returned)
//
// Three extra layers then refine the result:
//   • the synced catalog — modalities keyed by model, limits keyed by provider
//     + model, refreshed from models.dev in the background. It reads a file, so
//     the server installs it via setCatalogSource(); this module stays free of
//     node:fs because the dashboard bundles it into the browser too.
//   • the caps the user declared for a custom model — "Add custom model" saves a
//     checkbox per capability next to the model. They live in the database, so
//     the server installs that reader via setCustomCapsSource() as well.
//   • visionPatterns.js — name-based vision detection, last resort so a model
//     nobody has catalogued yet still accepts images.
// Modalities only ever turn a capability ON. Limits from the catalog overlay
// the canonical exact entry (step 2) so a gateway-specific models.dev delta
// (Copilot's 32k Claude output, etc.) actually publishes. Step 1 still
// short-circuits: a hand-written PROVIDER_CAPABILITIES truncation is the
// gateway's own number and must not be overwritten.
//
// ── HOW TO ADD / UPDATE A MODEL ──────────────────────────────────────
// Authoritative data source: https://models.dev/api.json (145 providers, 4000+
// models, MIT). Each model exposes the exact fields we map below:
//   modalities.input  ["text","image","pdf","audio","video"] -> vision / pdf / audioInput / videoInput
//   modalities.output ["text","image","audio"]               -> imageOutput / audioOutput
//   reasoning   -> reasoning      tool_call    -> tools
//   limit.context -> contextWindow   limit.output -> maxOutput
// Look up the model id, then:
//   • If a PATTERN below already covers it correctly -> nothing to do.
//   • If it is an exception (pattern would mis-match) -> add an exact entry to
//     MODEL_CAPABILITIES (only the fields that differ from DEFAULT).
//   • If a whole new family -> add an ordered PATTERN (specific before generic).
// NOTE: models.dev has NO "search" flag (web search is a runtime tool, not a
// model spec); set `search` from vendor docs (Claude 4.x+, GPT-5.x/4o, Gemini
// 2.0+, Grok, Perplexity). Verify with: curl -s https://models.dev/api.json

import { AG_HELIUM_MODELS } from "../config/models.js";
import { matchPattern } from "./pricing.js";
import { looksLikeVisionModel } from "./visionPatterns.js";
import {
  CODEBUDDY_STATIC_CAPABILITIES,
  normalizeCodeBuddyProvider,
} from "./codebuddyCatalog.js";

/**
 * Safe floor — every resolved result is merged over this so consumers
 * never need null-checks. Most modern LLMs meet these limits.
 */
export const DEFAULT_CAPABILITIES = {
  // input modalities
  vision: false,        // read images
  pdf: false,           // read PDF / documents
  audioInput: false,    // read audio
  videoInput: false,    // read video
  // output modalities
  imageOutput: false,   // generate images
  audioOutput: false,   // generate audio
  // features
  search: false,        // built-in web search tool / grounding
  tools: true,          // function / tool calling
  reasoning: false,     // thinking / reasoning
  // thinking wire format (only meaningful when reasoning:true). null → derive from transport.format.
  // enum: openai|claude-adaptive|claude-budget|gemini-level|gemini-budget|zai|qwen|deepseek|kimi|minimax|hunyuan|step|nous
  thinkingFormat: null,
  thinkingCanDisable: true,  // false → model cannot turn thinking off (clamp to min instead of disable)
  thinkingRange: null,       // { min, max } for budget formats; null = no clamp
  thinkingEffortSupported: false, // Accepts explicit effort on endpoints that normally drop it.
  // limits (tokens)
  contextWindow: 200000,
  maxOutput: 64000,
};

// User-added model metadata can carry dashboard service kinds instead of the
// runtime capability names used here. Map those typed model kinds into input /
// output capabilities so custom vision models are not treated as text-only.
const SERVICE_KIND_CAPABILITIES = {
  imageToText: { vision: true },
  image: { imageOutput: true },
  stt: { audioInput: true },
  tts: { audioOutput: true },
  embedding: { tools: false },
};

export function capabilitiesFromServiceKind(kind) {
  return SERVICE_KIND_CAPABILITIES[kind] || null;
}

const CLAUDE_5_6_CAPS = { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false };
const GEMINI_LONG_DECODE_CAPS = { vision: true, pdf: true, audioInput: true, videoInput: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 65536, longDecode: true };
const AG_HELIUM_CAPS = { ...GEMINI_LONG_DECODE_CAPS, contextWindow: 524288, longDecode: false };

/**
 * Canonical exact-id overrides — used for exceptions that patterns would
 * otherwise mis-match. Only declare deltas vs DEFAULT.
 */
export const MODEL_CAPABILITIES = {
  "sensenova-6.8-flash-lite": {
    vision: true,
    reasoning: true,
    thinkingFormat: "openai",
    contextWindow: 1000000,
    maxOutput: 131072,
  },
  // Claude Fable 5.2/5.1, Opus 5.5/5, 4.6/4.7/4.8, and Kiro Sonnet 5 have 1M context + adaptive thinking (override generic claude pattern)
  "claude-fable-5-2": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 128000 },
  // Claude Code CLI rows. Keyed here rather than under the provider, because
  // the dashboard addresses them through the registry's `ccli` alias
  // (`ccli/claude-cli-opus-1m`) and a provider-scoped entry is only found
  // under the canonical id — which is how a 1M model came to be advertised
  // with the generic 200k default.
  //
  // Figures from the CLI's own `modelUsage` report on 2.1.280: every current
  // Claude model already answers with a 1M window, so the [1m] suffix no
  // longer changes the size and plain opus was understated too. Only haiku is
  // smaller. claude-cli-default is left to the floor deliberately — it is
  // whatever the account is configured for, which this server cannot know.
  "claude-cli-opus": { vision: true, reasoning: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-cli-opus-1m": { vision: true, reasoning: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  // Opus plans and Sonnet executes, so the planner's window is the binding one.
  "claude-cli-opusplan": { vision: true, reasoning: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-cli-sonnet": { vision: true, reasoning: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 64000 },
  "claude-cli-sonnet-1m": { vision: true, reasoning: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 64000 },
  "claude-cli-fable": { vision: true, reasoning: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 64000 },
  "claude-cli-haiku": { vision: true, reasoning: true, thinkingFormat: "claude-adaptive", contextWindow: 200000, maxOutput: 32000 },
  "claude-cli-default": { vision: true, reasoning: true, thinkingFormat: "claude-adaptive" },
  "claude-fable-5-1": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 128000 },
  // Haiku 5.5 is adaptive-only, like the rest of the 5.x line; the *claude*haiku-5*
  // pattern below still describes the extended-thinking shape and would 400 on the
  // Claude API ("thinking.type.enabled" is not supported for this model).
  "claude-haiku-5-5": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  // Claude Opus 5.5 / Sonnet 5.5 dotted ids: Kiro preview (rateMultiplier: 2.0, 1M context) (#4410),
  // GitHub Copilot and Token Harbor. Same models as the dashed rows below, so the same 400s
  // apply: Opus 5.5 rejects thinking.type "disabled", Sonnet 5.5 takes "between_tools" in its
  // place, and both reject forced tool_choice (any/tool).
  "claude-opus-5.5":                   { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  "claude-opus-5.5-thinking":          { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  "claude-opus-5.5-agentic":           { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  "claude-opus-5.5-thinking-agentic":  { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  "claude-sonnet-5.5":                 { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
  "claude-opus-5-6": CLAUDE_5_6_CAPS,
  "claude-sonnet-5-6": CLAUDE_5_6_CAPS,
  // Opus 5.5 rejects thinking.type "disabled" and forced tool_choice (any/tool) with 400.
  "claude-opus-5-5":                   { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  "claude-opus-5-5-thinking":          { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  "claude-opus-5-5-max":         { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  "claude-opus-5-5-high":              { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  "claude-opus-5-5-medium":            { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  "claude-opus-5-5-low":               { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  "claude-opus-5":     { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-5-thinking": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-5-agentic": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-5-thinking-agentic": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4.6":   { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4.7":   { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4-7":   { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4.8":   { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4-6":   { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4-8":   { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4.8-thinking": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4-8-thinking": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-sonnet-4.6": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-sonnet-4-6": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  // Sonnet 5.5 rejects thinking.type "disabled" (use "between_tools") and forced tool_choice (any/tool).
  "claude-sonnet-5-5": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
  "claude-sonnet-5-5-thinking": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
  "claude-sonnet-5-5-max":       { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
  "claude-sonnet-5-5-high": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
  "claude-sonnet-5-5-medium": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
  "claude-sonnet-5-5-low": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
  "claude-sonnet-5": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-sonnet-5-thinking": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-sonnet-5-agentic": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  "claude-sonnet-5-thinking-agentic": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },

  // Gemini image-gen / OpenAI image / xai image variants
  "gpt-image-1":       { imageOutput: true, tools: false },

  // GLM vision variants (text GLM has no vision) — 5.3-Flash and 5V-Turbo are
  // natively multimodal per z.ai, and 5.3-Flash carries the full 1M window.
  //
  // thinkingCanDisable:false on the 5.3 line is REQUIRED, not a default. z.ai's
  // docs state: "GLM-5.3 and GLM-5.3-FLASH no longer support disabling thinking
  // (an error will occur if the thinking.type parameter is set to disabled)."
  // With it left true, applyThinking emitted enable_thinking:false whenever a
  // turn asked for no reasoning, and z.ai answered 400 code 1210 "Invalid API
  // parameter" — intermittently, because only some turns ask. #4409
  "glm-5.3-flash":     { vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "zai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 131072 },
  "glm-4.6v":          { vision: true, videoInput: true, reasoning: true, thinkingFormat: "zai", contextWindow: 128000, maxOutput: 32768 },
  "glm-4.5v":          { vision: true, videoInput: true, reasoning: true, thinkingFormat: "zai", contextWindow: 64000, maxOutput: 16384 },
  // GLM-5.2 has 1M context and maxOutput 131072. An exact entry shadows the *glm-5.2*
  // pattern completely, so it must repeat that pattern's thinkingEffortSupported or
  // reasoning_effort is dropped for GLM-5.2 (supported from 5.2 onward).
  "glm-5.2":           { reasoning: true, thinkingFormat: "zai", thinkingEffortSupported: true, thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 131072 },
  // OpenCode serves the same weights under this free id from its OWN inference
  // service, which validates the body strictly: the zai `thinking` object the
  // *glm-5.3* pattern emits is answered
  //   400 [unknown_parameter] invalid request body: json: unknown field "thinking"
  // while reasoning_effort is accepted (none/minimal/low/medium/high/xhigh/max → 200).
  // Probed live 2026-10-18 on both lanes exposing the id: /inference/v1 (provider
  // "opencode") and /zen/v1 (provider "opencode-zen"). Mirrors the
  // PROVIDER_CAPABILITIES["opencode-go"] override for the paid glm-5.3-flash id;
  // the zai shape stays correct for z.ai's own lines (glm / glm-cn). codebuddy-cn
  // is unaffected — it already resolves glm-5.3-flash to the openai shape.
  // Known gap, shared with the paid sibling: an intent that carries no level
  // (Claude adaptive thinking, reasoning_effort "auto") still emits literal
  // "auto" from the generic openai branch, which this service rejects.
  "glm-5.3-flash-free": { vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 128000 },

  // DeepSeek's first V4 model with image input; text limits match V4-Flash.
  "deepseek-v4-flash-vision-exp": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1000000, maxOutput: 384000 },

  // DeepSeek V4.1-Flash is natively multimodal — models.dev lists
  // opencode-go/deepseek-v4.1-flash with modalities.input ["text","image"] — and upstream
  // the retired v4-flash / vision-exp ids route to it, so the live V4.1 ids carry the
  // same image capability as the exp id above. "deepseek-flash" is the GA id on the
  // DeepSeek API; it previously fell through to the generic *deepseek* pattern, whose
  // 128K/64K limits are kept here. The repeated fields are deliberate: an exact entry
  // short-circuits the pattern table, so a vision-only delta would drop them.
  // Some providers (e.g. Kenari) expose this model under the hyphenated ID
  // "deepseek-v4-1-flash" (dash instead of dot); add it as an alias (#4293).
  "deepseek-v4.1-flash": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1000000, maxOutput: 384000 },
  "deepseek-v4-1-flash": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1000000, maxOutput: 384000 },
  "deepseek-flash":      { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 128000, maxOutput: 64000 },

  // Qwen plain coder/text (no vision) — registry "vision-model" / "coder-model" aliases
  "vision-model":      { vision: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000 },
  "coder-model":       { reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000 },

  // Kimi flagship + coding (platform + Kimi Code ids) — vision/video native
  "kimi-k3":           { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
  "k3":                { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
  "kimi-k3.1-pro":     { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
  // Kimi Code's official ids omit the "kimi-" platform prefix.
  "k3.1-pro":          { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
  "k3.1-pro-highspeed": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
  "kimi-for-coding":   { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 65536 },
  "kimi-for-coding-highspeed": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 65536 },
  "kimi-k2.7-code":    { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 65536 },
  "kimi-k2.7-code-highspeed": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 65536 },
  // OpenCode Free Muse Spark — multimodal (text+image per models.dev meta/muse-spark)
  // via OpenAI Responses input_image; reasoning supports up to xhigh.
  "muse-spark-1.2-contributor-free": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
  "muse-spark-1.3-contributor-free": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
  // OpenCode Free Union Alpha — multimodal (text+vision), 262K context, 131K max output
  "union-alpha": { vision: true, contextWindow: 262144, maxOutput: 131072 },
  // ── OpenCode Free (reasoning: true in models.dev, ids newer than the tables above) ──
  // Without these entries getCapabilitiesForModel() falls through to
  // DEFAULT_CAPABILITIES (reasoning: false) and applyThinking() strips the client's
  // reasoning_effort before it reaches the upstream — see #2690.
  // Modalities and limits below are taken verbatim from models.dev.
  "space-bunny-free":  { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 524288 },
  "space-bunny":       { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 524288 },
  "big-pickle":        { reasoning: true, thinkingFormat: "openai", contextWindow: 200000, maxOutput: 32000 },
  "exo-free":          { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
  "fledge-alpha-free": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
  "longcat-2.0":             { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 131072 },
  "longcat-2.0-free":        { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 131072 },
  "longcat-2.5-preview-free":{ vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 131072 },
  "north-mini-code-free":    { reasoning: true, thinkingFormat: "openai", contextWindow: 256000, maxOutput: 64000 },
  "ring-2.6-1t-free":        { reasoning: true, thinkingFormat: "openai", contextWindow: 262000, maxOutput: 66000 },
  "x-preview-f-free":        { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 131072 },
  "longcat-2.5-free":        { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 262144 },
  "iceman-free":             { reasoning: true, thinkingFormat: "openai", contextWindow: 262144, maxOutput: 131072 },
  "inkling-2-small-free":    { reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
  "beam-free":               { reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
  "flint-40b-free":          { reasoning: true, thinkingFormat: "openai", contextWindow: 262144, maxOutput: 65536 },
  "nemotron-3.5-super-vl-free": { reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
  "jev-1.13-free":           { reasoning: false, thinkingFormat: "openai", contextWindow: 64000, maxOutput: 32000 },
  "nemotron-3.5-lightning-free": { reasoning: true, thinkingFormat: "openai", contextWindow: 262144, maxOutput: 262144 },
  "hy4-flash-free":          { reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 65536 },
  "tidepool-alpha-free":     { reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
};

const KIRO_GPT_5_6_CAPABILITIES = { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 272000, maxOutput: 128000 };

// Codex OAuth (ChatGPT backend) — per-model context window reported by upstream
// (lower than OpenAI API's 1.05M). Sol differs from Terra/Luna. #2720
const CODEX_GPT_56_SOL_CAPS  = { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 372000, maxOutput: 128000 };
const CODEX_GPT_56_DEFAULT_CAPS = { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 272000, maxOutput: 128000 };
const CODEX_EXTENDED_CAPS = { ...CODEX_GPT_56_DEFAULT_CAPS, contextWindow: 872000 };

// Devin CLI's registry declares a 200k context window for these GPT variants.
// Keep the GPT feature/output fields because provider overrides short-circuit
// the generic pattern rather than merging with it.
const DEVIN_CLI_GPT_CAPS = { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 200000, maxOutput: 128000 };

const FULL_EFFORT = ["low", "medium", "high", "xhigh", "max"];
const SPARSE_EFFORT = ["low", "high", "max"];
const QWEN_EFFORT = ["none", "low", "high", "xhigh"];
const OPTIONAL_SPARSE_EFFORT = ["none", ...SPARSE_EFFORT];
const EFFORT_WITH_MINIMAL = ["minimal", ...FULL_EFFORT];
const VISION_1M_CAPS = { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 1048576 };
const VIDEO_1M_CAPS = { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 524288 };
const GPT_6_API_CAPS = { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 1050000, maxOutput: 128000, thinkingCanDisable: false, thinkingLevels: FULL_EFFORT };
const GPT_6_OPTIONAL_CAPS = { ...GPT_6_API_CAPS, thinkingCanDisable: true, thinkingLevels: ["none", ...FULL_EFFORT] };
const MUSE_EMBER_CAPS = { vision: true, audioInput: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "openai-responses", thinkingCanDisable: false, thinkingLevels: EFFORT_WITH_MINIMAL, contextWindow: 1048576, maxOutput: 524288 };
const MINIMAX_M4_CAPS = { vision: true, videoInput: true, reasoning: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, thinkingEffortSupported: true, contextWindow: 1000000, maxOutput: 262144 };
const OPENCODE_FAST_CAPS = {
  "deepseek-v4.1-flash-fast": { vision: true, reasoning: true, thinkingFormat: "openai", thinkingLevels: OPTIONAL_SPARSE_EFFORT, contextWindow: 1000000, maxOutput: 384000 },
  "glm-5.3-fast": { reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, thinkingLevels: SPARSE_EFFORT, contextWindow: 1000000, maxOutput: 131072 },
  "kimi-k3.1-pro-fast": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, thinkingLevels: SPARSE_EFFORT, contextWindow: 1048576, maxOutput: 1048576 },
};

/**
 * Provider-specific capability overrides. Keyed by provider alias/id.
 */
export const PROVIDER_CAPABILITIES = {
  gemini: {
    "gemini-4-carbon": { ...GEMINI_LONG_DECODE_CAPS, nonStreamingHopTokens: 32768 },
    "gemini-4-neon": GEMINI_LONG_DECODE_CAPS,
  },
  antigravity: {
    "gemini-helium": AG_HELIUM_CAPS,
    ...Object.fromEntries(AG_HELIUM_MODELS.map(({ id }) => [id, AG_HELIUM_CAPS])),
  },
  "openai": {
    "gpt-6.3-astra": { ...GPT_6_API_CAPS, audioInput: true },
    "gpt-6.2-astra": GPT_6_API_CAPS,
    "gpt-6.2-sol": GPT_6_API_CAPS,
    "gpt-6.1-terra": GPT_6_OPTIONAL_CAPS,
    "gpt-6.1-sol": GPT_6_API_CAPS,
    "gpt-6-luna": GPT_6_OPTIONAL_CAPS,
  },
  "muse": {
    "muse-ember-1.1": MUSE_EMBER_CAPS,
    "muse-ember-1.0": MUSE_EMBER_CAPS,
    "muse-wonder-1.0": { ...MUSE_EMBER_CAPS, maxOutput: 131072 },
  },
  "opencode-zen": {
    ...OPENCODE_FAST_CAPS,
    "gpt-6.3-astra": { ...GPT_6_API_CAPS, audioInput: true, thinkingFormat: "openai-responses" },
    "muse-ember-1.1": { ...MUSE_EMBER_CAPS, audioInput: false, maxOutput: 270000 },
    "grok-4.7": { vision: true, reasoning: true, thinkingFormat: "openai-responses", thinkingCanDisable: false, thinkingLevels: ["low", "medium", "high", "xhigh"], contextWindow: 500000, maxOutput: 500000 },
    "amazon-ergo-1.0": { reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, thinkingLevels: FULL_EFFORT, contextWindow: 1048576, maxOutput: 131072 },
  },
  "cloudflare-ai": {
    "@cf/thinkingmachines/inkling-2-small": VISION_1M_CAPS,
    "@cf/deepseek-ai/deepseek-v4.1-flash-1214": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 384000 },
  },
  "alicode": {
    "qwen3.7-plus": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 131072 },
    "qwen3.6-plus": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 65536 },
  },
  "alims-intl": {
    "qwen4-max": { vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 262144 },
    "glm-5.4": { vision: true, reasoning: true, thinkingFormat: "zai", thinkingEffortSupported: true, thinkingCanDisable: false, thinkingLevels: SPARSE_EFFORT, contextWindow: 1048576, maxOutput: 131072 },
    "kimi-k3.1-pro": { vision: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 1048576 },
    "deepseek-v4.1-flash-1214": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1000000, maxOutput: 393216 },
  },
  "volcengine-ark": {
    "doubao-seed-2.1-pro": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 262144 },
    "doubao-seed-2.1-lite": { vision: true, videoInput: true, audioInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 262144 },
    "glm-5.4": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
    "deepseek-v4.1-flash-1214": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 393216 },
    "kimi-k3.1-pro": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 1048576 },
  },
  "cerebras": {
    "inkling-2-small": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 262144, maxOutput: 40960 },
    "qwen-3.8-27b": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 131072, maxOutput: 40960 },
  },
  "groq": {
    "qwen/qwen3.8-27b": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 131072, maxOutput: 16384 },
  },
  "sambanova": {
    "MiniMax-M3.1-Flash": VISION_1M_CAPS,
    "GLM-5.3": { reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 1048576 },
  },
  "fireworks": {
    "accounts/fireworks/models/deepseek-v4p1-flash-1214": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 384000 },
    "accounts/fireworks/models/kimi-k3p1-pro": VISION_1M_CAPS,
    "accounts/fireworks/models/minimax-m3p1-flash": VIDEO_1M_CAPS,
  },
  "together": {
    "deepseek-ai/DeepSeek-V4.1-Flash-1214": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 384000 },
    "stepfun-ai/Step-5": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 65536 },
    "thinkingmachines/Inkling-2-Small": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 262144 },
    "moonshotai/Kimi-K3.1-Pro": VISION_1M_CAPS,
    "MiniMaxAI/MiniMax-M3.1-Flash": VIDEO_1M_CAPS,
  },
  "synthetic": {
    "hf:Amazon-FMR/Ergo": { reasoning: true, thinkingCanDisable: false, thinkingLevels: FULL_EFFORT, thinkingFormat: "openai", contextWindow: 524288, maxOutput: 65536 },
    "hf:deepseek-ai/DeepSeek-V4.1-Flash-1214": { vision: true, reasoning: true, thinkingLevels: ["none", "low", "high", "xhigh", "max"], thinkingFormat: "openai", contextWindow: 524288, maxOutput: 65536 },
    "hf:moonshotai/Kimi-K3.1-Pro": { vision: true, reasoning: true, thinkingCanDisable: false, thinkingLevels: SPARSE_EFFORT, thinkingFormat: "openai", contextWindow: 524288, maxOutput: 65536 },
  },
  "featherless": {
    "Amazon-FMR/Ergo": { reasoning: true, thinkingFormat: "openai", contextWindow: 262144, maxOutput: 32768 },
    "deepseek-ai/DeepSeek-V4.1-Flash-1214": { reasoning: true, thinkingFormat: "openai", contextWindow: 262144, maxOutput: 32768 },
    "moonshotai/Kimi-K3.1-Pro": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 262144 },
    "Qwen/Qwen4-35B-A3B": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 32768 },
  },
  "morph": {
    "morph-ergo": { reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
    "morph-dsv41flash-1214": VISION_1M_CAPS,
    "morph-kimik31": VISION_1M_CAPS,
    "morph-qwen4-35b-a3b": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
  },
  "deeprelay": {
    "glm-5.4": { vision: true, reasoning: true, search: true, thinkingCanDisable: false, thinkingLevels: EFFORT_WITH_MINIMAL, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
    "deepseek-v4.1-flash-1214": { vision: true, reasoning: true, search: true, thinkingLevels: ["none", ...EFFORT_WITH_MINIMAL], thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 393216 },
  },
  "runcrate": {
    "deepseek-ai/DeepSeek-V4.1-Flash-1214": VISION_1M_CAPS,
    "Qwen/Qwen3.8-27B": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 262144, maxOutput: 235929 },
    "MiniMaxAI/minimax-m3-1-flash": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 1000000 },
  },
  "bazaarlink": {
    "deepseek-v4.1-flash-1214": { vision: true, reasoning: true, thinkingLevels: OPTIONAL_SPARSE_EFFORT, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 943718 },
    "qwen4-35b-a3b": { vision: true, videoInput: true, reasoning: true, thinkingLevels: QWEN_EFFORT, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 65536 },
    "qwen4-max": { vision: true, videoInput: true, reasoning: true, thinkingLevels: QWEN_EFFORT, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 131072 },
    "kimi-k3.1-pro": { vision: true, videoInput: true, reasoning: true, thinkingLevels: OPTIONAL_SPARSE_EFFORT, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 943718 },
    "gpt-6.3-astra": { vision: true, audioInput: true, pdf: true, reasoning: true, thinkingCanDisable: false, thinkingLevels: FULL_EFFORT, thinkingFormat: "openai", contextWindow: 1050000, maxOutput: 128000 },
    "minimax-m3.1-flash": { vision: true, videoInput: true, reasoning: true, thinkingCanDisable: false, thinkingLevels: FULL_EFFORT, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 524288 },
  },
  "llm7": {
    "ergo": { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000 },
    "glm-5.4": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000 },
    "gpt-6.3-astra": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1050000 },
    "kimi-k3.1-pro": { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000 },
    "minimax-m3.1-flash": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 975000 },
  },
  "kilo-gateway": {
    "prime-intellect/intellect-4:free": { reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
    "recursive/flint-v1.1:free": { reasoning: true, thinkingFormat: "openai", contextWindow: 262144, maxOutput: 235929 },
    "nvidia/nemotron-3.5-super-vl:free": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 131072 },
    "nvidia/nemotron-3.5-lightning:free": { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 65536 },
  },
  minimax: {
    "MiniMax-M4": MINIMAX_M4_CAPS,
    "MiniMax-M4-Highspeed": MINIMAX_M4_CAPS,
    "DeepSeek-Flash": { vision: true, reasoning: true, thinkingFormat: "claude-adaptive", thinkingEffortSupported: true, contextWindow: 1000000, maxOutput: 393216 },
  },
  // Native /v1/models resolves latest to Large 4 (2026-11-13); older Large IDs and resellers keep their own limits.
  "mistral": {
    "mistral-5-nano": { vision: true, pdf: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 256000 },
    "mistral-5-flash": { vision: true, pdf: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 256000 },
    "zai-glm-5-4": { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, thinkingLevels: SPARSE_EFFORT, contextWindow: 1048576, maxOutput: 128000 },
    "mistral-large-latest": { vision: true, contextWindow: 1048576 },
    "mistral-large-4": { vision: true, contextWindow: 1048576 },
    "mistral-large-4-0": { vision: true, contextWindow: 1048576 },
  },
  // NVIDIA NIM is OpenAI-compatible → rejects MiniMax/GLM native `thinking` field.
  // Force openai reasoning_effort format for its reasoning models. #issue
  "nvidia": {
    "qwen/qwen4-35b-a3b": VISION_1M_CAPS,
    "stepfun-ai/step-5-preview": VISION_1M_CAPS,
    "thinkingmachines/inkling-2-mini": { reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 65536 },
    "thinkingmachines/inkling-2-small": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
    "nvidia/nemotron-3.5-super-vl-120b-a12b": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
    "moonshotai/kimi-k3.1-pro": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 65536 },
    "z-ai/glm-5.3-flash": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 131072 },
    "nvidia/nemotron-3.5-bolt-e4b": { tools: true, contextWindow: 128000, maxOutput: 8192 },
    "nvidia/nemotron-3.5-lightning-30b-a3b": { tools: false, reasoning: true, thinkingFormat: "openai", contextWindow: 128000, maxOutput: 8192 },
    "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning": { tools: false, reasoning: true, thinkingFormat: "openai", contextWindow: 128000, maxOutput: 8192 },
    // Hosted endpoint accepted 1,000,057 prompt tokens and the streamed Read/Edit/Read fixture (2026-11-13).
    "nvidia/nemotron-3-ultra-550b-a55b": { tools: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 8192 },
    "poolside/laguna-xs-2.1": { tools: true, contextWindow: 200000, maxOutput: 32000 },
    "meta/llama-guard-4-12b": { tools: false, contextWindow: 128000, maxOutput: 4096 },
    "nvidia/riva-translate-4b-instruct-v2": { tools: false, contextWindow: 128000, maxOutput: 4096 },
    "meta/llama-3.3-70b-instruct": { tools: true, contextWindow: 128000, maxOutput: 4096 },
    "minimaxai/minimax-m2.7": { tools: false, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 200000, maxOutput: 131072 },
    // NIM 422s ("input rejected by content safety screening") on MiniMax's native `thinking`
    // object; without this entry the global *minimax* pattern sends it. Verified on NIM
    // 2026-12-02: tools (single/parallel/multi-turn) OK, 267k prompt tokens accepted.
    // NIM lists text+image+video input, so vision must be stated here: this override
    // short-circuits the *minimax-m3* pattern that otherwise supplied it.
    "minimaxai/minimax-m3.1-flash": { tools: true, vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 131072 },
    "minimaxai/minimax-m3": { tools: false, vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 512000, maxOutput: 131072 },
    "z-ai/glm-5.2": { tools: false, reasoning: true, thinkingFormat: "openai", contextWindow: 200000, maxOutput: 128000 },
    "deepseek-ai/deepseek-v4-pro": { tools: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 65536 },
    "deepseek-ai/deepseek-v4-flash": { tools: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 65536 },
  },
  // glm-5.3-flash on OpenCode Go is served by a backend that rejects the z.ai
  // `thinking` object (400: unknown field "thinking") and wants reasoning_effort.
  // Overrides the global entry, whose z.ai shape is correct for z.ai itself.
  "opencode-go": {
    ...OPENCODE_FAST_CAPS,
    "step-5": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, thinkingLevels: FULL_EFFORT, contextWindow: 1000000, maxOutput: 65536 },
    "glm-5.4": { vision: true, pdf: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, thinkingLevels: SPARSE_EFFORT, contextWindow: 1000000, maxOutput: 131072 },
    "minimax-m4": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, thinkingLevels: FULL_EFFORT, contextWindow: 1000000, maxOutput: 262144 },
    "qwen4-max": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "claude-adaptive", thinkingLevels: QWEN_EFFORT, contextWindow: 1000000, maxOutput: 262144 },
    // OpenCode Go caps Muse Ember output at 270000 (models.dev opencode-go entry) instead of
    // Meta's 524288. Stated in full because the provider override short-circuits the catalog overlay.
    "muse-ember-1.1": { vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 270000 },
    "glm-5.3-flash": { vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 131072 },
    // OpenCode Go's claude-haiku-5-5 rejects `thinking.type.enabled` — the shape the
    // global *claude*haiku* → claude-budget pattern sends — with 400: `"thinking.type.enabled"
    // is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort"`.
    // claude-adaptive emits exactly that (adaptive switch + output_config.effort), so override
    // the global haiku pattern for this provider only. Limits follow the model, not the
    // pattern: the upstream catalog reports context_length 1000000 and the synced catalog
    // maxOutput 128000 for this id (the provider override short-circuits before the
    // catalog overlay, so maxOutput must be stated here too).
    "claude-haiku-5-5": { vision: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  },
  // GitHub Copilot routes Claude to its Anthropic-native /v1/messages shim, which applies
  // Anthropic's per-model thinking rules. claude-haiku-5.5 is adaptive-only there too: the
  // budget shape the global *claude*haiku* pattern sends comes back 400 "thinking.type.enabled"
  // is not supported for this model (live probe). Limits are stated because this override
  // short-circuits the catalog overlay; they match the synced catalog's github entry.
  "github": {
    "gpt-6.3-astra": GPT_6_API_CAPS,
    "gpt-6.2-astra": GPT_6_API_CAPS,
    "gpt-6.2-sol": GPT_6_API_CAPS,
    "gpt-6.1-terra": GPT_6_OPTIONAL_CAPS,
    "mai-code-2": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1050000, maxOutput: 128000 },
    "mai-code-2-flash": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1050000, maxOutput: 128000 },
    "kimi-k3.1-pro": VISION_1M_CAPS,
    "grok-4.7": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 500000, maxOutput: 128000 },
    "claude-haiku-5.5": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 },
  },
  // OpenCode Free (oc) — the free lane's MiMo route is OpenRouter-backed and takes
  // the plain OpenAI reasoning_effort enum verbatim (live probe on
  // oc/mimo-v2.6-flash-free: none|minimal|low|medium|high|xhigh|max all 200, any
  // other value 400 "Invalid option"; "none" really drops thinking — empty
  // reasoning_content and reasoning_tokens 0). The global *mimo*v2.6* pattern
  // describes Xiaomi's own API (DeepSeek-shaped `thinking` object, always on),
  // which this lane ignores: `thinking.type:disabled` still streamed reasoning.
  // Limits repeat the family pattern deliberately: the synced catalog carries no
  // `opencode` limit delta for this id, so 1M/131k is what the lane already
  // published before this override — but the override short-circuits the catalog
  // overlay, so models.dev's free-lane listing (200000/32000) has to be applied
  // here if a probe ever pins the lane's real window (a 200k `max_tokens` is
  // accepted, so the 32k figure is not enforced at request validation).
  // deepseek-v4.1-flash-free: the backend rejects requests above ~330k prompt
  // tokens (issue #5097). Cap the published context window at 330000 so clients
  // (VS Code Copilot etc.) compact correctly instead of hard-failing mid-session.
  // The unversioned alias tracks the newest Flash-Lite (3.5 today), which only *gemini* would match (no thinking)
  "google-ai-plan": {
    "gemini-flash-lite-latest": { vision: true, audioInput: true, videoInput: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 65536 },
  },
  "opencode": {
    "mimo-v2.6-flash-free": { vision: true, audioInput: true, videoInput: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: true, contextWindow: 1048576, maxOutput: 131072 },
    "deepseek-v4.1-flash-free": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 330000, maxOutput: 128000 },
  },
  "commandcode": {
    // The generic commandcode fallback (1M/384k for every unlisted model) happened
    // to give haiku-5-5 the right context by accident. Pin it to the catalog values:
    // GET https://api.commandcode.ai/provider/v1/models reports context_length 1000000
    // for this id (claude-haiku-4-5-20251001 is 200000, so the 1M is per-model, not
    // gateway-wide) — and the synced catalog carries maxOutput 128000.
    "claude-haiku-5-5": { vision: true, reasoning: true, search: true, thinkingFormat: "commandcode", thinkingEffortSupported: true, contextWindow: 1000000, maxOutput: 128000 },
  },
  "codex": {
    "gpt-6-astra":               { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 272000, maxOutput: 128000 },
    "gpt-6-sol":                 { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 272000, maxOutput: 128000 },
    // Without its own entry gpt-6.1-sol fell through to *gpt-6* (1.05M), overstating
    // the Codex window like any unlisted sibling would.
    "gpt-6.1-sol":               { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 272000, maxOutput: 128000 },
    // codex-rs/models-manager/models.json: gpt-6.1-terra has context_window 500000 on Codex
    // (the API model is 1.05M; Codex caps the default window like its siblings).
    "gpt-6.1-terra":             { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 500000, maxOutput: 128000 },
    "gpt-6-luna":                { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 272000, maxOutput: 128000 },
    "gpt-6-astra[1m]":           CODEX_EXTENDED_CAPS,
    "gpt-6-sol[1m]":             CODEX_EXTENDED_CAPS,
    "gpt-6-luna[1m]":            CODEX_EXTENDED_CAPS,
    "gpt-5.6-sol[1m]":           CODEX_EXTENDED_CAPS,
    "gpt-5.6-terra[1m]":         CODEX_EXTENDED_CAPS,
    "gpt-5.6-luna[1m]":          CODEX_EXTENDED_CAPS,
    "gpt-5.6-sol":               CODEX_GPT_56_SOL_CAPS,
    "gpt-5.6-sol-review":        CODEX_GPT_56_SOL_CAPS,
    "gpt-5.6-terra":             CODEX_GPT_56_DEFAULT_CAPS,
    "gpt-5.6-terra-review":      CODEX_GPT_56_DEFAULT_CAPS,
    "gpt-5.6-luna":              CODEX_GPT_56_DEFAULT_CAPS,
    "gpt-5.6-luna-review":       CODEX_GPT_56_DEFAULT_CAPS,
  },
  "kiro": {
    // "auto" is a router mode, not a model in the synced catalog. Without an
    // explicit entry it resolves to vision:false and image turns are stripped.
    "auto": { vision: true },
    "gpt-5.6-sol": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-terra": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-luna": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-sol-thinking": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-terra-thinking": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-luna-thinking": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-sol-agentic": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-terra-agentic": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-luna-agentic": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-sol-thinking-agentic": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-terra-thinking-agentic": KIRO_GPT_5_6_CAPABILITIES,
    "gpt-5.6-luna-thinking-agentic": KIRO_GPT_5_6_CAPABILITIES,
  },
  "devin-cli": {
    "gpt-5.4-high": DEVIN_CLI_GPT_CAPS,
    "gpt-5.4-medium": DEVIN_CLI_GPT_CAPS,
    "gpt-5.4-low": DEVIN_CLI_GPT_CAPS,
    "gpt-5.5-xhigh": DEVIN_CLI_GPT_CAPS,
    "gpt-5.5-high": DEVIN_CLI_GPT_CAPS,
    "gpt-5.5-medium": DEVIN_CLI_GPT_CAPS,
    "gpt-5.5-low": DEVIN_CLI_GPT_CAPS,
  },
  // CodeBuddy (CN/intl) — generated from the gateway's product-config payload
  // (maxInputTokens/maxOutputTokens, supportsImages/supportsReasoning,
  // reasoning.canDisableThinking/supportedEfforts). Both domains mirror the
  // same model lineup. The live reader in open-sse/services/codebuddyModels.js
  // overlays fresher values at runtime; this table is the fallback.
  "codebuddy-cn": {
    ...CODEBUDDY_STATIC_CAPABILITIES,
    // Legacy ids the gateway still accepts but no longer publishes.
    "glm-5.1":            { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 200000, maxOutput: 48000 },
    "minimax-m3":         { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 512000, maxOutput: 524288 },
    "hy4-preview":        { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 64000 },
    "hy3":                { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 192000, maxOutput: 64000 },
    "hy3-preview":        { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 192000, maxOutput: 64000 },
  },
  "codebuddy-intl": {
    ...CODEBUDDY_STATIC_CAPABILITIES,
    "glm-5.1":            { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 200000, maxOutput: 48000 },
    "minimax-m3":         { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 512000, maxOutput: 524288 },
    "hy3-preview":        { vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 192000, maxOutput: 64000 },
  },
  // Poolside Laguna — OpenAI-compatible, all reasoning-capable (32K max output).
  "poolside": {
    "laguna-s-2.1":  { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 32000 },
    "laguna-xs-2.1": { reasoning: true, thinkingFormat: "openai", contextWindow: 200000, maxOutput: 32000 },
  },
  // Ollama Cloud — the generic *deepseek-v4* pattern misses the vision badge
  // the library page publishes for this model (text+image in, 1M context).
  // ponytail: thinkingFormat stays "deepseek" to preserve today's body shape;
  // Ollama's native toggle is the top-level `think` field (bool or
  // low/medium/high/max), which no format in thinkingUnified.js emits yet —
  // openai-to-ollama.js drops it. Wire a "think" format when thinking on
  // Ollama Cloud is actually needed.
  "ollama": {
    "glm-5.4": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
    "ergo": { reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 },
    "kimi-k3.1-pro": VISION_1M_CAPS,
    "deepseek-v4.1-flash:1214": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1048576, maxOutput: 384000 },
    "minimax-m3.1-flash": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 524288 },
    "inkling-2-small": { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 262144 },
    "deepseek-v4.1-flash:cloud": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1000000, maxOutput: 384000 },
  },
  // Alibaba Token Plan — same infrastructure as QwenCloud, same model specs.
  "alitp-intl": {
    "qwen4-max":         { vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 393216 },
    "qwen4-max-preview": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 393216 },
    "qwen3.8-max":       { vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 131072 },
    "qwen3.8-flash":     { vision: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 131072 },
    "qwen3.7-max":       { vision: false, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 131072 },
    "qwen3.7-plus":      { vision: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 131072 },
    "deepseek-v4-pro-0813": { reasoning: true, thinkingFormat: "deepseek", thinkingEffortSupported: true, contextWindow: 1000000, maxOutput: 393216 },
  },
  // QwenCloud Token Plan — model pages publish a 1M window for the Qwen4/Qwen3.7/
  // Qwen3.8 lines (Qwen4 Max: 393K output, text+image+video in; others: 131K out),
  // while the generic *qwen* patterns cap at 262K/65K.
  "qwencloud": {
    "qwen4-max":         { vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 393216 },
    "qwen4-max-preview": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 393216 },
    "qwen3.8-max":       { vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 131072 },
    "qwen3.8-flash":     { vision: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 131072 },
    "qwen3.7-max":       { vision: false, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 131072 },
    "qwen3.7-plus":      { vision: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 131072 },
    "deepseek-v4-pro-0813": { reasoning: true, thinkingFormat: "deepseek", thinkingEffortSupported: true, contextWindow: 1000000, maxOutput: 393216 },
  },
  // MiniMax Code (mcode) credits lane — Anthropic messages on mavis; thinking
  // is adaptive effort via output_config (claude-adaptive). Limits from
  // magpie's minimax plugin static catalog (live probes pending). M2.7 pair
  // always thinks and takes no effort knob in MiniMax Code itself.
  "minimax-code": {
    "MiniMax-M4": { ...MINIMAX_M4_CAPS, contextWindow: 400000, maxOutput: 128000 },
    "MiniMax-M3.1-Flash": { ...MINIMAX_M4_CAPS, contextWindow: 512000, maxOutput: 128000 },
    "MiniMax-M3.1-Flash-Preview": { vision: true, reasoning: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, contextWindow: 512000, maxOutput: 128000 },
    "MiniMax-M3":                 { vision: true, reasoning: true, thinkingFormat: "claude-adaptive", contextWindow: 512000, maxOutput: 128000 },
    "MiniMax-M2.7":               { reasoning: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, contextWindow: 200000, maxOutput: 128000 },
    "MiniMax-M2.7-highspeed":     { reasoning: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, contextWindow: 200000, maxOutput: 128000 },
  },
  // Nous Research Portal free-tier models (probed live against https://inference-api.nousresearch.com/v1/models).
  "nous": {
    "meituan/longcat-2.0:free":         { tools: true, reasoning: true, thinkingFormat: "nous", contextWindow: 1048756, maxOutput: 262144 },
    "meituan/longcat-2.5-preview:free": { tools: true, vision: true, reasoning: true, thinkingFormat: "nous", contextWindow: 1048576, maxOutput: 131072 },
    "stepfun/step-5-preview:free":      { tools: true, vision: true, videoInput: true, reasoning: true, thinkingFormat: "nous", contextWindow: 1000000, maxOutput: 64000 },
    "upstage/solar-mini4:free":         { tools: true, reasoning: true, thinkingFormat: "nous", contextWindow: 524288, maxOutput: 131072 },
    "stepfun/step-3.7-flash:free":      { tools: true, vision: true, videoInput: true, reasoning: true, thinkingFormat: "nous", contextWindow: 262144, maxOutput: 256000 },
    "poolside/laguna-s-2.1:free":       { tools: true, reasoning: true, thinkingFormat: "nous", contextWindow: 262144, maxOutput: 131072 },
    "poolside/laguna-xs-2.1:free":      { tools: true, reasoning: true, thinkingFormat: "nous", contextWindow: 262144, maxOutput: 32768 },
    "stealth/missingno":                { tools: true, reasoning: true, thinkingFormat: "nous", contextWindow: 262144, maxOutput: 131072 },
  },
};

// Qoder model capability table. The model ids are opaque (`dmodel`, `kmodel`,
// `qmodel_38max`), so the name heuristics in PATTERN_CAPABILITIES match none of
// them — without this table every Qoder model is reported text-only and an
// image sent by a client is replaced by a placeholder before it ever reaches
// the model. Context/output limits mirror what /algo/api/v2/model/list reports.
PROVIDER_CAPABILITIES["qoder"] = {
  // Tier aliases resolve to a variable target upstream; keep them text-only and
  // on the default window rather than guessing.
  "auto":         { contextWindow: 200000, maxOutput: 32768 },
  "efficient":    { contextWindow: 200000, maxOutput: 32768 },
  "lite":         { contextWindow: 200000, maxOutput: 32768 },
  // Concrete ids read images back, so they are vision-capable.
  "ultimate":     { vision: true, reasoning: true, contextWindow: 200000, maxOutput: 65536 },
  "performance":  { vision: true, contextWindow: 200000, maxOutput: 65536 },
  "qmodel_38max": { vision: true, reasoning: true, contextWindow: 200000, maxOutput: 65536 },
  "qmodel_latest":{ vision: true, contextWindow: 200000, maxOutput: 65536 },
  "qmodel":       { vision: true, contextWindow: 200000, maxOutput: 65536 },
  "qfmodel":      { vision: true, reasoning: true, contextWindow: 200000, maxOutput: 65536 },
  "kmodel_latest":{ vision: true, contextWindow: 200000, maxOutput: 65536 },
  "kmodel":       { vision: true, contextWindow: 200000, maxOutput: 65536 },
  "gmodel":       { vision: true, reasoning: true, contextWindow: 200000, maxOutput: 65536 },
  "gfmodel":      { vision: true, reasoning: true, contextWindow: 200000, maxOutput: 65536 },
  "dmodel":       { vision: true, reasoning: true, contextWindow: 200000, maxOutput: 65536 },
  "dfmodel":      { vision: true, reasoning: true, contextWindow: 200000, maxOutput: 65536 },
  "mmodel":       { vision: true, contextWindow: 200000, maxOutput: 65536 },
  // Frontier reasoning pair; absent from many per-account catalogs, so they are
  // routed through a static model_config (see shared/qoder/constants.js).
  "smodel":       { vision: true, reasoning: true, contextWindow: 180000, maxOutput: 65536 },
  "cmodel":       { vision: true, reasoning: true, contextWindow: 180000, maxOutput: 65536 },
};

// Qoder CN serves the identical model catalog from the CN gateway, so it shares
// the intl Qoder capability table verbatim (vision/reasoning/contextWindow).
PROVIDER_CAPABILITIES["qoder-cn"] = PROVIDER_CAPABILITIES["qoder"];
PROVIDER_CAPABILITIES["alicode-intl"] = PROVIDER_CAPABILITIES.alicode;
PROVIDER_CAPABILITIES.gh = PROVIDER_CAPABILITIES.github;
PROVIDER_CAPABILITIES.ocz = PROVIDER_CAPABILITIES["opencode-zen"];
PROVIDER_CAPABILITIES.mm = PROVIDER_CAPABILITIES["minimax-code"];
PROVIDER_CAPABILITIES.mmg = PROVIDER_CAPABILITIES["minimax-code"];
PROVIDER_CAPABILITIES.kgw = PROVIDER_CAPABILITIES["kilo-gateway"];
PROVIDER_CAPABILITIES.bzl = PROVIDER_CAPABILITIES.bazaarlink;
PROVIDER_CAPABILITIES.samba = PROVIDER_CAPABILITIES.sambanova;
PROVIDER_CAPABILITIES.ag = PROVIDER_CAPABILITIES.antigravity;
PROVIDER_CAPABILITIES.cx = PROVIDER_CAPABILITIES.codex;
PROVIDER_CAPABILITIES.dv = PROVIDER_CAPABILITIES["devin-cli"];
PROVIDER_CAPABILITIES.devin = PROVIDER_CAPABILITIES["devin-cli"];
// The global mcode site serves the same catalog — share the capability table.
PROVIDER_CAPABILITIES["minimax-cn"] = PROVIDER_CAPABILITIES.minimax;
PROVIDER_CAPABILITIES["minimax-code-global"] = PROVIDER_CAPABILITIES["minimax-code"];
// SenseNova intl: limits from token.sensenova.ai/v1/models (context_length 262144,
// max_output_length 65536, text+image in, reasoning) — below the CN 1M window, so
// scoped to the intl provider; CN entries keep their own values.
const SENSENOVA_INTL_CHAT = { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 262144, maxOutput: 65536 };
PROVIDER_CAPABILITIES["sensenova-intl"] = {
  "sensenova-6.8-flash": SENSENOVA_INTL_CHAT,
  "sensenova-6.8-flash-lite": SENSENOVA_INTL_CHAT,
  "sensenova-6.7-flash-lite": SENSENOVA_INTL_CHAT,
};

/**
 * Pattern fallback — glob (* = wildcard), matched case-insensitively and
 * anchored (^...$) so a pattern must match the full model id. ORDER MATTERS:
 * vision/specific variants first, text-only/generic families last, to avoid
 * a broad family pattern swallowing an exception (e.g. glm-4.6v vs glm-5).
 */
export const PATTERN_CAPABILITIES = [
  // ── Claude (4.6+ = adaptive thinking; older/haiku = budget) ──────
  { pattern: "*claude*opus-5*",     caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*sonnet-5*",   caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*opus-4.6*",   caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive" } },
  { pattern: "*claude*opus-4.7*",   caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive" } },
  { pattern: "*claude*opus-4.8*",   caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive" } },
  { pattern: "*claude*sonnet-4.6*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive" } },
  { pattern: "*claude*sonnet-4.7*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive" } },
  // PDF input is supported by current Claude families. Keep legacy/generic
  // fallbacks conservative instead of inferring PDF support from vision alone.
  // https://platform.claude.com/docs/en/build-with-claude/pdf-support
  { pattern: "*claude*haiku-5*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-budget" } },
  { pattern: "*claude*haiku-4*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-budget" } },
  { pattern: "*claude*opus-4*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-budget" } },
  { pattern: "*claude*sonnet-4*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-budget" } },
  { pattern: "*claude*haiku*",  caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-budget" } },
  { pattern: "*claude*opus*",   caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-budget" } },
  { pattern: "*claude*sonnet*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-budget" } },
  { pattern: "*claude*fable*",  caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-budget", contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*mythos*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-budget", contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude-3*",      caps: { vision: true } },
  { pattern: "*claude*",        caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-budget" } },

  // ── Gemini (all 2.0+ multimodal + google_search grounding, 1M ctx) ─
  { pattern: "*gemini*image*",  caps: { vision: true, imageOutput: true, contextWindow: 1048576 } },
  // Gemini 4 Hydrogen: text/image/video/audio/PDF in, 1M unified window, 64K per request
  // (models/gemini-4-hydrogen: inputTokenLimit 1048576, outputTokenLimit 65536). Levels in thinkingLevels.js.
  // longDecode: a max_tokens above 64K runs CONTINUATION hops up to 1M (utils/geminiLongDecode.js).
  { pattern: "*gemini-4-hydrogen*", caps: GEMINI_LONG_DECODE_CAPS },
  { pattern: "*gemini-helium*", caps: GEMINI_LONG_DECODE_CAPS },
  // Gemini 4 (Carbon/Argon): no "minimal" tier (400) and no thinkingBudget — LOW/MEDIUM/HIGH only, cannot disable.
  { pattern: "*gemini-4*",      caps: { vision: true, audioInput: true, videoInput: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 65536 } },
  { pattern: "*gemini-3.8*",    caps: { vision: true, audioInput: true, videoInput: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 65536 } },
  { pattern: "*gemini-3.7*",    caps: { vision: true, audioInput: true, videoInput: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 65536 } },
  { pattern: "*gemini-3*pro*",  caps: { vision: true, audioInput: true, videoInput: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 65535 } },
  { pattern: "*gemini-3*",      caps: { vision: true, audioInput: true, videoInput: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 65536 } },
  { pattern: "*gemini-2.5*",    caps: { vision: true, audioInput: true, videoInput: true, reasoning: true, search: true, thinkingFormat: "gemini-budget", thinkingRange: { min: 0, max: 24576 }, contextWindow: 1048576, maxOutput: 65536 } },
  { pattern: "*gemini-2*",      caps: { vision: true, audioInput: true, videoInput: true, search: true, contextWindow: 1048576, maxOutput: 65536 } },
  { pattern: "*gemini*",        caps: { vision: true, search: true, contextWindow: 1048576 } },
  { pattern: "*gemma*",         caps: { vision: true, contextWindow: 128000 } },
  { pattern: "*nanobanana*",    caps: { vision: true, imageOutput: true } },

  // ── OpenAI GPT-6.x (vision + thinking + web search) ──────────────
  // Image variants ("-image" suffix) are image models, not chat models — first
  // match wins, so they must precede the generic family entry below.
  { pattern: "*gpt-6*image*",   caps: { imageOutput: true } },
  // 1.05M is the API window for the whole gpt-6 family (astra, luna, sol alike).
  // A gateway that truncates lower records its own number in
  // PROVIDER_CAPABILITIES, which wins over this pattern — Kiro at 272k, Codex
  // OAuth at 272k/372k (see CODEX_GPT_56_* above). This entry used to carry
  // Kiro's 272k, so every other provider's gpt-6 models inherited one gateway's
  // limit and were published at 3.9x under their real window.
  { pattern: "*gpt-6*",         caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 1050000, maxOutput: 128000 } },

  // ── OpenAI GPT-5.x (vision + thinking + web search) ──────────────
  { pattern: "*gpt-5*image*",   caps: { imageOutput: true } },
  { pattern: "*gpt-5*codex*",   caps: { reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 400000, maxOutput: 128000 } },
  // gpt-5.4 is where the 1.05M window starts, but the mini and nano tiers stayed
  // at 400k — first match wins, so those two have to be listed ahead of it.
  { pattern: "*gpt-5.4-mini*",  caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 400000, maxOutput: 128000 } },
  { pattern: "*gpt-5.4-nano*",  caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 400000, maxOutput: 128000 } },
  { pattern: "*gpt-5.4*",       caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 1050000, maxOutput: 128000 } },
  { pattern: "*gpt-5.5*",       caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 1050000, maxOutput: 128000 } },
  { pattern: "*gpt-5.6*",       caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 1050000, maxOutput: 128000 } },
  { pattern: "*gpt-5*",         caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 400000, maxOutput: 128000 } },
  { pattern: "*gpt-4o*",        caps: { vision: true, search: true, contextWindow: 128000, maxOutput: 16384 } },
  { pattern: "*gpt-4.1*",       caps: { vision: true, contextWindow: 1000000, maxOutput: 32768 } },
  { pattern: "*gpt-4-turbo*",   caps: { vision: true, contextWindow: 128000 } },
  { pattern: "*gpt-4*",         caps: { contextWindow: 128000 } },
  { pattern: "*gpt-3.5*",       caps: { contextWindow: 16385, maxOutput: 4096 } },
  { pattern: "*gpt-oss*",       caps: { reasoning: true, thinkingFormat: "openai", contextWindow: 128000 } },

  // ── OpenAI o-series (reasoning, vision) ──────────────────────────
  { pattern: "*o1-mini*",       caps: { reasoning: true, thinkingFormat: "openai", contextWindow: 128000 } },
  { pattern: "*o1*",            caps: { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 200000, maxOutput: 100000 } },
  { pattern: "*o3*",            caps: { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 200000, maxOutput: 100000 } },
  { pattern: "*o4*",            caps: { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 200000, maxOutput: 100000 } },

  // ── Grok (vision + Live Search) ──────────────────────────────────
  { pattern: "*grok*image*",    caps: { imageOutput: true } },
  { pattern: "*grok-code*",     caps: { reasoning: true, thinkingFormat: "openai", contextWindow: 256000 } },
  // Grok 4.7: 500k context, same envelope as 4.6. Without its own row it fell to the
  // `*grok-4*` catch-all (256k), and stripHistoryForContext() trims at 80% of that.
  { pattern: "*grok-4.7*",      caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 500000, maxOutput: 500000 } },
  // Grok 4.6: 500k context, no text output limit (docs.x.ai/developers/grok-4-6)
  { pattern: "*grok-4.6*",      caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 500000, maxOutput: 500000 } },
  // Grok 4.5 (Grok CLI / Grok Build): 500k context per cli-chat-proxy /v1/models
  { pattern: "*grok-4.5*",      caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 500000, maxOutput: 64000 } },
  { pattern: "*grok-4*",        caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 256000 } },
  { pattern: "*grok-3*",        caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 131072 } },
  { pattern: "*grok*",          caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 256000 } },

  // ── Qwen (3.5+ = native vision/video; coder & max = text-only; QwQ = thinking-only) ─
  { pattern: "*qwen*vl*",       caps: { vision: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 262144 } },
  { pattern: "*qwen*omni*",     caps: { vision: true, audioInput: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 262144, maxOutput: 65536 } },
  { pattern: "*qwen*coder*",    caps: { reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000 } },
  { pattern: "*qwen*max*",      caps: { vision: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 65536 } },
  { pattern: "*qwen3.5*",       caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 65536 } },
  { pattern: "*qwen3.6*",       caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 65536 } },
  { pattern: "*qwen3.7*",       caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 65536 } },
  { pattern: "*qwen*plus*",     caps: { vision: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 65536 } },
  { pattern: "*qwen*235b*",     caps: { reasoning: true, thinkingFormat: "qwen", contextWindow: 262144 } },
  { pattern: "*qwq*",           caps: { reasoning: true, thinkingFormat: "qwen", thinkingCanDisable: false, contextWindow: 131072 } },
  { pattern: "*qwen*",          caps: { reasoning: true, thinkingFormat: "qwen", contextWindow: 262144 } },

  // ── Kimi (enabled→reasoning_effort; K2.7-code cannot disable) ─────
  { pattern: "*kimi*k3*",       caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 } },
  { pattern: "*kimi*for-coding*", caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 65536 } },
  { pattern: "*kimi*k2.7*code*", caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 65536 } },
  { pattern: "*kimi*k2*",       caps: { vision: true, reasoning: true, thinkingFormat: "kimi", contextWindow: 262144, maxOutput: 262144 } },
  { pattern: "*kimi*",          caps: { reasoning: true, thinkingFormat: "kimi", contextWindow: 262144 } },

  // ── GLM / Z.ai (thinking.enabled; disable via enable_thinking:false) ─
  // reasoning_effort is only read by z.ai from GLM-5.2 onward (docs.z.ai/guides/capabilities/thinking) —
  // older GLM (4.x, 5.0, 5.1, 5-turbo, 5v-turbo) ignore it, so gate it per exact version, not the "*glm-5*" catch-all.
  // thinkingCanDisable:false for the whole 5.3 line, per z.ai docs:
  // "GLM-5.3 and GLM-5.3-FLASH no longer support disabling thinking (an error
  // will occur if the thinking.type parameter is set to disabled)." Set on the
  // pattern rather than an exact entry so both glm-5.3 and glm-5.3-flash get it
  // while keeping thinkingEffortSupported:true, which the pattern owns. #4409
  // GLM-5.4 follows the same rules (docs.z.ai/guides/llm/glm-5.4: "Text parameters
  // are consistent with GLM-5.3", 1M context, 128K output; thinking-mode docs list
  // GLM-5.4 with 5.3 as forced thinking that cannot be disabled). Without this entry
  // it fell through to "*glm-5*": 200k window and thinkingCanDisable:true.
  // GLM-5.4 is z.ai's first flagship with native vision (docs.z.ai/guides/llm/glm-5.4:
  // input is text, image, video and file; providers declare the text,image,video
  // modality). Without the three flags below, stripUnsupportedModalities drops
  // image_url/video_url before forwarding, so multimodal requests fail silently.
  { pattern: "*glm-5.4*",       caps: { vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "zai", thinkingEffortSupported: true, thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*glm-5.3*",      caps: { reasoning: true, thinkingFormat: "zai", thinkingEffortSupported: true, thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 128000 } },
  // 5.2 keeps its 1M window. thinkingCanDisable is deliberately NOT set here:
  // the exact MODEL_CAPABILITIES entry for glm-5.2 (added Sep 2026) already
  // declares it false, and that predates this fix — z.ai's docs suggest 5.2 can
  // in fact disable thinking, so that entry looks wrong, but changing it is
  // outside the scope of #4409 and is worth its own issue.
  { pattern: "*glm-5.2*",       caps: { reasoning: true, thinkingFormat: "zai", thinkingEffortSupported: true, contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*glm-5*",         caps: { reasoning: true, thinkingFormat: "zai", contextWindow: 200000, maxOutput: 128000 } },
  { pattern: "*glm-4.7*",       caps: { reasoning: true, thinkingFormat: "zai", contextWindow: 200000, maxOutput: 128000 } },
  { pattern: "*glm-4*",         caps: { reasoning: true, thinkingFormat: "zai", contextWindow: 200000 } },
  { pattern: "*glm*",           caps: { reasoning: true, thinkingFormat: "zai", contextWindow: 200000 } },

  // ── DeepSeek (thinking.enabled + reasoning_effort; r1 = thinking-only) ─
  // v4.1+ has real image input (probed live on Alibaba MaaS: correct color
  // read from a PNG). v4-pro / v4-flash-0731 accept image blocks but ignore
  // them (answered "Unknown"), so vision stays scoped to v4.* dotted releases.
  { pattern: "*deepseek-v4.*",  caps: { vision: true, reasoning: true, thinkingFormat: "deepseek", thinkingEffortSupported: true, contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*deepseek-v4-1*", caps: { vision: true, reasoning: true, thinkingFormat: "deepseek", thinkingEffortSupported: true, contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*deepseek-v41*",  caps: { vision: true, reasoning: true, thinkingFormat: "deepseek", thinkingEffortSupported: true, contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*deepseek-v4*",   caps: { reasoning: true, thinkingFormat: "deepseek", thinkingEffortSupported: true, contextWindow: 1000000, maxOutput: 384000 } },
  { pattern: "*reasoner*",      caps: { reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 128000 } },
  { pattern: "*deepseek-r*",    caps: { reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 128000 } },
  { pattern: "*deepseek-chat*", caps: { contextWindow: 128000 } },
  { pattern: "*deepseek*",      caps: { reasoning: true, thinkingFormat: "deepseek", contextWindow: 128000 } },

  // ── MiniMax (M3 = adaptive; M2.x cannot disable) ─────────────────
  { pattern: "*minimax*image*", caps: { imageOutput: true } },
  { pattern: "*minimax-m3*",    caps: { vision: true, reasoning: true, thinkingFormat: "minimax", contextWindow: 1000000, maxOutput: 131072 } },
  { pattern: "*minimax-m2.7*",  caps: { vision: true, reasoning: true, thinkingFormat: "minimax", thinkingCanDisable: false, contextWindow: 204800, maxOutput: 131072 } },
  { pattern: "*minimax-m2.5*",  caps: { vision: true, reasoning: true, thinkingFormat: "minimax", thinkingCanDisable: false, contextWindow: 204800, maxOutput: 131072 } },
  { pattern: "*minimax*",       caps: { reasoning: true, thinkingFormat: "minimax", thinkingCanDisable: false, contextWindow: 200000, maxOutput: 131072 } },

  // ── Xiaomi MiMo (vision + <think>-tag reasoning, always-on, can't disable) ──
  { pattern: "*mimo*v2.6*",     caps: { vision: true, audioInput: true, videoInput: true, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 } },
  { pattern: "*mimo*v2.5*",     caps: { vision: true, audioInput: true, videoInput: true, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 } },
  { pattern: "*mimo*omni*",     caps: { vision: true, audioInput: true, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 131072 } },
  { pattern: "*mimo*",          caps: { vision: true, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 131072 } },

  // ── Llama (4 = vision/1M; 3.x = text-only/128K) ──────────────────
  { pattern: "*llama-4*",       caps: { vision: true, contextWindow: 1000000 } },
  { pattern: "*llama*",         caps: { contextWindow: 128000 } },

  // ── Mistral (Large 3 = vision/256K; codestral text) ──────────────
  { pattern: "*codestral*",     caps: { contextWindow: 256000 } },
  { pattern: "*mistral-large*", caps: { vision: true, contextWindow: 256000 } },
  { pattern: "*mistral*",       caps: { contextWindow: 128000 } },

  // ── Cohere (Command A Vision = vision; others text) ──────────────
  { pattern: "*command-a-vision*", caps: { vision: true, contextWindow: 128000 } },
  { pattern: "*command*",       caps: { contextWindow: 128000 } },

  // ── Perplexity (web search native) ───────────────────────────────
  { pattern: "*sonar*",         caps: { search: true, contextWindow: 128000 } },
  { pattern: "*pplx*",          caps: { search: true, contextWindow: 128000 } },
  { pattern: "*perplexity*",    caps: { search: true, contextWindow: 128000 } },

  // ── Poolside Laguna (resellers: openrouter/nvidia/kilocode/vercel/...) ──
  // Free tiers cap S 2.1 well below the paid 1M window → match the free suffix
  // (":free" or "-free", depending on reseller) before the plain id.
  { pattern: "*laguna-s-2.1*free*", caps: { reasoning: true, thinkingFormat: "openai", contextWindow: 200000, maxOutput: 32000 } },
  { pattern: "*laguna-s-2.1*",  caps: { reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 32000 } },
  { pattern: "*laguna*",        caps: { reasoning: true, thinkingFormat: "openai", contextWindow: 200000, maxOutput: 32000 } },


  // ── OpenCode Free Muse Spark (multimodal text+image; OpenAI Responses reasoning supports up to xhigh) ─
  // ── Meta Muse Ember (models.dev: 1048576 context, 524288 output, image/video/pdf input, reasoning) ─
  { pattern: "*muse*ember*",    caps: { vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 524288 } },
  { pattern: "*muse*spark*",    caps: { vision: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1048576, maxOutput: 131072 } },
  // ── Others ───────────────────────────────────────────────────────
  { pattern: "*hunyuan*",       caps: { reasoning: true, thinkingFormat: "hunyuan", contextWindow: 262144, maxOutput: 262144 } },
  { pattern: "hy3*",            caps: { reasoning: true, thinkingFormat: "hunyuan", contextWindow: 262144, maxOutput: 262144 } },
  { pattern: "*step-*",         caps: { reasoning: true, thinkingFormat: "step", contextWindow: 128000 } },
  { pattern: "*nemotron*",      caps: { reasoning: true, contextWindow: 128000 } },
  { pattern: "*ling-*",         caps: { reasoning: true, contextWindow: 128000 } },
];

/**
 * Aggregate capabilities for a combo from its constituent model IDs.
 * Each entry in comboModels is a fully-qualified "provider/model" string.
 *
 * Union:        vision, pdf, audioInput, videoInput, imageOutput, audioOutput, search
 * Intersection: tools
 * Primary:      reasoning fields from the first (primary) model
 * Conservative: contextWindow = min; maxOutput = max
 *
 * @param {string[]} comboModels
 * @param {Object|null} [comboLookup] optional map of combo name → models array for nested resolution
 * @param {Function|null} [resolveCaps] optional (fullId) → caps override. The synced model
 *   catalog is server-only (it reads a file), so a browser-side resolution cannot see the
 *   limits it supplies and silently falls back to the generic patterns below. Callers that
 *   have the server's answer (/api/models, via useModelCaps) pass it here; it is merged over
 *   the local tables, so fields it does not carry (tools, pdf, audio/video, thinking*) survive.
 * @param {number} [_depth] internal recursion depth guard
 * @returns {object|null} full capabilities object, or null for empty input
 */
export function aggregateComboCapabilities(comboModels, comboLookup = null, resolveCaps = null, _depth = 0) {
  if (!comboModels?.length || _depth > 6) return null;
  const allCaps = comboModels.map((fullId) => {
    // Nested combo: bare name (no slash) that exists in the lookup — recurse
    if (!fullId.includes("/") && comboLookup?.[fullId]) {
      return aggregateComboCapabilities(comboLookup[fullId], comboLookup, resolveCaps, _depth + 1)
          ?? resolveCaps?.(fullId)
          ?? getCapabilitiesForModel(null, fullId);
    }
    const slash = fullId.indexOf("/");
    const provider = slash === -1 ? null : fullId.slice(0, slash);
    const model = slash === -1 ? fullId : fullId.slice(slash + 1);
    const local = getCapabilitiesForModel(provider, model);
    const override = resolveCaps?.(fullId);
    return override ? { ...local, ...override } : local;
  });
  const first = allCaps[0];
  return {
    vision:      allCaps.some((c) => c.vision),
    pdf:         allCaps.some((c) => c.pdf),
    audioInput:  allCaps.some((c) => c.audioInput),
    videoInput:  allCaps.some((c) => c.videoInput),
    imageOutput: allCaps.some((c) => c.imageOutput),
    audioOutput: allCaps.some((c) => c.audioOutput),
    search:      allCaps.some((c) => c.search),
    tools:       allCaps.every((c) => c.tools),
    reasoning:          first.reasoning,
    thinkingFormat:     first.thinkingFormat,
    thinkingCanDisable: first.thinkingCanDisable,
    thinkingRange:      first.thinkingRange,
    contextWindow: Math.min(...allCaps.map((c) => c.contextWindow)),
    maxOutput:     Math.max(...allCaps.map((c) => c.maxOutput)),
  };
}

/**
 * Resolve capabilities for a model using the 4-step fallback chain,
 * merged over DEFAULT_CAPABILITIES so the result is always complete.
 *
 * @param {string} provider
 * @param {string} model
 * @returns {object} full capabilities object
 */
const MODALITY_KEYS = ["vision", "pdf", "audioInput", "videoInput"];

// Catalog lookups, installed by the server at startup. Left as no-ops in the
// browser bundle, where there is no file to read.
//
// The server bundles this module into every route chunk that needs it, and each
// copy carries its own module state, so an install landing in the copy the
// startup hook imported stays invisible to the copy resolving requests. The slot
// lives on globalThis instead, and every read goes through it: caching it locally
// would keep a reader alive in other copies after setCatalogSource(null).
let catalogSource = null;

/**
 * Install the synced catalog reader (server only).
 * @param {{ getModalities: (provider: string, model: string) => object|null,
 *           getLimits: (provider: string, model: string) => object|null } | null} source
 */
export function setCatalogSource(source) {
  catalogSource = source;
  if (typeof globalThis !== "undefined") globalThis.__9rCatalogSource = source;
}

function getCatalogSource() {
  if (typeof globalThis === "undefined") return catalogSource;
  return globalThis.__9rCatalogSource || null;
}

// The caps a user declared for a custom model use the same arrangement, for
// the same reason: their reader touches the database, which the browser has no
// access to.
let customCapsSource = null;

/**
 * Install the custom-model declared-caps reader (server only).
 * @param {{ getDeclaredCaps: (provider: string, model: string) => object|null } | null} source
 */
export function setCustomCapsSource(source) {
  customCapsSource = source;
  if (typeof globalThis !== "undefined") globalThis.__9rCustomCapsSource = source;
}

function getCustomCapsSource() {
  if (typeof globalThis === "undefined") return customCapsSource;
  return globalThis.__9rCustomCapsSource || null;
}

// Live provider metadata (CodeBuddy's product-config catalog) is fetched on the
// server and installed here the same way. It overlays authoritative fields on
// the static table and keeps this module free of node:fs / network access.
let providerCapsSource = null;

export function setProviderCapsSource(source) {
  providerCapsSource = source;
  if (typeof globalThis !== "undefined") globalThis.__9rProviderCapsSource = source;
}

function getProviderCapsSource() {
  if (typeof globalThis === "undefined") return providerCapsSource;
  return globalThis.__9rProviderCapsSource || null;
}

function declaredCapsFor(provider, catalogProvider, model) {
  const source = getCustomCapsSource();
  if (!source) return null;
  const direct = source.getDeclaredCaps(provider, model);
  if (direct) return direct;
  // Only CodeBuddy aliases (cbcn/cbai) resolve to a canonical provider id.
  if (normalizeCodeBuddyProvider(provider) && catalogProvider && catalogProvider !== provider) {
    return source.getDeclaredCaps(catalogProvider, model);
  }
  return null;
}

// Provider-table short-circuits skip refine(); CodeBuddy still needs its
// declared custom-model caps applied there. Other providers keep the old path.
function applyDeclaredCaps(result, provider, catalogProvider, model) {
  if (!normalizeCodeBuddyProvider(provider)) return result;
  const declared = declaredCapsFor(provider, catalogProvider, model);
  if (!declared) return result;
  for (const key of Object.keys(declared)) {
    if (typeof result[key] === "boolean") result[key] = true;
  }
  return result;
}

function getRemoteCaps(provider, catalogProvider, model, baseModel = model) {
  if (!normalizeCodeBuddyProvider(provider)) return null;
  const source = getProviderCapsSource();
  if (!source) return null;
  return source.getCaps(provider, model)
    || source.getCaps(provider, baseModel)
    || (catalogProvider && catalogProvider !== provider ? source.getCaps(catalogProvider, model) : null)
    || (catalogProvider && catalogProvider !== provider ? source.getCaps(catalogProvider, baseModel) : null)
    || null;
}

// Apply the synced catalog, the declared caps and the name heuristic on top of a
// table-resolved result. Strictly additive: a capability already true stays
// true, and a false one only flips when an outside source positively declares
// support.
function refine(base, catalogProvider, model, provider) {
  const result = { ...DEFAULT_CAPABILITIES, ...base };

  const source = getCatalogSource();
  if (source) {
    const modalities = source.getModalities(catalogProvider, model);
    if (modalities) {
      for (const key of MODALITY_KEYS) {
        if (modalities[key] === true) result[key] = true;
      }
    }

    const limits = source.getLimits(catalogProvider, model);
    if (limits) {
      if (limits.contextWindow > 0) result.contextWindow = limits.contextWindow;
      if (limits.maxOutput > 0) result.maxOutput = limits.maxOutput;
    }
  }

  // A custom model's id says nothing about what its endpoint accepts. What the
  // user ticked for it only ever turns a capability on: an explicit true is the
  // declaration, and only booleans the result already carries can flip.
  const declared = declaredCapsFor(provider, catalogProvider, model);
  if (declared) {
    for (const key of Object.keys(declared)) {
      if (typeof result[key] === "boolean") result[key] = true;
    }
  }

  if (!result.vision && looksLikeVisionModel(model)) result.vision = true;

  return result;
}

// Mirrors Command Code CLI `isKnownTextOnlyModel` (no image input). New models
// default to vision; only this denylist stays text-only.
const COMMANDCODE_TEXT_ONLY = new Set([
  "deepseek/deepseek-v4-pro",
  "deepseek/deepseek-v4-flash",
  "deepseek/deepseek-v4-flash-fast",
  "zai-org/glm-5.3",
  "zai-org/glm-5.2",
  "zai-org/glm-5.2-fast",
  "zai-org/glm-5.1",
  "zai-org/glm-5",
  "minimaxai/minimax-m2.7",
  "minimax/minimax-m2.7-free",
  "minimaxai/minimax-m2.5",
  "xiaomi/mimo-v2.5-pro",
  "qwen/qwen3.6-max-preview",
  "qwen/qwen3.7-max",
  "meituan/longcat-2.0:free",
  "stepfun/step-3.5-flash",
  "tencent/hy4-preview",
  "tencent/hy3",
  "tencent/hy3-paid",
  "nvidia/nemotron-3-ultra-550b-a55b",
  "poolside/laguna-s-2.1-free",
  "inclusionai/ling-3.0-flash-free",
  "inclusionai/ling-3.0-flash-sante:free",
]);

function isCommandCodeTextOnly(model) {
  const key = String(model || "").toLowerCase();
  if (COMMANDCODE_TEXT_ONLY.has(key)) return true;
  for (const id of COMMANDCODE_TEXT_ONLY) {
    const base = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
    if (key === base || key.endsWith("/" + base)) return true;
  }
  return false;
}
export function getCapabilitiesForModel(provider, model, catalogProvider = provider) {
  if (!model) return { ...DEFAULT_CAPABILITIES };

  // Canonical exact lookup strips vendor prefix: "anthropic/claude-opus-4.7" -> "claude-opus-4.7".
  const baseModel = model.includes("/") ? model.split("/").pop() : model;

  // Callers sometimes pass the short dashboard alias (cbcn/cbai), e.g. combos;
  // normalize those to the provider id the capability tables are keyed by.
  const codebuddyProvider = normalizeCodeBuddyProvider(provider);
  if (codebuddyProvider) provider = codebuddyProvider;
  const codebuddyCatalogProvider = normalizeCodeBuddyProvider(catalogProvider);
  if (codebuddyCatalogProvider) catalogProvider = codebuddyCatalogProvider;

  // CommandCode wire is /alpha/generate for every model. Family patterns
  // (deepseek-v4 → thinkingFormat:deepseek, vision:false) must not win here.
  if (provider === "commandcode" || provider === "cmc") {
    const providerCaps = PROVIDER_CAPABILITIES.commandcode;
    if (providerCaps?.[model] || providerCaps?.[baseModel]) {
      const entry = providerCaps[model] || providerCaps[baseModel];
      return applyDeclaredCaps(
        { ...DEFAULT_CAPABILITIES, ...entry },
        provider,
        catalogProvider,
        model
      );
    }
    const result = {
      ...DEFAULT_CAPABILITIES,
      reasoning: true,
      thinkingFormat: "commandcode",
      thinkingEffortSupported: true,
      vision: !isCommandCodeTextOnly(model),
      contextWindow: 1000000,
      // The Command Code gateway (including the `cmc` wire alias) rejects
      // max_tokens above 200000. Publishing the generic 384k pattern here
      // makes clients that trust /v1/models send a request the upstream
      // rejects, so advertise the cap the route actually enforces (#5268).
      maxOutput: 200000,
    };
    return applyDeclaredCaps(result, provider, catalogProvider, model);
  }

  // Live provider metadata (CodeBuddy product config) is authoritative and
  // includes the complete set of fields for the model, so it must not inherit
  // unrelated modality/search flags from a name pattern.
  if (normalizeCodeBuddyProvider(provider)) {
    const remoteCaps = getRemoteCaps(provider, catalogProvider, model, baseModel);
    if (remoteCaps) {
      return applyDeclaredCaps(
        { ...DEFAULT_CAPABILITIES, ...remoteCaps },
        provider,
        catalogProvider,
        model
      );
    }
  }

  // 1. Provider-specific override
  if (provider) {
    const providerCaps = PROVIDER_CAPABILITIES[provider];
    const providerEntry = providerCaps?.[model] || providerCaps?.[baseModel];
    if (providerEntry) {
      return applyDeclaredCaps(
        { ...DEFAULT_CAPABILITIES, ...providerEntry },
        provider,
        catalogProvider,
        model
      );
    }
  }

  // 2. Canonical exact, then catalog overlay so provider-scoped models.dev
  //    deltas still apply. Step 1 above still short-circuits.
  const normalizedModel = baseModel.replace(/^glm-(\d+)-(\d+)(?=-|$)/i, "glm-$1.$2");
  const exact = MODEL_CAPABILITIES[baseModel] || MODEL_CAPABILITIES[model] || MODEL_CAPABILITIES[normalizedModel];
  if (exact) return refine(exact, catalogProvider, model, provider);

  // 3. Pattern match (first match wins), refined by catalog + name heuristic
  const patternModel = normalizedModel.replace(/[\s_]+/g, "-");
  for (const { pattern, caps } of PATTERN_CAPABILITIES) {
    if (
      matchPattern(pattern, normalizedModel) ||
      matchPattern(pattern, model) ||
      (patternModel !== normalizedModel && matchPattern(pattern, patternModel))
    ) {
      return refine(caps, catalogProvider, model, provider);
    }
  }

  // 4. Floor
  return refine(null, catalogProvider, model, provider);
}

// Gemini 4 (Hydrogen/Carbon/Argon) drops sampling params and requires functionResponse-last merged user turns.
export function isGemini4Model(model) {
  return /(?:^|\/)gemini-(?:4|helium)(?:$|[-.(])/i.test(String(model || ""));
}
