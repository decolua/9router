export const BASIC_CHAT_STORAGE_KEYS = {
  sessions: "basic-chat.sessions",
  activeSessionId: "basic-chat.activeSessionId",
  activeProviderId: "basic-chat.activeProviderId",
  draft: "basic-chat.draft",
};

export function createBasicChatId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `chat_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

export function loadBasicChatSessions(storage) {
  if (!storage) return [];
  try {
    const saved = JSON.parse(storage.getItem(BASIC_CHAT_STORAGE_KEYS.sessions) || "[]");
    return Array.isArray(saved)
      ? saved.map((session) => ({
          ...session,
          messages: Array.isArray(session.messages) ? session.messages : [],
        }))
      : [];
  } catch {
    return [];
  }
}

export function createBasicChatSession(model, { id = createBasicChatId(), now = new Date().toISOString() } = {}) {
  if (!model) return null;
  return {
    id,
    title: "New chat",
    providerId: model.providerId,
    providerName: model.providerName,
    modelId: model.id,
    modelName: model.name,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
}
