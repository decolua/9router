import { CLAUDE_BLOCK as C, RESPONSES_ITEM as R } from "../schema/index.js";
import { safeParseJSON } from "./json.js";

// Internal markers, never serialized or accepted from a client.
export const CLAUDE_SEARCH = Symbol("claudeToolSearch");
export const SEARCH_BLOCKS = Symbol("searchBlocks");
export const PLACEHOLDER = "DeferredToolPlaceholder";

export function isSearch(tool) {
  return tool?.name === "ToolSearch" || tool?.type?.startsWith?.("tool_search_tool_")
    || [R.TOOL_SEARCH, "tool_search_tool_regex", "tool_search_tool_bm25"].includes(tool?.name);
}

export function hasDeferredTools(body) {
  return Array.isArray(body?.tools) && body.tools.some(t => t?.defer_loading === true);
}

export function searchToolName(body) {
  const name = body.tools.find(isSearch)?.name;
  return name && name !== "ToolSearch" ? name : "tool_search_tool_bm25";
}

// Hosted calls have null call_id. Pair them in order, and use an independent
// Anthropic ID so a store=false replay never depends on a stored Responses item.
export function searchBlocks(item, state) {
  if (item?.type === R.TOOL_SEARCH_CALL) {
    const id = "srvtoolu_" + crypto.randomUUID().replaceAll("-", "");
    state.pendingSearches ??= [];
    state.pendingSearches.push({ id, callId: item.call_id });
    const args = safeParseJSON(item.arguments, {}) || {};
    const query = args.query || args.goal || (Array.isArray(args.paths) ? args.paths.join(", ") : "");
    return [{ type: C.SERVER_TOOL_USE, id, name: state.searchToolName, input: { query } }];
  }
  if (item?.type !== R.TOOL_SEARCH_OUTPUT) return [];
  const pending = state.pendingSearches || [];
  const index = pending.findIndex(call => (call.callId ?? null) === (item.call_id ?? null));
  if (index < 0) return [];
  const [{ id }] = pending.splice(index, 1);
  const names = (item.tools || []).flatMap(tool => tool.tools || [tool]).map(t => t.name).filter(Boolean);
  return [{
    type: C.TOOL_SEARCH_RESULT, tool_use_id: id,
    content: { type: C.TOOL_SEARCH_CONTENT, tool_references: [...new Set(names)].map(tool_name => ({
      type: C.TOOL_REFERENCE, tool_name,
    })) },
  }];
}
