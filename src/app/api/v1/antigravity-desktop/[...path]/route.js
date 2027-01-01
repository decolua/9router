import { createHash, timingSafeEqual } from "node:crypto";
import { fetch as directFetch } from "undici";
import { isLocalRequest } from "@/dashboardGuard";
import { desktopMitmActive, readDesktop } from "@/lib/antigravityDesktop.js";
import { getApiKeyById, getCombos, getSettings } from "@/lib/db/index.js";
import { TOOL_HOSTS } from "@/shared/constants/mitmToolHosts.js";
import { isKeyExpired } from "@/shared/utils/keyLimits.js";
import { handleChat } from "@/sse/handlers/chat.js";
import { enforceKeyAccess, getKeyAccessContext } from "@/sse/services/keyAccess.js";
import { estimateInputTokens } from "open-sse/utils/usageTracking.js";
import { antigravityToOpenAIRequest } from "open-sse/translator/request/antigravity-to-openai.js";
import { openaiToAntigravityResponse } from "open-sse/translator/response/openai-to-antigravity.js";
import { aggregateComboCapabilities, getCapabilitiesForModel, DEFAULT_CAPABILITIES } from "open-sse/providers/capabilities.js";
import { parseModel } from "@/sse/services/model.js";

const CATALOG = "v1internal:fetchAvailableModels";
const CLOUD_METHOD = /^v1internal(?::[\w.-]+|\/[\w.:-]+(?:\/[\w.:-]+)*)$/;
const MODEL_ACTION = /^(?:v1(?:beta)?\/)?models\/(9r-[a-f0-9]{24}):(generateContent|streamGenerateContent|countTokens)$/;
const CLOUD_HEADERS = ["authorization", "accept", "content-type", "content-encoding", "user-agent", "x-goog-api-client", "x-goog-user-project", "x-goog-request-params", "x-goog-ext-525006001-bin", "x-client-data"];
const MAX_BODY = 128 * 1024 * 1024;
const FIRST_SLOT = 334;
const LAST_SLOT = 399;
const OUTPUT_RESERVE = 40000;
const NO_STORE = { "Cache-Control": "no-store" };
const error = (code, message) => Response.json({ error: { code, message } }, { status: code, headers: NO_STORE });
const wireId = model => `9r-${createHash("sha256").update(model).digest("hex").slice(0, 24)}`;

function isDesktopKey(token, config) {
  if (!token || !config.tokenHash) return false;
  const hash = createHash("sha256").update(token).digest();
  const expected = Buffer.from(config.tokenHash, "hex");
  return hash.length === expected.length && timingSafeEqual(hash, expected);
}

async function routerHeaders(config) {
  const headers = new Headers({ "content-type": "application/json", "user-agent": "Antigravity Desktop" });
  if (!config.keyId) return (await getSettings()).requireApiKey ? null : headers;
  const key = await getApiKeyById(config.keyId);
  if (!key?.isActive || isKeyExpired(key)) return null;
  headers.set("authorization", `Bearer ${key.key}`);
  return headers;
}

async function permittedModels(config) {
  const headers = await routerHeaders(config);
  if (!headers) return [];
  const ctx = await getKeyAccessContext({ headers });
  if (!ctx) return config.models;
  const result = [];
  for (const model of config.models) if (!await enforceKeyAccess(ctx, model)) result.push(model);
  return result;
}

function modelCaps(model) {
  const parsed = parseModel(model);
  return parsed.provider ? getCapabilitiesForModel(parsed.provider, parsed.model) : DEFAULT_CAPABILITIES;
}

