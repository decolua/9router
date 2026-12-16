import { RESPONSES_EVENT as E, RESPONSES_ITEM as R, RESPONSES_STATUS } from "../translator/schema/index.js";
import { safeParseJSON } from "../translator/concerns/json.js";
import { splitSseFrames } from "../utils/sse.js";

const MAX_ROUNDS = 4;
const MAX_MATCHES = 5;
const CLIENT_SEARCH = {
  type: R.TOOL_SEARCH, execution: "client",
  description: "Find and load tools by name or keywords describing the task.",
  parameters: {
    type: "object", properties: { query: { type: "string" } },
    required: ["query"], additionalProperties: false,
  },
};

export function isSearchRejection(text) {
  return /\b(?:tool[_ -]?search(?:_call|_output)?|defer[_ -]?loading)\b/i.test(text);
}

// Only look up definitions from this request. Never execute a function or
// evaluate a model-supplied regex. Prefer exact names, then keyword matches.
function lookup(catalog, args) {
  const query = String(args?.query || args?.goal || "").slice(0, 500).toLowerCase().replace(/^select:/, "").trim();
  if (!query) return [];
  const exact = catalog.find(t => t.name.toLowerCase() === query);
  if (exact) return [exact];
  const words = [...new Set(query.match(/[\p{L}\p{N}]+/gu))];
  const hits = catalog.map(tool => {
    const name = tool.name.toLowerCase();
    const description = tool.description?.toLowerCase() || "";
    const matched = words.filter(word => name.includes(word) || description.includes(word));
    const nameMatches = matched.filter(word => name.includes(word)).length;
    return { tool, count: matched.length, nameMatches };
  }).filter(hit => hit.count).sort((a, b) => b.count - a.count || b.nameMatches - a.nameMatches);
  return hits.filter(hit => hit.count === hits[0].count).slice(0, MAX_MATCHES).map(hit => hit.tool);
}

// Convert previously hosted pairs to client pairs with deterministic local IDs.
function clientHistory(input) {
  let index = 0;
  return input.map(item => {
    if (item.type === R.TOOL_SEARCH_CALL) {
      return { ...item, execution: "client", call_id: `call_search_${++index}`,
        arguments: { query: item.arguments.paths.join(", ") } };
    }
    if (item.type === R.TOOL_SEARCH_OUTPUT) {
      return { ...item, execution: "client", call_id: `call_search_${index}`, tools: item.tools.map(loadedTool) };
    }
    return item;
  });
}

function loadedTool(tool) {
  const definition = { ...tool };
  delete definition.defer_loading;
  return definition;
}

function parseFrame(frame) {
  const data = frame.match(/^data:[ \t]*(.+)$/m)?.[1];
  const event = safeParseJSON(data, null);
  if (!event || typeof event !== "object") return null;
  event.type ||= frame.match(/^event:[ \t]*(.+)$/m)?.[1]?.trim();
  return event.type ? event : null;
}

async function* events(stream) {
  const state = { pending: "" };
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    for (const frame of splitSseFrames(state, decoder.decode(chunk, { stream: true }))) {
      const event = parseFrame(frame);
      if (event) yield event;
    }
  }
  const tail = parseFrame(state.pending + decoder.decode());
  if (tail) yield tail;
}

const encoder = new TextEncoder();
function encode(event) {
  return encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

// Emit one continuous Responses stream. Only the final completion reaches
// Claude. Reindex done items for the SSE-to-JSON collector across rounds.
async function* continueSearch(response, body, catalog, execute) {
  let index = 0;
  const totals = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  for (let round = 0; ; round++) {
    const items = [];
    let outputs;
    for await (const event of events(response.body)) {
      if (event.type === E.OUTPUT_ITEM_DONE) {
        event.output_index = index++;
        const item = { ...event.item };
        delete item.id;
        items.push(item);
      }
      if (event.type === E.COMPLETED || event.type === "response.done") {
        // Some gateways return the completed output without individual done events.
        if (!items.length && Array.isArray(event.response?.output)) {
          for (const item of event.response.output) {
            const replay = { ...item };
            delete replay.id;
            items.push(replay);
            yield encode({ type: E.OUTPUT_ITEM_DONE, output_index: index++, item });
          }
        }
        const usage = event.response?.usage || {};
        for (const key of Object.keys(totals)) totals[key] += usage[key] || 0;
        const calls = items.filter(item => item.type === R.TOOL_SEARCH_CALL && item.call_id);
        if (!calls.length) {
          event.response = { ...event.response, usage: { ...usage, ...totals } };
          yield encode(event);
          return;
        }
        if (round >= MAX_ROUNDS) {
          yield encode({ type: E.FAILED, response: { error: { message: "Tool search round limit reached" } } });
          return;
        }
        outputs = calls.map(call => ({
          type: R.TOOL_SEARCH_OUTPUT, execution: "client", call_id: call.call_id,
          status: RESPONSES_STATUS.COMPLETED,
          tools: lookup(catalog, safeParseJSON(call.arguments, {})).map(loadedTool),
        }));
        break;
      }
      yield encode(event);
    }
    if (!outputs) return;
    for (const item of outputs) yield encode({ type: E.OUTPUT_ITEM_DONE, output_index: index++, item });
    body = { ...body, input: [...body.input, ...items, ...outputs] };
    const result = await execute(body);
    response = result.response;
    if (!response.ok) {
      response.body?.cancel().catch(() => {});
      yield encode({ type: E.FAILED, response: { error: { message: `Tool search continuation failed (HTTP ${response.status})` } } });
      return;
    }
  }
}

export async function runClientSearch(request, execute) {
  const catalog = request.tools.filter(t => t.defer_loading);
  const tools = request.tools.filter(t => !t.defer_loading && t.type !== R.TOOL_SEARCH);
  const body = { ...request, tools: [...tools, CLIENT_SEARCH], input: clientHistory(request.input) };
  const result = await execute(body);
  if (!result.response.ok) return result;
  const stream = ReadableStream.from(continueSearch(result.response, body, catalog, execute));
  return { ...result, response: new Response(stream, { headers: { "Content-Type": "text/event-stream" } }) };
}
