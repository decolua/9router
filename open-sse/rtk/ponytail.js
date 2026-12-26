// Ponytail injector: appends the "lazy senior dev" instruction into the system
// message of the final request body, just before dispatch to the provider executor.

import { injectSystemPrompt } from "./systemInject.js";
import { getPromptText } from "./promptStore.js";

export function injectPonytail(body, format, level) {
  injectSystemPrompt(body, format, getPromptText("ponytail", level));
}