async function appendModels(catalog, models) {
  if (!catalog?.models || typeof catalog.models !== "object" || Array.isArray(catalog.models)) return;
  const combos = Object.create(null);
  if (models.some(model => !model.includes("/"))) {
    for (const combo of await getCombos()) combos[combo.name] = combo.models;
  }
  const used = new Set(Object.values(catalog.models).map(entry => entry?.model));
  let next = FIRST_SLOT;
  const ids = [];
  for (const model of models) {
    const id = wireId(model);
    const key = `9router/${id}`;
    if (Object.hasOwn(catalog.models, key) || Object.hasOwn(catalog.groupedModels || {}, key)) continue;
    while (next <= LAST_SLOT && used.has(`MODEL_PLACEHOLDER_M${next}`)) next++;
    if (next > LAST_SLOT) break;
    const caps = aggregateComboCapabilities(combos[model], combos, modelCaps) || modelCaps(model);
    const maxOutputTokens = caps.maxOutput || DEFAULT_CAPABILITIES.maxOutput;
    const supportedMimeTypes = { "text/plain": true };
    if (caps.vision) for (const mime of ["image/jpeg", "image/png", "image/gif", "image/webp"]) supportedMimeTypes[mime] = true;
    catalog.models[key] = {
      model: `MODEL_PLACEHOLDER_M${next++}`, modelUrl: `gemini-api://${id}`,
      displayName: `9Router · ${model}`, recommended: true,
      maxTokens: (caps.contextWindow || DEFAULT_CAPABILITIES.contextWindow) + Math.max(OUTPUT_RESERVE, maxOutputTokens),
      maxOutputTokens, supportsImages: !!caps.vision, supportedMimeTypes,
      supportsThinking: !!caps.reasoning, supportsThoughtCirculation: !!caps.reasoning,
      apiProvider: "API_PROVIDER_GOOGLE_GEMINI", modelProvider: "MODEL_PROVIDER_GOOGLE",
      toolFormatterType: "TOOL_FORMATTER_TYPE_NONE",
    };
    ids.push(key);
  }
  if (!ids.length) return;
  const sorts = catalog.agentModelSorts ??= [];
  if (!sorts.length) sorts.push({ displayName: "Recommended", groups: [] });
  const sort = sorts.find(item => item?.displayName?.toLowerCase() === "recommended") || sorts[0];
  const groups = sort.groups ??= [];
  if (!groups.length) groups.push({ displayName: "Models", modelIds: [] });
  const current = groups[0].modelIds ??= [];
  current.push(...ids.filter(id => !current.includes(id)));
}

// Native traffic never passes through the provider router or its request logs.
async function cloudCode(request, method, config) {
  if (!CLOUD_METHOD.test(method) || method.split("/").some(s => s === "." || s === "..")) return error(404, "Unknown Cloud Code method");
  const url = new URL(request.url);
  const auth = request.headers.get("authorization");
  if (url.searchParams.has("key") || (auth && (!/^Bearer \S+$/i.test(auth) || isDesktopKey(auth.slice(7), config)))) {
    return error(403, "Unexpected Cloud Code credentials");
  }
  const headers = { "accept-encoding": "identity" };
  for (const name of CLOUD_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers[name] = value;
  }
  const target = `https://${TOOL_HOSTS.antigravity[0]}/${method}${url.search}`;
  const res = await directFetch(target, {
    method: request.method, headers, body: request.body, duplex: "half", redirect: "error", signal: request.signal,
  });
  const resultHeaders = new Headers(NO_STORE);
  for (const name of ["content-type", "retry-after", "www-authenticate", "x-request-id"]) {
    if (res.headers.has(name)) resultHeaders.set(name, res.headers.get(name));
  }
  if (!res.ok || method !== CATALOG || request.method !== "POST") return new Response(res.body, { status: res.status, headers: resultHeaders });
  const text = await res.text();
  try {
    const catalog = JSON.parse(text);
    await appendModels(catalog, await permittedModels(config));
    return Response.json(catalog, { headers: NO_STORE });
  } catch (err) {
    console.warn("Antigravity Desktop: keeping original catalog", err.name);
    return new Response(text, { status: res.status, headers: resultHeaders });
  }
}

function geminiStream(body, sse) {
  const state = {};
  let buffer = "";
  let started = false;
  function line(text, controller) {
    if (!text.startsWith("data:")) return;
    const data = text.slice(5).trim();
    if (!data || data === "[DONE]") return;
    const chunk = JSON.parse(data);
    const result = chunk.error ? chunk : openaiToAntigravityResponse(chunk, state)?.response;
    if (!result) return;
    const json = JSON.stringify(result);
    controller.enqueue(sse ? `data: ${json}\n\n` : `${started ? "," : "["}${json}`);
    started = true;
  }
  const stream = body.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream({
    transform(chunk, controller) {
      const lines = (buffer + chunk).split("\n");
      buffer = lines.pop();
      for (const text of lines) line(text, controller);
    },
    flush(controller) {
      line(buffer, controller);
      if (!sse) controller.enqueue(started ? "]" : "[]");
    },
  })).pipeThrough(new TextEncoderStream());
  return new Response(stream, { headers: { ...NO_STORE, "Content-Type": sse ? "text/event-stream" : "application/json" } });
}

