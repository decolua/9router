import { DefaultExecutor } from "./default.js";
import { CLAUDE_EXTRA_USAGE_ERROR } from "../config/errorConfig.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";
import { storeClaudeThinking, rememberClaudeSignatures, buildThinkingRecoveryBody } from "../services/claudeThinkingStore.js";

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

  parseError(response, bodyText) {
    if (response.status === HTTP_STATUS.BAD_REQUEST) {
      try {
        const { error } = JSON.parse(bodyText);
        const message = error?.message;
        if (typeof message === "string" && message.toLowerCase().startsWith(CLAUDE_EXTRA_USAGE_ERROR)) {
          return { status: HTTP_STATUS.PAYMENT_REQUIRED, message };
        }
      } catch {
        // Keep the original error for non-JSON upstream responses.
      }
    }
    return super.parseError(response, bodyText);
  }

  async execute(args) {
    let result = await super.execute(args);
    const recoveryBody = result.response?.status === HTTP_STATUS.BAD_REQUEST
      ? await buildThinkingRecoveryBody(result.response, args.body)
      : null;
    if (recoveryBody) {
      args.log?.warn?.("THINKING", `claude/${args.model} rejected restored thinking, resending without it`);
      result = await super.execute({ ...args, body: recoveryBody });
    }
    if (!result.response?.ok) return result;
    const binding = { provider: this.provider, model: args.model, connectionId: args.credentials?.connectionId };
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
      const captured = { content: message.content, ...binding, model: message.model || binding.model };
      rememberClaudeSignatures(captured);
      if (storeBlocks) storeClaudeThinking(captured);
    })
    .catch(() => { /* capture is best-effort; the client response is unaffected */ });
  return new Response(clientBranch, { status: response.status, statusText: response.statusText, headers: response.headers });
}

async function collect(stream, isStream) {
  const text = await new Response(stream).text();
  return isStream ? assembleFromSse(text) : JSON.parse(text);
}

// Rebuild the assistant content (thinking + tool_use only) from Anthropic SSE events.
function assembleFromSse(text) {
  const blocks = [];
  let model = null;
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    let ev;
    try { ev = JSON.parse(line.slice(5)); } catch { continue; }
    if (ev.type === "message_start") model = ev.message?.model || null;
    else if (ev.type === "content_block_start") blocks[ev.index] = { ...ev.content_block };
    else if (ev.type === "content_block_delta" && blocks[ev.index]) {
      const block = blocks[ev.index];
      if (ev.delta?.type === "thinking_delta") block.thinking = (block.thinking || "") + ev.delta.thinking;
      else if (ev.delta?.type === "signature_delta") block.signature = (block.signature || "") + ev.delta.signature;
    }
  }
  return { model, content: blocks.filter(Boolean) };
}
