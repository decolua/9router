// Caveman injector: appends a caveman-style instruction into the system message
// of the final request body, just before it is dispatched to the provider executor.

import { injectSystemPrompt } from "./systemInject.js";
import { getPromptText } from "./promptStore.js";

export function injectCaveman(body, format, level) {
  injectSystemPrompt(body, format, getPromptText("caveman", level));
}