async function customModel(request, method, config) {
  const token = request.headers.get("x-goog-api-key") || request.headers.get("authorization")?.replace(/^Bearer /i, "") || new URL(request.url).searchParams.get("key");
  if (!isDesktopKey(token, config)) return error(401, "Invalid Desktop session. Reopen Antigravity.");
  if (request.method === "GET" && /^(?:v1(?:beta)?\/)?models$/.test(method)) {
    const models = (await permittedModels(config)).map(model => ({ name: `models/${wireId(model)}`, displayName: `9Router · ${model}`, supportedGenerationMethods: ["generateContent", "streamGenerateContent", "countTokens"] }));
    return Response.json({ models }, { headers: NO_STORE });
  }
  const match = MODEL_ACTION.exec(method);
  if (request.method !== "POST" || !match) return error(404, "Unknown model operation");
  const [, id, action] = match;
  const model = config.models.find(item => wireId(item) === id);
  if (!model) return error(404, "Model no longer selected. Refresh the model picker.");
  const headers = await routerHeaders(config);
  if (!headers) return error(401, "Configure an active key in CLI Tools.");
  if (!request.body) return error(400, "Missing Gemini request");
  let bytes = 0;
  const limited = request.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > MAX_BODY) return controller.error(new RangeError("Request too large"));
      controller.enqueue(chunk);
    },
  }));
  const data = await new Response(limited).json().catch(() => null);
  if (bytes > MAX_BODY) return error(413, "Request too large");
  const input = action === "countTokens" ? data?.generateContentRequest ?? data : data;
  if (!Array.isArray(input?.contents)) return error(400, "Expected Gemini contents");
  if (action === "countTokens") {
    const denied = await enforceKeyAccess(await getKeyAccessContext({ headers }), model);
    return denied || Response.json({ totalTokens: estimateInputTokens(input) }, { headers: NO_STORE });
  }
  const stream = action === "streamGenerateContent";
  const sse = new URL(request.url).searchParams.get("alt") === "sse" || request.headers.get("accept")?.includes("text/event-stream");
  let payload;
  try {
    data.systemInstruction ??= data.system_instruction;
    for (const tool of data.tools || []) {
      for (const fn of tool.functionDeclarations || []) fn.parameters ??= fn.parametersJsonSchema;
    }
    payload = antigravityToOpenAIRequest(model, { request: data }, stream);
  } catch {
    return error(400, "Invalid message, attachment or tool declaration");
  }
  const chat = new Request(new URL("/v1/chat/completions", request.url), {
    method: "POST", headers, body: JSON.stringify(payload), signal: request.signal,
  });
  const res = await handleChat(chat);
  if (!res.ok) return res;
  if (stream && res.headers.get("content-type")?.includes("text/event-stream")) {
    return geminiStream(res.body, sse);
  }
  const json = await res.json();
  const choice = json.choices?.[0];
  if (!choice?.message) return error(502, "Expected a model response");
  const delta = { ...choice.message };
  if (delta.tool_calls) delta.tool_calls = delta.tool_calls.map((call, index) => ({ ...call, index }));
  const result = openaiToAntigravityResponse({ ...json, choices: [{ ...choice, delta }] }, {})?.response;
  if (!result) return error(502, "Empty model response");
  if (stream && sse) return new Response(`data: ${JSON.stringify(result)}\n\n`, { headers: { ...NO_STORE, "Content-Type": "text/event-stream" } });
  return Response.json(stream ? [result] : result, { headers: NO_STORE });
}

async function dispatch(request, { params }) {
  if (!isLocalRequest(request) || request.headers.has("origin") || request.headers.has("sec-fetch-site") || request.headers.has("cookie")) return error(403, "Desktop only");
  try {
    const config = await readDesktop();
    if (!config || !["darwin", "linux"].includes(process.platform)) return error(404, "Desktop integration is off");
    if (request.headers.get("host") !== `127.0.0.1:${config.port}`) return error(403, "Local endpoint required");
    if (await desktopMitmActive()) return error(409, "Turn off Antigravity MITM before using custom models.");
    const method = (await params).path.join("/");
    if (method === "health" && request.method === "GET") return new Response(config.healthId, { headers: NO_STORE });
    if (Number(request.headers.get("content-length")) > MAX_BODY) return error(413, "Request too large");
    if (method.startsWith("v1internal")) return await cloudCode(request, method, config);
    return await customModel(request, method, config);
  } catch (err) {
    console.error("Antigravity Desktop request failed:", err.code || err.name);
    return error(502, "Desktop connection failed");
  }
}

export { dispatch as GET, dispatch as POST };
