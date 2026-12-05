// Antislop UI injector: appends the anti-slop UI instruction into the system message
// of the final request body, just before dispatch to the provider executor.

import { injectSystemPrompt } from "./systemInject.js";
import { ANTISLOP_UI_PROMPTS } from "./antislopPrompts.js";

export function injectAntislopUi(body, format, level = "full") {
  injectSystemPrompt(body, format, ANTISLOP_UI_PROMPTS[level] || ANTISLOP_UI_PROMPTS.full);
}
