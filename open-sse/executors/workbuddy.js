import { DefaultExecutor } from "./default.js";
import { refreshProviderCredentials } from "../services/oauthCredentialManager.js";
import { applyWorkbuddyRepairs, withWorkbuddyHeaders } from "../utils/workbuddy.js";

// WorkBuddy is OpenAI-compatible but rejects channel attribution, streaming and
// chat-history shapes the default pipeline does not produce; wrap the default
// executor so reasoning replay and param filtering still run.
export class WorkBuddyExecutor extends DefaultExecutor {
  constructor() {
    super("workbuddy");
  }

  transformRequest(model, body, stream, credentials) {
    return applyWorkbuddyRepairs(super.transformRequest(model, body, stream, credentials));
  }

  buildHeaders(credentials, stream, url, model, body) {
    const headers = super.buildHeaders(credentials, stream, url, model, body);
    return withWorkbuddyHeaders(headers, body);
  }

  refreshCredentials(credentials, log) {
    return refreshProviderCredentials("workbuddy", credentials, log);
  }
}
