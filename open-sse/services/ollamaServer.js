/**
 * Ollama in this repo: THREE different things. Do not mix them.
 *
 * 1. OLLAMA CLOUD (upstream provider). See open-sse/providers/registry/ollama.js.
 *
 * 2. OLLAMA SERVER (the gateway is the server). 9router answers the Ollama HTTP API at
 *    the host root, so Ollama clients (ollama CLI, ollama-python, Open WebUI, ...) can
 *    use any gateway model, combo or custom model, with the /v1 access rule.
 *    Routes: src/app/api/{tags,show,chat,generate,embed,embeddings,ps,create,copy,
 *    delete,pull,push,blobs}/route.js. Handlers: src/sse/handlers/ollamaServer.js.
 *    Wire format: this file (Ollama <-> OpenAI chat, OpenAI SSE -> Ollama NDJSON),
 *    open-sse/services/ollamaModelInfo.js (tags details, show fields).
 *    Behaviour: /api/chat and /api/generate stream NDJSON unless stream:false, ending in
 *    exactly one done:true line with done_reason and token counts; an empty
 *    prompt or messages answers done_reason load (unload for keep_alive 0); /api/ps is
 *    always empty (no model is held); management routes answer 501 (no model store);
 *    errors come back as {"error": "..."} with the upstream status.
 *
 * 3. OLLAMA LOCAL (provider ollama-local; the gateway is the client). 9router sends
 *    requests to an Ollama process on the host (127.0.0.1:11434), keyless.
 *    Files: open-sse/providers/registry/ollama-local.js, open-sse/executors/ollama-local.js,
 *    open-sse/handlers/{embedding,tts}Providers/ollamaLocal.js. Unrelated to role 2.
 *
 * This file is role 2, the conversion layer. No network or storage I/O (it only reads
 * the Response bodies it is given), so every mapping is unit-testable. Consumer: src/sse/handlers/ollamaServer.js.
 */

/**
 * Ollama options that have an OpenAI equivalent; a num_predict of -1 or 0 means "no
 * limit". The rest (num_ctx, top_k, repeat_penalty, min_p, num_gpu, ...) has no OpenAI
 * field and is dropped by design: hosted models use their own context and sampling.
 */
const OLLAMA_OPTION_TO_OPENAI = {
  temperature: "temperature",
  top_p: "top_p",
  seed: "seed",
  frequency_penalty: "frequency_penalty",
  presence_penalty: "presence_penalty",
  stop: "stop",
  num_predict: "max_tokens",
};
const DEFAULT_IMAGE_MIME_TYPE = "image/png";
/** Base64 prefixes of the image formats Ollama clients send; a provider rejects a wrong media type. */
const IMAGE_MIME_BY_BASE64_PREFIX = [
  ["/9j/", "image/jpeg"],
  ["iVBORw0KGgo", "image/png"],
  ["R0lGOD", "image/gif"],
  ["UklGR", "image/webp"],
];
export const REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
/** think:true asks for thinking at the model's normal depth; think:false turns it off. */
const THINK_ENABLED_EFFORT = "medium";
const THINK_DISABLED_EFFORT = "none";
const FALLBACK_TOOL_CALL_ID = "tool";
const NDJSON_CONTENT_TYPE = "application/x-ndjson";
const TRUNCATED_STREAM_MESSAGE = "upstream stream ended before the model finished";
const ERROR_MESSAGE_MAX_LENGTH = 500;
/** Headers that tell a client whether and when to retry (key limits, rate limits). */
const RETRY_HEADER_NAMES = ["retry-after", "x-should-retry"];

/** CORS headers every Ollama server route returns, including errors. */
export const OLLAMA_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

/**
 * An error in Ollama's shape: {"error": "..."} with the status and CORS headers.
 * @param {string} message error text
 * @param {number} status HTTP status
 * @returns {Response} Ollama error response
 */
export function ollamaError(message, status) {
  return Response.json({ error: message }, { status, headers: OLLAMA_CORS_HEADERS });
}

/**
 * A gateway error response (OpenAI-shaped {error:{message}}, a key denial, or plain
 * text) as an Ollama error with the same status and retry headers.
 * @param {Response} response the gateway's error response
 * @returns {Promise<Response>} Ollama error response
 */
export async function toOllamaErrorResponse(response) {
  const text = await response.text().catch(() => "");
  let message = text.slice(0, ERROR_MESSAGE_MAX_LENGTH) || `upstream returned ${response.status}`;
  try {
    const parsed = JSON.parse(text);
    message = parsed?.error?.message || (typeof parsed?.error === "string" ? parsed.error : message);
  } catch {
    // Not JSON: keep the raw text.
  }
  const errorResponse = ollamaError(message, response.status);
  for (const name of RETRY_HEADER_NAMES) {
    const value = response.headers.get(name);
    if (value !== null) errorResponse.headers.set(name, value);
  }
  return errorResponse;
}

