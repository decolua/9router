import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  json: vi.fn((body, init) => ({
    status: init?.status || 200,
    body,
  })),
  cookies: vi.fn(),
  getSettings: vi.fn(),
  getDashboardAuthSession: vi.fn(),
  handleChat: vi.fn(),
  initTranslators: vi.fn(),
}));

vi.mock("next/server", () => ({
  NextResponse: { json: mocks.json },
}));

vi.mock("next/headers", () => ({
  cookies: mocks.cookies,
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
}));

vi.mock("@/lib/auth/dashboardSession", () => ({
  getDashboardAuthSession: mocks.getDashboardAuthSession,
}));

vi.mock("@/sse/handlers/chat.js", () => ({
  handleChat: mocks.handleChat,
}));

vi.mock("open-sse/translator/index.js", () => ({
  initTranslators: mocks.initTranslators,
}));

const { POST } = await import("../../src/app/api/dashboard/chat/completions/route.js");

function chatRequest(body) {
  return new Request("http://localhost:20127/api/dashboard/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "vitest" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/dashboard/chat/completions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSettings.mockResolvedValue({ requireLogin: true, requireApiKey: true });
    mocks.getDashboardAuthSession.mockResolvedValue({ role: "password" });
    mocks.cookies.mockResolvedValue({ get: vi.fn(() => ({ value: "session-token" })) });
    mocks.handleChat.mockResolvedValue({ status: 200, body: "stream" });
  });

  it("refuses callers without a dashboard session", async () => {
    mocks.getDashboardAuthSession.mockResolvedValue(null);

    const response = await POST(chatRequest({ model: "openai/gpt-4o", messages: [] }));

    expect(response.status).toBe(401);
    expect(mocks.handleChat).not.toHaveBeenCalled();
  });

  it("refuses key-signed sessions even when the cookie is valid", async () => {
    mocks.getDashboardAuthSession.mockResolvedValue({ role: "apikey" });

    const response = await POST(chatRequest({ model: "openai/gpt-4o", messages: [] }));

    expect(response.status).toBe(401);
    expect(mocks.handleChat).not.toHaveBeenCalled();
  });

  it("lets the console through when login is switched off", async () => {
    mocks.getDashboardAuthSession.mockResolvedValue(null);
    mocks.getSettings.mockResolvedValue({ requireLogin: false, requireApiKey: true });

    const response = await POST(chatRequest({ model: "openai/gpt-4o", messages: [] }));

    expect(response.status).toBe(200);
    expect(mocks.handleChat).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the settings read throws", async () => {
    mocks.getDashboardAuthSession.mockResolvedValue(null);
    mocks.getSettings.mockRejectedValue(new Error("database unavailable"));

    const response = await POST(chatRequest({ model: "openai/gpt-4o", messages: [] }));

    expect(response.status).toBe(401);
  });

  it("rejects a body without a model before touching the pipeline", async () => {
    const response = await POST(chatRequest({ messages: [] }));

    expect(response.status).toBe(400);
    expect(response.body.error).toBe("model is required");
    expect(mocks.handleChat).not.toHaveBeenCalled();
  });

  it("forwards to the public chat route as a dashboard caller", async () => {
    await POST(chatRequest({ model: "openai/gpt-4o", messages: [{ role: "user", content: "hi" }] }));

    const [forwarded, clientRawRequest, options] = mocks.handleChat.mock.calls[0];
    expect(new URL(forwarded.url).pathname).toBe("/api/v1/chat/completions");
    expect(await forwarded.json()).toEqual({
      model: "openai/gpt-4o",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(clientRawRequest).toBeNull();
    expect(options).toEqual({ dashboardSession: true });
  });
});
