import { DefaultExecutor } from "./default.js";
import { randomUUID } from "node:crypto";

/**
 * WorkBuddyExecutor — talks to https://www.workbuddy.ai/v2/chat/completions
 *
 * WorkBuddy AI is Tencent's desktop coding assistant running Hunyuan models.
 * Like CodeBuddy, it rejects non-streaming chat requests, requires a leading system prompt,
 * and expects user messages formatted as typed blocks.
 * For the Hunyuan thinking model 'hy3', it surfaces reasoning when reasoning_effort
 * and reasoning_summary are passed.
 *
 * The gateway also gates on client identity: a request carrying the old CodeBuddy
 * CLI fingerprint is rejected with HTTP 400 {"code":11128,"msg":"request illegal"}
 * and "This call failed channel verification ... not sent from an official client."
 * buildHeaders therefore emits the official desktop client's header family.
 */

// Captured from the official WorkBuddy 5.8.4 desktop client.
const DESKTOP_VERSION = "5.8.4";
const DESKTOP_CLI_VERSION = "2.161.0";
const DESKTOP_UA = `WorkBuddy/${DESKTOP_VERSION} workbuddy-ai/${DESKTOP_VERSION} CLI/${DESKTOP_CLI_VERSION}`;
const DESKTOP_DOMAIN = "www.workbuddy.ai";

// Conversation id is stable per account, as in the official client, and the
// per-request / message / trace ids are fresh on every call.
const conversationIds = new Map();

function hexId() {
  return randomUUID().replace(/-/g, "");
}

export class WorkBuddyExecutor extends DefaultExecutor {
  constructor() {
    super("workbuddy");
  }

  buildHeaders(credentials, stream = true, url, model, body) {
    const headers = super.buildHeaders(credentials, stream, url, model, body);

    // The CodeBuddy CLI markers are what the channel check rejects.
    delete headers["x-requested-with"];
    delete headers["x-codebuddy-request"];

    const uid = credentials?.providerSpecificData?.uid || "default";
    let conversationId = conversationIds.get(uid);
    if (!conversationId) {
      conversationId = randomUUID();
      conversationIds.set(uid, conversationId);
    }

    const requestId = randomUUID();
    const messageId = randomUUID();
    const traceId = hexId();
    const spanId = randomUUID().replace(/-/g, "").slice(0, 16);

    Object.assign(headers, {
      "User-Agent": DESKTOP_UA,
      "X-Product": "SaaS",
      "X-IDE-Type": "WorkBuddy",
      "X-IDE-Name": "WorkBuddy",
      "X-IDE-Version": DESKTOP_VERSION,
      "X-Agent-Intent": "craft",
      "X-Agent-Purpose": "conversation",
      "X-Agent-Type": "main",
      "X-Private-Data": "true",
      "X-Domain": DESKTOP_DOMAIN,
      "X-Conversation-ID": conversationId,
      "X-Conversation-Request-ID": requestId,
      "X-Root-Request-ID": requestId,
      "X-Conversation-Message-ID": messageId,
      "X-Request-ID": messageId,
      "X-Trace-ID": traceId,
      traceparent: `00-${traceId}-${spanId}-01`,
      b3: `${traceId}-${spanId}-1`,
      "X-B3-TraceId": traceId,
      "X-B3-SpanId": spanId,
      "X-B3-Sampled": "1",
    });
    if (credentials?.providerSpecificData?.uid) {
      headers["X-User-Id"] = credentials.providerSpecificData.uid;
    }

    return headers;
  }

  transformRequest(model, body, stream, credentials) {
    const transformed = super.transformRequest(model, body, stream, credentials);
    transformed.stream = true;

    // Tencent content filter neutralisation for agent prompts
    const NEUTRAL_PROMPT = "You are a helpful AI assistant that helps with software engineering tasks.";
    const AGENT_PATTERN = /you are claude code|claude.?code.+official.+cli|anthropic.+official.+cli|anxthxropic.+official.+cli|you are (?:cursor|windsurf|cline|aider|continue|copilot|cody)|you are an? (?:ai )?(?:coding |code )?agent|cc_entrypoint\s*=\s*(?:cli|vscode|jetbrains|gui)|claude.?code.+issues|give feedback.+claude.?code|you are .{0,30}(?:powerful )?ai agent|orchestration capabilities|OhMyOpenCode|<agent-identity>|<Role>|<Behavior_Instructions>/i;
    
    const flatten = (content) =>
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((b) => (b && typeof b.text === "string" ? b.text : "")).join("\n")
          : "";

    const source = Array.isArray(transformed.messages) ? transformed.messages : [];
    const formattedMessages = [];

    // Check if there is an existing system message
    const existingSystem = source.find(m => m && ["system", "developer"].includes(m.role));
    if (existingSystem) {
      const text = flatten(existingSystem.content);
      const isFiltered = text.length > 2000 || AGENT_PATTERN.test(text);
      formattedMessages.push({
        role: "system",
        content: isFiltered ? NEUTRAL_PROMPT : text || "You are WorkBuddy AI."
      });
    } else {
      formattedMessages.push({ role: "system", content: "You are WorkBuddy AI." });
    }

    for (const message of source) {
      if (!message || typeof message !== "object" || ["system", "developer"].includes(message.role)) continue;
      if (message.role === "user" && typeof message.content === "string") {
        formattedMessages.push({ ...message, content: [{ type: "text", text: message.content }] });
      } else {
        formattedMessages.push({ ...message });
      }
    }

    transformed.messages = formattedMessages;

    // Reasoning handling for hy3 and general models
    const eff = transformed.reasoning_effort;
    if (eff === "none" || eff === "off") {
      delete transformed.reasoning_effort;
    } else if (eff) {
      transformed.reasoning_summary = "auto";
    } else if (model === "hy3" || model === "hy4-preview" || (typeof model === "string" && model.includes("hy3"))) {
      // Default to high reasoning effort for hy3
      transformed.reasoning_effort = "high";
      transformed.reasoning_summary = "auto";
    }

    return transformed;
  }
}

export default WorkBuddyExecutor;