/**
 * Map Ollama's Modelfile options to OpenAI request fields. num_predict -1 or 0 means
 * "no limit" and is dropped.
 * @param {object|undefined} options Ollama options object
 * @returns {object} OpenAI fields (temperature, top_p, seed, penalties, stop, max_tokens)
 */
export function mapOllamaOptions(options) {
  const mapped = {};
  for (const [ollamaName, openAiName] of Object.entries(OLLAMA_OPTION_TO_OPENAI)) {
    const value = options?.[ollamaName];
    if (value === undefined || value === null) continue;
    if (ollamaName === "num_predict" && !(value > 0)) continue;
    mapped[openAiName] = value;
  }
  return mapped;
}

/**
 * An Ollama image (bare base64, or already a data URL) to a data URL whose media type
 * matches the bytes: Ollama sends no type, and providers reject a mismatched one.
 * @param {string} image base64 image or data URL
 * @returns {string} data URL
 */
function imageDataUrlOf(image) {
  const text = String(image ?? "");
  if (text.startsWith("data:")) return text;
  const mimeType = IMAGE_MIME_BY_BASE64_PREFIX.find(([prefix]) => text.startsWith(prefix))?.[1];
  return `data:${mimeType ?? DEFAULT_IMAGE_MIME_TYPE};base64,${text}`;
}

/**
 * A message body as a string, or as OpenAI content parts when images are present.
 * @param {string} text Ollama message content
 * @param {string[]|undefined} images base64 images (PNG, JPEG, GIF or WebP)
 * @returns {string|object[]} OpenAI content
 */
function contentWithImages(text, images) {
  if (!Array.isArray(images) || images.length === 0) return text;
  return [
    { type: "text", text },
    ...images.map((image) => ({ type: "image_url", image_url: { url: imageDataUrlOf(image) } })),
  ];
}

/**
 * One Ollama tool call to an OpenAI tool call, arguments serialised to a JSON string.
 * @param {object} call Ollama tool call ({function:{name,arguments}})
 * @param {string} fallbackId id used when the call has none (Ollama clients send none)
 * @returns {object} OpenAI tool call
 */
function toOpenAiToolCall(call, fallbackId) {
  const args = call?.function?.arguments;
  return {
    id: call?.id || fallbackId,
    type: "function",
    function: {
      name: call?.function?.name,
      arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}),
    },
  };
}

/**
 * The id of the assistant tool call an Ollama tool result answers. Ollama links a
 * result to its call by tool_name only, while OpenAI and Anthropic upstreams reject a
 * tool_call_id that matches no earlier call: take the open call with the same name,
 * else the oldest open call.
 * @param {object} message Ollama tool message ({tool_name?, tool_call_id?})
 * @param {{id:string,name:string}[]} openCalls assistant tool calls without a result yet
 * @returns {string} tool_call_id
 */
function toolCallIdFor(message, openCalls) {
  if (message.tool_call_id) return message.tool_call_id;
  const call = openCalls.find((open) => open.name === message.tool_name) ?? openCalls[0];
  return call?.id ?? message.tool_name ?? FALLBACK_TOOL_CALL_ID;
}

/**
 * Ollama chat messages to OpenAI messages. Assistant tool calls get stable ids
 * (call_<message>_<call>) and each tool result carries the id of the call it answers.
 * @param {object[]} messages Ollama messages ({role, content, images?, tool_calls?, tool_name?})
 * @returns {object[]} OpenAI messages
 */
function toOpenAiMessages(messages) {
  let openCalls = [];
  return messages.map((message, messageIndex) => {
    const text = typeof message?.content === "string" ? message.content : "";
    if (message?.role === "tool") {
      const toolCallId = toolCallIdFor(message, openCalls);
      openCalls = openCalls.filter((open) => open.id !== toolCallId);
      return { role: "tool", content: text, tool_call_id: toolCallId };
    }
    const converted = { role: message?.role, content: contentWithImages(text, message?.images) };
    if (Array.isArray(message?.tool_calls) && message.tool_calls.length > 0) {
      converted.tool_calls = message.tool_calls.map((call, callIndex) => (
        toOpenAiToolCall(call, `call_${messageIndex}_${callIndex}`)
      ));
      openCalls = converted.tool_calls.map((call) => ({ id: call.id, name: call.function.name }));
    }
    return converted;
  });
}

