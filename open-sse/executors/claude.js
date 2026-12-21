import { DefaultExecutor } from "./default.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";
import { storeClaudeThinking, buildThinkingRecoveryBody } from "../services/claudeThinkingStore.js";

// Claude Code replays its own signed thinking; it only needs its signatures remembered, not stored.
const NATIVE_CLIENT_TOOL = "claude";

/**
 * Claude (Anthropic OAuth) executor. On top of the default transport it remembers every
 * thinking signature Anthropic issues (so replays survive signature format changes), keeps
 * signed thinking for clients that cannot replay it (OpenAI / Responses / Gemini...), and
 * resends once without restored blocks when Anthropic rejects them.
 */
export class ClaudeExecutor extends DefaultExecutor {
  constructor() {
    super("claude");
  }

  async execute(args) {
    const binding = args.claudeBinding;
    let result = await super.execute(args);
    if (!binding?.sessionKey || !binding.connectionId) return result;
    const recoveryBody = result.response?.status === HTTP_STATUS.BAD_REQUEST
      ? await buildThinkingRecoveryBody(result.response, args.body, binding)
      : null;
    if (recoveryBody) {
      args.log?.warn?.("THINKING", `claude/${args.model} rejected restored thinking, resending without it`);
      result = await super.execute({ ...args, body: recoveryBody });
    }
    if (!result.response?.ok) return result;
    return { ...result, response: captureSignedThinking(result.response, binding, args.clientTool !== NATIVE_CLIENT_TOOL) };
  }
}

// Read the response on a tee'd branch so the client stream is untouched.
function captureSignedThinking(response, binding, storeBlocks) {
  if (!response.body) return response;
  const [clientBranch, captureBranch] = response.body.tee();
  const isStream = (response.headers.get("content-type") || "").includes("text/event-stream");
  collect(captureBranch, isStream)
    .then((message) => {
      if (!message) return;
      storeClaudeThinking({ ...binding, content: message.content }, storeBlocks);
    })
    .catch(() => console.warn("[THINKING] Skipped unreadable Claude response"));
  return new Response(clientBranch, { status: response.status, statusText: response.statusText, headers: response.headers });
}

async function collect(stream, isStream) {
  const text = await new Response(stream).text();
  return isStream ? assembleFromSse(text) : JSON.parse(text);
}

// Rebuild the assistant content (thinking + tool_use only) from Anthropic SSE events.
function assembleFromSse(text) {
  const blocks = [];
  let complete = false;
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    let ev;
    try { ev = JSON.parse(line.slice(5)); } catch { continue; }
    if (ev.type === "error") return null;
    if (ev.type === "message_stop") complete = true;
    else if (ev.type === "content_block_start") blocks[ev.index] = { ...ev.content_block };
    else if (ev.type === "content_block_delta" && blocks[ev.index]) {
      const block = blocks[ev.index];
      if (ev.delta?.type === "thinking_delta") block.thinking = (block.thinking || "") + ev.delta.thinking;
      else if (ev.delta?.type === "signature_delta") block.signature = (block.signature || "") + ev.delta.signature;
    }
  }
  return complete ? { content: blocks.filter(Boolean) } : null;
}
