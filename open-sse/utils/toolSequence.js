/**
 * Tool-sequence invariant repair.
 *
 * Providers such as Cerebras validate strictly: a message with role "tool" must follow an
 * assistant message that declares the matching tool_call id, and every declared tool_call must be
 * answered. Aggressive history pruning (slice last N messages) breaks both rules by cutting the
 * assistant tool_calls turn and leaving its tool results orphaned — the request then dies with
 * 400 wrong_api_format even though the conversation was well formed on the client.
 *
 * repairToolSequence() makes an arbitrary message list satisfy the invariant:
 *   - orphan tool message  -> converted to a user message carrying the same text (content survives)
 *   - unanswered tool_call -> a synthetic "(no result returned)" tool message is inserted
 */

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p && p.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n");
  }
  return "";
}

export function repairToolSequence(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return { messages, changed: 0 };

  let changed = 0;
  const out = [];
  let pending = new Set();

  const flushPending = () => {
    if (pending.size === 0) return;
    for (const id of pending) {
      out.push({ role: "tool", tool_call_id: id, content: "(no result returned)" });
      changed += 1;
    }
    pending = new Set();
  };

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") {
      out.push(msg);
      continue;
    }
    const role = msg.role;

    // Tool results -------------------------------------------------------
    if (role === "tool" || role === "function") {
      const id = msg.tool_call_id || msg.name || "";
      if (id && pending.has(id)) {
        pending.delete(id);
        out.push(msg);
      } else {
        // Orphan result: keep the payload, but as a user turn so the sequence stays legal.
        const label = msg.name ? ` ${msg.name}` : "";
        out.push({ role: "user", content: `[tool result${label}]\n${textOf(msg.content)}` });
        changed += 1;
      }
      continue;
    }

    // Any non-tool message closes the previous tool sequence.
    flushPending();

    if (role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      for (const tc of msg.tool_calls) {
        const id = tc && tc.id;
        if (id) pending.add(id);
      }
    }
    out.push(msg);
  }

  flushPending();
  return { messages: out, changed };
}