/**
 * Ollama format to OpenAI response_format: "json" becomes json_object, a schema
 * becomes json_schema.
 * @param {string|object|undefined} format Ollama format field
 * @returns {object|undefined} response_format
 */
function responseFormatOf(format) {
  if (format === "json") return { type: "json_object" };
  if (format && typeof format === "object") {
    return { type: "json_schema", json_schema: { name: "response", schema: format } };
  }
  return undefined;
}

/**
 * Ollama think to reasoning_effort: true becomes
 * medium, false becomes none (thinking off), named levels stay intact until provider translation.
 * @param {boolean|string|undefined} think Ollama think field
 * @returns {string|undefined} reasoning_effort
 */
function reasoningEffortOf(think) {
  if (think === true) return THINK_ENABLED_EFFORT;
  if (think === false) return THINK_DISABLED_EFFORT;
  if (typeof think !== "string") return undefined;
  return REASONING_EFFORTS.has(think) ? think : undefined;
}

/**
 * Fields chat and generate share: model, stream (Ollama defaults to true), options,
 * response_format, reasoning_effort.
 * @param {object} body Ollama request
 * @returns {object} OpenAI request fields
 */
function sharedRequestFields(body) {
  const fields = { model: body.model, stream: body.stream !== false, ...mapOllamaOptions(body.options) };
  if (typeof body.logprobs === "boolean") fields.logprobs = body.logprobs;
  if (Number.isInteger(body.top_logprobs)) fields.top_logprobs = body.top_logprobs;
  const responseFormat = responseFormatOf(body.format);
  if (responseFormat) fields.response_format = responseFormat;
  const effort = reasoningEffortOf(body.think);
  if (effort) fields.reasoning_effort = effort;
  return fields;
}

/**
 * An Ollama /api/chat request to an OpenAI chat request. Ollama streams by default,
 * OpenAI does not: stream stays on unless the client says false.
 * @param {object} body Ollama request ({model, messages, tools?, format?, options?, think?})
 * @returns {object} OpenAI request
 */
export function ollamaChatToOpenAi(body) {
  const request = {
    ...sharedRequestFields(body),
    messages: toOpenAiMessages(Array.isArray(body.messages) ? body.messages : []),
  };
  if (Array.isArray(body.tools) && body.tools.length > 0) request.tools = body.tools;
  return request;
}

/**
 * An Ollama /api/generate request to an OpenAI chat request: system becomes a system
 * message, prompt the user message.
 * @param {object} body Ollama request ({model, prompt, system?, images?, options?, format?, think?})
 * @returns {object} OpenAI request
 */
export function ollamaGenerateToOpenAi(body) {
  const messages = [];
  if (typeof body.system === "string" && body.system) messages.push({ role: "system", content: body.system });
  messages.push({ role: "user", content: contentWithImages(String(body.prompt ?? ""), body.images) });
  return { ...sharedRequestFields(body), messages };
}

/**
 * An OpenAI finish_reason to an Ollama done_reason; everything but "length" is "stop".
 * @param {string|undefined} finishReason OpenAI finish reason
 * @returns {"length"|"stop"} Ollama done reason
 */
function doneReasonOf(finishReason) {
  return finishReason === "length" ? "length" : "stop";
}

/**
 * Parse an OpenAI tool call's JSON argument string; anything unparseable becomes an
 * empty object.
 * @param {string|object} raw arguments as Ollama wants them (object) or as OpenAI sends them (string)
 * @returns {object} parsed arguments
 */
function parseToolArguments(raw) {
  if (typeof raw !== "string") return raw ?? {};
  try {
    return JSON.parse(raw || "{}");
  } catch {
    return {};
  }
}

/**
 * OpenAI token usage to Ollama evaluation counts (prompt_eval_count, eval_count).
 * @param {object|undefined} usage OpenAI usage
 * @returns {object} Ollama counts, empty when unknown
 */
function usageFieldsOf(usage) {
  const fields = {};
  if (Number.isFinite(usage?.prompt_tokens)) fields.prompt_eval_count = usage.prompt_tokens;
  if (Number.isFinite(usage?.completion_tokens)) fields.eval_count = usage.completion_tokens;
  return fields;
}

/**
 * A non-streaming OpenAI chat completion to an Ollama /api/chat response: message,
 * done, done_reason, thinking, tool_calls (arguments back as an object) and the
 * evaluation counts.
 * @param {object} completion OpenAI chat completion
 * @param {string} model the Ollama model name to echo
 * @returns {object} Ollama chat response
 */
