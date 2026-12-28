import { DefaultExecutor } from "./default.js";
import { resolveQwencloudBaseHost } from "../providers/qwencloudHost.js";

export class QwencloudExecutor extends DefaultExecutor {
  constructor() {
    super("qwencloud");
  }

  buildUrl(model, stream, urlIndex = 0, credentials = null) {
    const host = resolveQwencloudBaseHost(credentials);
    const fmt = credentials?.runtimeTransport?.format;
    if (fmt === "claude") {
      return `${host}/apps/anthropic/v1/messages`;
    }
    if (fmt === "openai-responses") {
      return `${host}/compatible-mode/v1/responses`;
    }
    return `${host}/compatible-mode/v1/chat/completions`;
  }
}
