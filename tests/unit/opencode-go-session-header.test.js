import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args),
}));

const { OpenCodeGoExecutor } = await import("../../open-sse/executors/opencode-go.js");
const { DefaultExecutor } = await import("../../open-sse/executors/default.js");
const { getExecutor } = await import("../../open-sse/executors/index.js");
const { clearOpenCodeGoSessionStore, resolveOpenCodeGoSessionId } = await import("../../open-sse/utils/opencodeGoSession.js");
const {
  BASIC_CHAT_STORAGE_KEYS,
  createBasicChatSession,
  loadBasicChatSessions,
} = await import("../../src/app/(dashboard)/dashboard/basic-chat/sessionLifecycle.js");

const SESSION_HEADER = "x-opencode-session";
const CONVERSATION_A = "424b6188-a504-4d16-87d8-1ef1bb7d01ac";
const CONVERSATION_B = "f12e84fa-91cf-4793-ab6b-8b26a828f979";

function response(status = 200) {
  return new Response("{}", { status, headers: { "content-type": "application/json" } });
}

function credentials(conversationId, extra = {}) {
  return {
    apiKey: "secret-api-key",
    connectionId: "provider-connection",
    rawHeaders: { "x-opencode-session": conversationId },
    ...extra,
  };
}

function sentSession(callIndex) {
  return fetchMock.mock.calls[callIndex][1].headers[SESSION_HEADER];
}

beforeEach(() => {
  fetchMock.mockReset();
  clearOpenCodeGoSessionStore();
});