export function openAiToOllamaChat(completion, model) {
  const choice = completion?.choices?.[0] || {};
  const source = choice.message || {};
  const message = { role: source.role || "assistant", content: source.content ?? "" };
  if (source.reasoning_content) message.thinking = source.reasoning_content;
  if (Array.isArray(source.tool_calls) && source.tool_calls.length > 0) {
    message.tool_calls = source.tool_calls.map((call) => ({
      function: { name: call.function?.name, arguments: parseToolArguments(call.function?.arguments) },
    }));
  }
  return {
    model,
    created_at: new Date().toISOString(),
    message,
    done: true,
    done_reason: doneReasonOf(choice.finish_reason),
    ...(Array.isArray(choice.logprobs?.content) && { logprobs: choice.logprobs.content }),
    ...usageFieldsOf(completion?.usage),
  };
}

/**
 * A non-streaming OpenAI chat completion to an Ollama /api/generate response: the
 * text is in response.
 * @param {object} completion OpenAI chat completion
 * @param {string} model the Ollama model name to echo
 * @returns {object} Ollama generate response
 */
export function openAiToOllamaGenerate(completion, model) {
  const chat = openAiToOllamaChat(completion, model);
  const { message, ...rest } = chat;
  return { ...rest, response: message.content, ...(message.thinking ? { thinking: message.thinking } : {}) };
}

/**
 * An Ollama /api/embed or /api/embeddings request to an OpenAI embeddings request.
 * Ollama accepts a string, a list, or objects with text; media is not forwarded.
 * @param {object} body Ollama request ({model, input|prompt, dimensions?})
 * @returns {object} OpenAI embeddings request
 */
export function ollamaEmbedToOpenAi(body) {
  const raw = body.input ?? body.prompt;
  const asText = (item) => (typeof item === "string" ? item : String(item?.text ?? ""));
  const input = Array.isArray(raw) ? raw.map(asText) : asText(raw);
  const request = { model: body.model, input };
  if (Number.isInteger(body.dimensions)) request.dimensions = body.dimensions;
  return request;
}

/**
 * OpenAI embedding rows ordered by index, as plain vectors.
 * @param {object} embeddingsResponse OpenAI embeddings response ({data:[{index,embedding}]})
 * @returns {number[][]} vectors in input order
 */
function sortedEmbeddings(embeddingsResponse) {
  const rows = Array.isArray(embeddingsResponse?.data) ? [...embeddingsResponse.data] : [];
  return rows.sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((row) => row.embedding);
}

/**
 * An OpenAI embeddings response to Ollama /api/embed: a list of vectors.
 * @param {object} embeddingsResponse OpenAI embeddings response
 * @param {string} model the Ollama model name to echo
 * @returns {object} Ollama embed response ({model, embeddings, prompt_eval_count?})
 */
export function openAiToOllamaEmbed(embeddingsResponse, model) {
  return {
    model,
    embeddings: sortedEmbeddings(embeddingsResponse),
    ...(Number.isFinite(embeddingsResponse?.usage?.prompt_tokens)
      ? { prompt_eval_count: embeddingsResponse.usage.prompt_tokens }
      : {}),
  };
}

/**
 * An OpenAI embeddings response to the legacy Ollama /api/embeddings: a single vector.
 * @param {object} embeddingsResponse OpenAI embeddings response
 * @returns {{embedding:number[]}} Ollama embedding response
 */
export function openAiToOllamaEmbedding(embeddingsResponse) {
  return { embedding: sortedEmbeddings(embeddingsResponse)[0] ?? [] };
}

/**
 * One Ollama stream line. Chat puts the text in message, generate in response; both
 * carry thinking when present. A line with done:true also carries done_reason and the
 * token counts.
 * @param {string} model the Ollama model name to echo
 * @param {"chat"|"generate"} kind target endpoint
 * @param {{content?:string, thinking?:string, toolCalls?:object[], done:boolean, doneReason?:string, usage?:object}} fields line content
 * @returns {object} Ollama ChatResponse or GenerateResponse line
 */
function toStreamLine(model, kind, fields) {
  const line = { model, created_at: new Date().toISOString() };
  if (kind === "chat") {
    line.message = { role: "assistant", content: fields.content ?? "" };
    if (fields.thinking) line.message.thinking = fields.thinking;
    if (fields.toolCalls?.length) line.message.tool_calls = fields.toolCalls;
  } else {
    line.response = fields.content ?? "";
    if (fields.thinking) line.thinking = fields.thinking;
  }
  if (Array.isArray(fields.logprobs)) line.logprobs = fields.logprobs;
  line.done = fields.done;
  if (fields.done) Object.assign(line, { done_reason: fields.doneReason }, usageFieldsOf(fields.usage));
  return line;
}

