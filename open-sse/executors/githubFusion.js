// GitHub Copilot Fusion Standard (AutoV2) routing helpers.
//
// Fusion is not a model: the client selects `fusion`, POSTs /auto to make the
// server pick a concrete model and mint a Copilot-Session-Token, then calls
// /responses with that concrete model id and token. This module keeps the
// routing cadence from the native Copilot client: an anchor route, skipped
// turns, and drift checks that may escalate the route.

import crypto from "crypto";
import { GITHUB_COPILOT } from "../config/appConstants.js";
import { ROLE, OPENAI_BLOCK, CLAUDE_BLOCK, RESPONSES_ITEM } from "../translator/schema/index.js";
import { stripThinkingSuffix } from "../translator/concerns/thinkingUnified.js";

export const FUSION_MODEL_ID = GITHUB_COPILOT.FUSION_MODEL_ID;
export const FUSION_TIER = GITHUB_COPILOT.FUSION_TIER;
export const FUSION_API_VERSION = GITHUB_COPILOT.FUSION_API_VERSION;

const FUSION_SESSION_REFRESH_SKEW_MS = 5 * 60 * 1000;
const FUSION_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const FUSION_DRIFT_MESSAGE_MAX_CHARS = 1022;
const HYDRA_SCORE_KEYS = ["code_gen", "debugging", "reasoning", "tool_use"];

export function isFusionModel(model) {
  return stripThinkingSuffix(model) === FUSION_MODEL_ID;
}

function sha16(text) {
  return crypto.createHash("sha256").update(String(text || "")).digest("hex").slice(0, 16);
}

function contentText(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && typeof part === "object" && part.type === OPENAI_BLOCK.TEXT)
    .map((part) => part.text || "")
    .join("\n")
    .trim();
}

function isToolResultMessage(message) {
  if (!message || typeof message !== "object") return false;
  if (message.role === ROLE.TOOL) return true;
  if (message.role !== ROLE.USER || !Array.isArray(message.content)) return false;
  const hasToolResult = message.content.some((part) => part && part.type === CLAUDE_BLOCK.TOOL_RESULT);
  return hasToolResult && !contentText(message.content);
}

function hasImageContent(message) {
  if (!message || !Array.isArray(message.content)) return false;
  return message.content.some((part) => part && (
    part.type === OPENAI_BLOCK.IMAGE_URL || part.type === OPENAI_BLOCK.IMAGE || part.type === RESPONSES_ITEM.INPUT_IMAGE
  ));
}

/**
 * Extract the current user turn from an OpenAI Chat Completions body (the
 * format GitHub's executor receives). A tool continuation is not a new real
 * user turn; it must reuse the current route/session token.
 */
export function extractFusionTurn(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const userEntries = [];
  for (const message of messages) {
    if (!message || message.role !== ROLE.USER || isToolResultMessage(message)) continue;
    const text = contentText(message.content);
    if (text) userEntries.push(text);
  }
  const last = messages[messages.length - 1] || null;
  const isNewUserTurn = !!last && last.role === ROLE.USER && !isToolResultMessage(last);
  // An image-only user turn must not inherit the previous user's text; /auto
  // still gets has_image=true and an empty prompt.
  const prompt = isNewUserTurn
    ? contentText(last?.content)
    : (userEntries.length ? userEntries[userEntries.length - 1] : "");
  const hasImage = messages.some(hasImageContent);
  // The message count makes two identical user messages in different turns
  // distinguishable; tool continuations carry the same count and reuse state.
  const turnKey = `${messages.length}:${userEntries.length}:${sha16(prompt)}`;
  return { isNewUserTurn, turnKey, prompt, entries: userEntries, hasImage, messageCount: messages.length };
}