describe("OpenCode Go session header", () => {
  it("uses the provider-specific executor and includes a non-empty header", async () => {
    fetchMock.mockResolvedValue(response());
    expect(getExecutor("opencode-go")).toBeInstanceOf(OpenCodeGoExecutor);

    await new OpenCodeGoExecutor().execute({
      model: "glm-5.3-flash",
      body: { messages: [{ role: "user", content: "hello" }] },
      stream: false,
      credentials: credentials(CONVERSATION_A),
    });

    expect(sentSession(0)).toBe(CONVERSATION_A);
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer secret-api-key");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).messages[0].content).toBe("hello");
  });

  it("preserves the selected Claude transport authentication", async () => {
    fetchMock.mockResolvedValue(response());
    const executor = new OpenCodeGoExecutor();
    const claudeTransport = executor.config.transports.find((transport) => transport.format === "claude");

    await executor.execute({
      model: "minimax-m3",
      body: { messages: [{ role: "user", content: "hello" }] },
      stream: false,
      credentials: credentials(CONVERSATION_A, { runtimeTransport: claudeTransport }),
    });

    expect(fetchMock.mock.calls[0][0]).toBe("https://opencode.ai/inference/go/anthropic/v1/messages");
    expect(fetchMock.mock.calls[0][1].headers["x-api-key"]).toBe("secret-api-key");
    expect(sentSession(0)).toBe(CONVERSATION_A);
  });

  it("keeps the same value across turns in one conversation", async () => {
    fetchMock.mockResolvedValue(response());
    const executor = new OpenCodeGoExecutor();

    await executor.execute({ model: "glm-5.3-flash", body: { messages: [{ role: "user", content: "one" }] }, stream: false, credentials: credentials(CONVERSATION_A) });
    await executor.execute({ model: "glm-5.3-flash", body: { messages: [{ role: "user", content: "one" }, { role: "assistant", content: "reply" }, { role: "user", content: "two" }] }, stream: false, credentials: credentials(CONVERSATION_A) });

    expect(sentSession(1)).toBe(sentSession(0));
  });

  it("keeps the same value for the original request and a bounded retry", async () => {
    fetchMock.mockResolvedValueOnce(response(502)).mockResolvedValueOnce(response());
    const executor = new OpenCodeGoExecutor();
    executor.config = { ...executor.config, retry: { 502: { attempts: 1, delayMs: 0 } } };

    await executor.execute({ model: "glm-5.3-flash", body: { messages: [{ role: "user", content: "retry" }] }, stream: false, credentials: credentials(CONVERSATION_A) });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sentSession(1)).toBe(sentSession(0));
  });

  it("assigns different values to different conversations", async () => {
    fetchMock.mockResolvedValue(response());
    const executor = new OpenCodeGoExecutor();

    await executor.execute({ model: "glm-5.3-flash", body: {}, stream: false, credentials: credentials(CONVERSATION_A) });
    await executor.execute({ model: "glm-5.3-flash", body: {}, stream: false, credentials: credentials(CONVERSATION_B) });

    expect(sentSession(0)).toBe(CONVERSATION_A);
    expect(sentSession(1)).toBe(CONVERSATION_B);
    expect(sentSession(1)).not.toBe(sentSession(0));
  });

  it("does not inject the header into unrelated providers", async () => {
    fetchMock.mockResolvedValue(response());
    const executor = new DefaultExecutor("openai");

    await executor.execute({ model: "gpt-4.1", body: {}, stream: false, credentials: credentials(CONVERSATION_A) });

    expect(fetchMock.mock.calls[0][1].headers).not.toHaveProperty(SESSION_HEADER);
  });

  it("retains the value for streaming tool follow-up traffic", async () => {
    fetchMock.mockResolvedValue(response());
    const executor = new OpenCodeGoExecutor();

    await executor.execute({ model: "glm-5.3-flash", body: { messages: [{ role: "user", content: "use a tool" }] }, stream: true, credentials: credentials(CONVERSATION_A) });
    await executor.execute({ model: "glm-5.3-flash", body: { messages: [{ role: "assistant", tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }] }, { role: "tool", tool_call_id: "call_1", content: "done" }] }, stream: true, credentials: credentials(CONVERSATION_A) });

    expect(sentSession(1)).toBe(sentSession(0));
    expect(fetchMock.mock.calls[0][1].headers.Accept).toBe("text/event-stream");
  });

  it("preserves a conversation through dashboard reload and assigns New Chat a different identity", async () => {
    fetchMock.mockResolvedValue(response());
    const executor = new OpenCodeGoExecutor();
    const model = { providerId: "opencode-go", providerName: "OpenCode Go", id: "glm-5.3-flash", name: "GLM" };
    const storageData = new Map();
    const storage = {
      getItem: (key) => storageData.get(key) ?? null,
      setItem: (key, value) => storageData.set(key, value),
    };

    const conversationA = createBasicChatSession(model, { id: CONVERSATION_A, now: "2026-09-06T00:00:00.000Z" });
    storage.setItem(BASIC_CHAT_STORAGE_KEYS.sessions, JSON.stringify([conversationA]));
    storage.setItem(BASIC_CHAT_STORAGE_KEYS.activeSessionId, conversationA.id);

    await executor.execute({ model: model.id, body: { messages: [{ role: "user", content: "A1" }] }, stream: false, credentials: credentials(conversationA.id) });
    await executor.execute({ model: model.id, body: { messages: [{ role: "user", content: "A2" }] }, stream: false, credentials: credentials(conversationA.id) });

    clearOpenCodeGoSessionStore();
    const restoredA = loadBasicChatSessions(storage)[0];
    await executor.execute({ model: model.id, body: { messages: [{ role: "user", content: "A after reload" }] }, stream: false, credentials: credentials(restoredA.id) });

    const conversationB = createBasicChatSession(model, { id: CONVERSATION_B, now: "2026-09-06T00:01:00.000Z" });
    await executor.execute({ model: model.id, body: { messages: [{ role: "user", content: "B1" }] }, stream: false, credentials: credentials(conversationB.id) });
    await executor.execute({ model: model.id, body: { messages: [{ role: "user", content: "B2" }] }, stream: false, credentials: credentials(conversationB.id) });

    expect([sentSession(0), sentSession(1), sentSession(2)]).toEqual([CONVERSATION_A, CONVERSATION_A, CONVERSATION_A]);
    expect([sentSession(3), sentSession(4)]).toEqual([CONVERSATION_B, CONVERSATION_B]);
    expect(sentSession(0)).not.toBe(sentSession(3));
  });

  it("maps non-opaque client identity to a random UUID without leaking sensitive inputs", async () => {
    fetchMock.mockResolvedValue(response());
    const prompt = "private prompt text";
    const executor = new OpenCodeGoExecutor();

    await executor.execute({
      model: "glm-5.3-flash",
      body: { messages: [{ role: "user", content: prompt }], metadata: { user_id: "user@example.test" } },
      stream: false,
      credentials: {
        apiKey: "secret-api-key",
        connectionId: "C:/private/project/path",
        rawHeaders: { "x-session-id": "user@example.test" },
      },
    });

    const sessionId = sentSession(0);
    // 0.5.91's executor sends a hashed ses_<32 hex> id (the 0.5.65-extra one a random UUID);
    // either way the id is opaque and must carry none of the inputs below.
    expect(sessionId).toMatch(/^(ses_[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i);
    for (const sensitive of ["secret-api-key", "user@example.test", "C:/private/project/path", prompt]) {
      expect(sessionId).not.toContain(sensitive);
    }
  });

  it("bounds opaque client mappings and evicts the least-recently-used conversation", () => {
    const first = resolveOpenCodeGoSessionId({
      headers: { "x-session-id": "client-session-0" },
      connectionId: "provider-connection",
    });

    for (let index = 1; index <= 5000; index += 1) {
      resolveOpenCodeGoSessionId({
        headers: { "x-session-id": `client-session-${index}` },
        connectionId: "provider-connection",
      });
    }

    const afterEviction = resolveOpenCodeGoSessionId({
      headers: { "x-session-id": "client-session-0" },
      connectionId: "provider-connection",
    });
    expect(afterEviction).not.toBe(first);
  });
});