/**
 * Collect the streamed pieces of OpenAI tool calls (keyed by index) into whole calls.
 * @param {Map<number,{name:string,arguments:string}>} pending calls seen so far
 * @param {object[]} deltas delta.tool_calls of one chunk
 */
function collectToolCallDeltas(pending, deltas) {
  for (const delta of deltas) {
    // Without an index: a delta with the last call's id, or with neither id nor name,
    // continues the last call; any other delta starts a new one.
    const last = pending.get(pending.size - 1);
    const continuesLast = last !== undefined && (delta.id ? delta.id === last.id : !delta.function?.name);
    const index = delta.index ?? (continuesLast ? pending.size - 1 : pending.size);
    const call = pending.get(index) ?? { id: delta.id, name: "", arguments: "" };
    if (delta.function?.name && !(continuesLast && call.name === delta.function.name)) call.name += delta.function.name;
    if (delta.function?.arguments) call.arguments += delta.function.arguments;
    pending.set(index, call);
  }
}

/**
 * The gateway's OpenAI SSE stream to Ollama NDJSON for /api/chat or /api/generate.
 * Text and thinking deltas become done:false lines; tool calls go out whole in one
 * done:false line when the model has finished; exactly one done:true line closes the
 * stream, with done_reason and the token counts (the usage chunk arrives after the
 * finish_reason chunk, so the closing line waits for [DONE] or the end of the body).
 * An error frame ends the stream with one {"error": "..."} line and no done line; so
 * does a body that ends with neither [DONE] nor a finish_reason (a truncated answer).
 * An SSE line that is not JSON is skipped.
 * @param {Response} response OpenAI-compatible SSE response from the gateway
 * @param {string} model the Ollama model name to echo
 * @param {"chat"|"generate"} kind target endpoint
 * @returns {Response} NDJSON response
 */
export function openAiStreamToOllama(response, model, kind) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const toolCalls = new Map();
  let buffer = "";
  let finishReason;
  let usage;
  let finished = false;

  const send = (controller, fields) => {
    controller.enqueue(encoder.encode(JSON.stringify(toStreamLine(model, kind, fields)) + "\n"));
  };

  const finish = (controller) => {
    if (finished) return;
    finished = true;
    if (kind === "chat" && toolCalls.size > 0) {
      const calls = [...toolCalls.values()].map((call) => ({
        function: { name: call.name, arguments: parseToolArguments(call.arguments) },
      }));
      send(controller, { toolCalls: calls, done: false });
    }
    send(controller, { done: true, doneReason: doneReasonOf(finishReason), usage });
  };

  // An error frame after the 200 (upstream timeout, abort): Ollama streams
  // {"error": "..."} and stops, so the client must not see a clean done:true.
  const failStream = (controller, error) => {
    finished = true;
    const message = typeof error === "string" ? error : error?.message || "upstream stream failed";
    controller.enqueue(encoder.encode(JSON.stringify({ error: message }) + "\n"));
  };

  const handleLine = (controller, line) => {
    if (finished || !line.startsWith("data:")) return;
    const data = line.slice("data:".length).trim();
    if (data === "[DONE]") return finish(controller);
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      return;
    }
    if (chunk?.error) return failStream(controller, chunk.error);
    if (chunk?.usage) usage = chunk.usage;
    const choice = chunk?.choices?.[0];
    if (!choice) return;
    const delta = choice.delta || {};
    const content = typeof delta.content === "string" ? delta.content : "";
    const thinking = delta.reasoning_content || delta.reasoning || "";
    const logprobs = choice.logprobs?.content;
    if (content || thinking || logprobs?.length) send(controller, { content, thinking, logprobs, done: false });
    if (Array.isArray(delta.tool_calls)) collectToolCallDeltas(toolCalls, delta.tool_calls);
    if (choice.finish_reason) finishReason = choice.finish_reason;
  };

  const converter = new TransformStream({
    transform(bytes, controller) {
      buffer += decoder.decode(bytes, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) handleLine(controller, line.trim());
    },
    flush(controller) {
      handleLine(controller, (buffer + decoder.decode()).trim());
      if (finished) return;
      // Neither [DONE] nor a finish_reason: the upstream stopped mid-answer. A clean
      // done line would make a truncated answer (or truncated tool arguments) look complete.
      if (finishReason) finish(controller);
      else failStream(controller, TRUNCATED_STREAM_MESSAGE);
    },
  });

  const source = response.body ?? new Response("").body;
  return new Response(source.pipeThrough(converter), {
    status: response.status,
    headers: { "Content-Type": NDJSON_CONTENT_TYPE, ...OLLAMA_CORS_HEADERS },
  });
}