function intIn(value, min, max) {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/**
 * Parse the server's model-cards multi-turn controls. Only values observed in
 * native Copilot traces are interpreted; anything else downgrades to
 * "anchor each turn" rather than guessing.
 */
export function parseFusionDriftControls(data) {
  const rl = data?.hydra_rl_multi_turn;
  if (rl && typeof rl === "object" && Object.keys(rl).length) return undefined;
  if (data?.multi_turn_mode !== "model_cards") return undefined;
  const mt = data?.multi_turn;
  if (!mt || typeof mt !== "object" || mt.enabled !== true) return undefined;
  const scores = data?.hydra_scores;
  if (!scores || typeof scores !== "object" || Object.keys(scores).length !== HYDRA_SCORE_KEYS.length) return undefined;
  if (HYDRA_SCORE_KEYS.some((key) => typeof scores[key] !== "number" || !Number.isFinite(scores[key]))) return undefined;
  const initialSkip = mt.initial_skip;
  const contextWindow = mt.context_window;
  const backoff = mt.backoff_coefficient;
  const maxSkip = mt.max_skip;
  const anchorSkip = mt.anchor_skip ?? 0;
  const escalateThreshold = mt.escalate_threshold;
  const sigma = mt.sigma;
  if (!intIn(initialSkip, 0, 64) || !intIn(contextWindow, 1, 50) || !intIn(maxSkip, 0, 256)) return undefined;
  if (anchorSkip !== 0 || !intIn(backoff, 1, 8)) return undefined;
  if (!intIn(escalateThreshold, 1, HYDRA_SCORE_KEYS.length)) return undefined;
  if (!sigma || typeof sigma !== "object") return undefined;
  if (HYDRA_SCORE_KEYS.some((key) => typeof sigma[key] !== "number" || !Number.isFinite(sigma[key]) || sigma[key] < 0)) return undefined;
  return {
    initialSkip,
    contextWindow,
    backoff,
    maxSkip,
    anchorSkip,
    escalateThreshold,
    sigma: Object.fromEntries(HYDRA_SCORE_KEYS.map((key) => [key, sigma[key]])),
  };
}

export function shouldFusionEscalate(anchor, drift) {
  const controls = anchor?.driftControls;
  const caps = anchor?.hydraScores;
  const scores = drift?.hydraScores;
  if (!controls || !caps || !scores) return false;
  const rose = HYDRA_SCORE_KEYS.filter((key) => (
    typeof scores[key] === "number" && Number.isFinite(scores[key]) &&
    typeof caps[key] === "number" && Number.isFinite(caps[key]) &&
    scores[key] - caps[key] > controls.sigma[key]
  )).length;
  return rose >= controls.escalateThreshold;
}

export function fusionAnchorCadence(decision) {
  const controls = decision?.driftControls;
  return {
    turnsSinceAnchor: 0,
    window: Math.min(controls?.initialSkip ?? 0, controls?.maxSkip ?? 0),
    nextCheckAt: (controls?.anchorSkip ?? 0) + 1,
    forceCheck: false,
  };
}

export function fusionDriftPrompt(entries, controls) {
  return (Array.isArray(entries) ? entries : [])
    .slice(-(controls.contextWindow + 1))
    .map((text) => String(text || "").slice(0, FUSION_DRIFT_MESSAGE_MAX_CHARS))
    .filter(Boolean)
    .join("\n\n");
}

export function createFusionDecision(data) {
  if (!data || typeof data !== "object") return null;
  const sessionToken = data.session_token;
  const selected = data.selected_model;
  if (typeof sessionToken !== "string" || !/^[\x21-\x7E]{1,4096}$/.test(sessionToken)) return null;
  if (!selected || typeof selected !== "object" || typeof selected.id !== "string" || !/^[^\s\x00-\x1F\x7F]{1,256}$/.test(selected.id)) return null;
  const expiresAtRaw = Number(data.expires_at);
  const expiresAtMs = Number.isFinite(expiresAtRaw) && expiresAtRaw > 0
    ? (expiresAtRaw < 1e12 ? expiresAtRaw * 1000 : expiresAtRaw)
    : Date.now() + FUSION_DEFAULT_TTL_MS;
  const scores = data.hydra_scores && typeof data.hydra_scores === "object"
    && HYDRA_SCORE_KEYS.every((key) => typeof data.hydra_scores[key] === "number" && Number.isFinite(data.hydra_scores[key]))
    ? Object.fromEntries(HYDRA_SCORE_KEYS.map((key) => [key, data.hydra_scores[key]]))
    : undefined;
  return {
    sessionToken,
    modelId: selected.id,
    expiresAtMs,
    hydraScores: scores,
    driftControls: parseFusionDriftControls({ ...data, hydra_scores: scores }),
  };
}

export class FusionSessionStore {
  constructor({ ttlMs = FUSION_DEFAULT_TTL_MS, maxEntries = 2000 } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.entries = new Map();
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (Date.now() - (entry.lastUsedAt || 0) > this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    // Refresh insertion order so active sessions survive eviction (LRU).
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(key, state) {
    state.lastUsedAt = Date.now();
    const now = Date.now();
    for (const [candidateKey, candidate] of this.entries) {
      if (now - (candidate.lastUsedAt || 0) > this.ttlMs) this.entries.delete(candidateKey);
    }
    if (this.entries.has(key)) this.entries.delete(key);
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, state);
    return state;
  }

  delete(key) {
    this.entries.delete(key);
  }
}

/**
 * Route one Fusion Standard turn. `callAuto` receives the /auto body fields and
 * resolves to a decision from createFusionDecision(); HTTP errors throw object
 * with `.response` so the executor can forward the upstream response.
 */
export async function routeFusionTurn({ state, turn, callAuto }) {
  const now = Date.now();
  state.lastUsedAt = now;
  // 9router has no session_compact event; a shrinking message array is the
  // closest signal that the client compacted and the next turn must recheck.
  if (Number.isFinite(state.lastMessageCount) && turn.messageCount < state.lastMessageCount && state.fusion) {
    state.fusion = { ...state.fusion, forceCheck: true };
  }
  const commit = (result) => {
    state.lastMessageCount = turn.messageCount;
    return result;
  };
  const decision = state.decision;
  const usable = !!decision && decision.expiresAtMs - FUSION_SESSION_REFRESH_SKEW_MS > now;

  // Tool continuations / assistant prefill reuse the current route without
  // counting as a real user turn.
  if (!turn.isNewUserTurn) {
    if (usable) return commit({ decision, note: "continuation" });
  } else if (usable && state.lastTurnKey === turn.turnKey) {
    return commit({ decision, note: "duplicate turn" });
  }

  if (usable && turn.isNewUserTurn && decision.driftControls && decision.hydraScores && state.fusion) {
    const controls = decision.driftControls;
    const since = state.fusion.turnsSinceAnchor + 1;
    if (!state.fusion.forceCheck && since < state.fusion.nextCheckAt) {
      state.fusion = { ...state.fusion, turnsSinceAnchor: since };
      state.lastTurnKey = turn.turnKey;
      return commit({
        decision,
        note: `kept, next check in ${state.fusion.nextCheckAt - since} turn(s)`,
      });
    }

    let drift;
    try {
      drift = await callAuto({
        prompt: fusionDriftPrompt(turn.entries, controls),
        hasImage: turn.hasImage,
        multiTurn: {
          routing_intent: "drift_check",
          turns_since_anchor: since,
          current_skip_window: state.fusion.window,
          anchor_cap_vector: { ...decision.hydraScores },
        },
      });
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      // Native behaviour: keep the unexpired anchor and retry the check next
      // turn. Auth/path failures still surface on the subsequent /responses call.
      drift = undefined;
    }
    if (!drift) {
      state.fusion = { ...state.fusion, turnsSinceAnchor: since, nextCheckAt: since + 1 };
      state.lastTurnKey = turn.turnKey;
      return commit({ decision, note: "check failed, kept" });
    }
    if (shouldFusionEscalate(decision, drift)) {
      state.decision = drift;
      state.fusion = fusionAnchorCadence(drift);
      state.lastTurnKey = turn.turnKey;
      return commit({ decision: drift, note: "escalated" });
    }
    state.fusion = {
      ...state.fusion,
      turnsSinceAnchor: since,
      window: Math.min(state.fusion.window * controls.backoff, controls.maxSkip),
      nextCheckAt: since + state.fusion.window + 1,
      forceCheck: false,
    };
    state.lastTurnKey = turn.turnKey;
    return commit({ decision, note: "checked, kept" });
  }

  const fresh = await callAuto({
    prompt: turn.prompt,
    hasImage: turn.hasImage,
    multiTurn: { routing_intent: "anchor", turns_since_anchor: 0 },
  });
  if (!fresh) throw new Error("Copilot Fusion /auto returned no selected model");
  state.decision = fresh;
  state.fusion = fusionAnchorCadence(fresh);
  state.lastTurnKey = turn.turnKey;
  return commit({ decision: fresh, note: fresh.driftControls ? "anchor" : "anchor each turn" });
}
