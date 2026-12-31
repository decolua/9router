import { DefaultExecutor } from "./default.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";
import { captureClaudeThinking, buildThinkingRecoveryBody } from "../services/claudeThinkingStore.js";
import { addDefaultThinking } from "../translator/formats/claude.js";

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
    const recovery = binding.policy?.recovery ?? this.config.thinkingReplay?.recovery;
    const recoveryBody = recovery === "retry" && !args.signal?.aborted && result.response?.status === HTTP_STATUS.BAD_REQUEST
      ? await buildThinkingRecoveryBody(result.response, args.body, binding)
      : null;
    if (recoveryBody) {
      args.log?.warn?.("THINKING", `claude/${args.model} rejected restored thinking, resending without it`);
      result = await super.execute({ ...args, body: addDefaultThinking(recoveryBody, this.provider, binding.policy) });
    }
    if (!result.response?.ok) return result;
    return { ...result, response: captureClaudeThinking(result.response, binding, args.clientTool !== NATIVE_CLIENT_TOOL) };
  }
}
