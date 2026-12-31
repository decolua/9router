import { canAccessLocalOnlyRoute } from "@/dashboardGuard";
import { getApiKeyByKey, getCombos, getModelAliases } from "@/lib/db/index.js";
import { HarnessConflict, harnessInstalled, readHarness, updateHarness } from "@/lib/deepseekHarness.js";
import { isKeyExpired } from "@/shared/utils/keyLimits.js";
import { capsFromModelInfo, PI_DEFAULT_THINKING_LEVELS, piLevelValue } from "@/shared/utils/piModels.js";
import { parseModel } from "@/sse/services/model.js";
import { aggregateComboCapabilities, getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { resolveModelAliasFromMap } from "open-sse/services/model.js";
import { describeCliKey, sameCliEndpoint } from "../resolveApiKey.js";

const MAX_ID_LENGTH = 512;
const MAX_KEY_LENGTH = 4096;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const reply = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const fail = (message, status = 400) => reply({ error: { message } }, status);
class InvalidSelection extends Error {}

function failure(error) {
  if (error instanceof InvalidSelection) return fail(error.message);
  if (error instanceof HarnessConflict) return fail(error.message, 409);
  console.error("DeepSeek Harness settings error:", error.code || error.name);
  return fail("Could not access Harness settings. Check the Harness home and file permissions.", 500);
}

function endpoint(value) {
  const invalid = new InvalidSelection("Use an HTTPS endpoint or local HTTP, without credentials, query or fragment.");
  if (typeof value !== "string" || !/^https?:\/\//i.test(value) || !URL.canParse(value) || /[\s?#\\]/u.test(value)) throw invalid;
  const url = new URL(value);
  if (url.username || url.password || !(url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname)))) throw invalid;
  const base = url.href.replace(/\/+$/, "");
  return base.endsWith("/v1") ? base : `${base}/v1`;
}

function validId(id) {
  return typeof id === "string" && !!id && id.length <= MAX_ID_LENGTH && id === id.trim() && !/\p{Cc}/u.test(id)
    && !id.includes("${") && !["__proto__", "constructor", "prototype"].includes(id);
}

async function buildModels(items, defaultModel) {
  if (!Array.isArray(items) || !items.length || items.some(item => !validId(item?.id))) {
    throw new InvalidSelection("Select at least one valid model or combo.");
  }
  const selected = new Set(items.map(item => item.id));
  if (selected.size !== items.length || !selected.has(defaultModel)) throw new InvalidSelection("Choose distinct models and a default from the list.");
  const [aliases, saved] = await Promise.all([getModelAliases(), getCombos()]);
  const combos = Object.create(null);
  for (const combo of saved) {
    if (combo.models?.length && (!combo.kind || combo.kind === "llm")) combos[combo.name] = combo.models;
    else if (selected.has(combo.name)) throw new InvalidSelection("Choose only chat combos with at least one model.");
  }
  const lookup = id => (!id.includes("/") && resolveModelAliasFromMap(id, aliases)) || parseModel(id);
  const modelCaps = id => {
    const { provider, model } = lookup(id);
    return getCapabilitiesForModel(provider, model);
  };
  return items.map(({ id, caps }) => {
    const { provider, model } = lookup(id);
    const combo = aggregateComboCapabilities(combos[id], combos, modelCaps);
    const base = combo || modelCaps(id);
    const info = combo ? null : caps;
    if (info && [info.contextWindow, info.maxOutput].some(n => n != null && (!Number.isSafeInteger(n) || n <= 0))) {
      throw new InvalidSelection("Model context and output limits must be positive integers.");
    }
    const current = capsFromModelInfo({
      vision: info?.vision ?? base.vision, reasoning: info?.reasoning ?? base.reasoning,
      contextWindow: info?.contextWindow ?? base.contextWindow, maxOutput: info?.maxOutput ?? base.maxOutput,
      thinking_levels: info?.thinking_levels ?? getThinkingLevels(provider, model, base),
    });
    const levels = current.thinkingLevels || PI_DEFAULT_THINKING_LEVELS;
    const reasoningEfforts = current.reasoning && levels.some(level => level !== "off")
      ? Object.fromEntries(levels.map(level => [level, piLevelValue(level)])) : false;
    return {
      id, name: id, input: current.input, reasoningEfforts,
      contextWindow: current.contextWindow, maxTokens: Math.min(current.maxTokens, current.contextWindow),
    };
  });
}

async function selection(data, state) {
  const baseUrl = endpoint(data.baseUrl);
  const keepKey = data.apiKey === undefined && state.apiKey && sameCliEndpoint(state.baseUrl, baseUrl);
  const apiKey = keepKey ? state.apiKey : data.apiKey;
  if (typeof apiKey !== "string" || apiKey.length > MAX_KEY_LENGTH || !/^[A-Za-z0-9._~+/=-]+$/.test(apiKey) || ["sk_9router", "your_api_key"].includes(apiKey)) {
    throw new InvalidSelection("Select a valid API key for this endpoint.");
  }
  const key = await getApiKeyByKey(apiKey);
  if (key && (!key.isActive || isKeyExpired(key))) throw new InvalidSelection("Select an active API key.");
  const models = await buildModels(data.models, data.defaultModel);
  return { baseUrl, apiKey, models, defaultModel: data.defaultModel };
}

export async function GET(request) {
  try {
    if (request && !await canAccessLocalOnlyRoute(request)) return fail("Open the dashboard on the computer running Harness.", 403);
    const installed = await harnessInstalled();
    if (!installed) return reply({ installed, has9Router: false });
    const state = await readHarness();
    const summary = { installed, has9Router: state.has9Router };
    if (!request) return reply(summary);
    const models = state.models.map(({ id, contextWindow, maxTokens, input, reasoningEfforts }) => ({
      id, contextWindow, maxOutput: maxTokens, vision: input?.includes("image"), reasoning: !!reasoningEfforts,
      thinking_levels: reasoningEfforts ? Object.keys(reasoningEfforts) : null,
    }));
    return reply({
      ...summary, revision: state.revision, canRestore: state.canRestore,
      baseUrl: state.baseUrl, configuredKey: await describeCliKey(state.apiKey),
      config: { model: state.defaultModel, models },
    });
  } catch (error) { return failure(error); }
}

async function update(request, restore) {
  try {
    if (!await canAccessLocalOnlyRoute(request)) return fail("Open the dashboard on the computer running Harness.", 403);
    const origin = request.headers.get("origin");
    if (origin && (!URL.canParse(origin) || new URL(origin).host !== request.headers.get("host"))) return fail("Local dashboard required.", 403);
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return fail("Expected JSON.", 415);
    const data = await request.json().catch(() => null);
    if (typeof data?.revision !== "string") return fail("Refresh Harness settings before applying.");
    if (!restore && !await harnessInstalled()) return fail("Install DeepSeek Harness or start it once, then refresh.");
    await updateHarness(data.revision, restore ? null : state => selection(data, state));
    return reply({ message: restore ? "Restored. Restart Harness to use your original settings." : "Applied. Restart Harness to use 9Router in Web and Headless." });
  } catch (error) { return failure(error); }
}

export async function POST(request) { return update(request, false); }
export async function DELETE(request) { return update(request, true); }
