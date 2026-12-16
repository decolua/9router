import { CLAUDE_BLOCK as C, RESPONSES_ITEM as R, ROLE, RESPONSES_STATUS } from "../schema/index.js";
import { claudeToOpenAIRequest } from "./claude-to-openai.js";
import { openaiToOpenAIResponsesRequest } from "./openai-responses.js";
import { clampResponsesCallId } from "../formats/responsesApi.js";
import { CLAUDE_SEARCH, PLACEHOLDER, isSearch } from "../concerns/codexToolSearch.js";

// Keep the ordinary bridge for messages, images, schemas and thinking. Split at
// searches because Chat Completions has no equivalent of an inline tool load.
export function claudeToCodexRequest(model, body, stream, credentials) {
  const convert = source => openaiToOpenAIResponsesRequest(model,
    claudeToOpenAIRequest(model, source, stream, credentials, { skipToolRepair: true }), stream, credentials);

  // CC may advertise a placeholder and only send the definitions *after*
  // ToolSearch runs locally. Keep that function callable and load its results
  // inline, so newly discovered schemas never change the initial tools prefix.
  const local = body.tools.some(t => t.name === PLACEHOLDER) && body.tools.some(t => t.name === "ToolSearch");
  const tools = body.tools.filter(t => t.name !== PLACEHOLDER && (local || !isSearch(t)));
  const result = convert({ ...body, tools, messages: [] });
  result[CLAUDE_SEARCH] = true;
  const deferred = new Set(tools.filter(t => t.defer_loading === true).map(t => t.name));
  const catalog = new Map();
  for (const tool of result.tools) {
    if (!deferred.has(tool.name)) continue;
    if (!local) tool.defer_loading = true;
    catalog.set(tool.name, tool);
  }
  // MCP servers can finish discovery in different orders. Keep eager tools
  // in client order and give the deferred catalog a stable order of its own.
  result.tools = result.tools.filter(t => !catalog.has(t.name));
  if (!local) {
    for (const name of [...catalog.keys()].sort()) result.tools.push(catalog.get(name));
    result.tools.push({ type: R.TOOL_SEARCH });
  }

  const searchName = body.tools.find(isSearch)?.name;
  const calls = new Map();
  const loaded = new Set();
  let pending = [];
  function flush() {
    if (!pending.length) return;
    result.input.push(...convert({ messages: pending }).input);
    pending = [];
  }

  function load(id, refs) {
    const call = calls.get(id);
    calls.delete(id);
    const names = [...new Set(refs.filter(r => r?.type === C.TOOL_REFERENCE).map(r => r.tool_name))];
    const found = names.filter(name => catalog.has(name) && !loaded.has(name));
    for (const name of found) loaded.add(name);
    const definitions = found.map(name => catalog.get(name));
    if (local) {
      if (call?.type === C.TOOL_USE) {
        const call_id = clampResponsesCallId(id);
        result.input.push(
          { type: R.FUNCTION_CALL, call_id, name: call.name, arguments: JSON.stringify(call.input || {}) },
          { type: R.FUNCTION_CALL_OUTPUT, call_id, output: names.filter(n => catalog.has(n)).join(", ") || "No matches" },
        );
      }
      if (definitions.length) result.input.push({ type: R.ADDITIONAL_TOOLS, role: ROLE.DEVELOPER, tools: definitions });
      return;
    }
    if (!call && !definitions.length) return;
    // Hosted search has no call_id. Reconstruct full items from the current
    // catalog, never replay server IDs or accept schemas supplied in history.
    const paths = names.filter(n => catalog.has(n));
    const base = { execution: "server", call_id: null, status: RESPONSES_STATUS.COMPLETED };
    result.input.push(
      { type: R.TOOL_SEARCH_CALL, ...base, arguments: { paths } },
      { type: R.TOOL_SEARCH_OUTPUT, ...base, tools: definitions },
    );
  }

  for (const msg of body.messages || []) {
    if (!Array.isArray(msg.content)) {
      pending.push(msg);
      continue;
    }
    let parts = [];
    function queue() {
      if (parts.length) pending.push({ ...msg, content: parts });
      parts = [];
    }
    for (const block of msg.content) {
      if ((block.type === C.SERVER_TOOL_USE || block.type === C.TOOL_USE)
        && (isSearch(block) || (searchName && block.name === searchName))) {
        calls.set(block.id, block);
        continue;
      }
      const refs = block.type === C.TOOL_SEARCH_RESULT ? block.content?.tool_references
        : block.type === C.TOOL_RESULT && Array.isArray(block.content) ? block.content
        : block.type === C.TOOL_REFERENCE ? [block] : null;
      if (block.type === C.TOOL_SEARCH_RESULT || (block.type === C.TOOL_RESULT && calls.has(block.tool_use_id))
        || refs?.some(r => r?.type === C.TOOL_REFERENCE)) {
        queue();
        flush();
        load(block.tool_use_id, Array.isArray(refs) ? refs : []);
      } else {
        // A compacted turn can retain a function call but lose its search.
        if (block.type === C.TOOL_USE && catalog.has(block.name) && !loaded.has(block.name)) {
          queue();
          flush();
          load(null, [{ type: C.TOOL_REFERENCE, tool_name: block.name }]);
        }
        parts.push(block);
      }
    }
    queue();
  }
  flush();

  // store=false cannot resolve either half of a truncated function exchange.
  // Match across search boundaries before removing orphaned calls and results.
  const waiting = new Map();
  const paired = new Set();
  for (const item of result.input) {
    if (item.type === R.FUNCTION_CALL) waiting.set(item.call_id, item);
    if (item.type === R.FUNCTION_CALL_OUTPUT && waiting.has(item.call_id)) {
      paired.add(waiting.get(item.call_id));
      paired.add(item);
      waiting.delete(item.call_id);
    }
  }
  result.input = result.input.filter(item => paired.has(item)
    || (item.type !== R.FUNCTION_CALL && item.type !== R.FUNCTION_CALL_OUTPUT));
  return result;
}
