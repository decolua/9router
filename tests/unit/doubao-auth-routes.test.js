import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  json: vi.fn((body, init) => ({
    status: init?.status || 200,
    body,
    json: async () => body,
  })),
  createProviderConnection: vi.fn(),
  create: vi.fn(),
  poll: vi.fn(),
  complete: vi.fn(),
  cancel: vi.fn(),
  validateDoubaoCookie: vi.fn(),
  createDoubaoDeviceParams: vi.fn(),
}));

vi.mock("next/server", () => ({ NextResponse: { json: mocks.json } }));

vi.mock("@/models", () => ({
  createProviderConnection: mocks.createProviderConnection,
}));

vi.mock("@/lib/doubao/qrLogin", () => ({
  getQrLoginStore: () => ({
    create: mocks.create,
    poll: mocks.poll,
    complete: mocks.complete,
    cancel: mocks.cancel,
  }),
  validateDoubaoCookie: mocks.validateDoubaoCookie,
  createDoubaoDeviceParams: mocks.createDoubaoDeviceParams,
}));

const { POST: start } = await import("../../src/app/api/oauth/doubao/start/route.js");
const { GET: poll } = await import("../../src/app/api/oauth/doubao/poll/route.js");
const { POST: cookie } = await import("../../src/app/api/oauth/doubao/cookie/route.js");
const { DELETE: cancel } = await import("../../src/app/api/oauth/doubao/session/route.js");

const DEVICE = { fp: "verify_a_b_c_d_e", deviceId: "7123456789012345", webId: "7612345678901234567" };
const RAW_CONNECTION = {
  id: "conn-1",
  provider: "doubao-work",
  authType: "oauth",
  name: "Account 1",
  accessToken: "secret-cookie",
  providerSpecificData: { ...DEVICE },
};

function jsonRequest(body) {
  return { json: async () => body };
}

function pollRequest(sessionId) {
  return { url: `http://localhost/api/oauth/doubao/poll?sessionId=${encodeURIComponent(sessionId)}` };
}

describe("Doubao auth routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("no upstream chat calls in auth routes"); }));
    mocks.create.mockResolvedValue({ sessionId: "s0", status: "waiting_scan", message: "", expiresAt: 1000 });
    mocks.poll.mockResolvedValue({ sessionId: "s0", status: "waiting_scan", message: "", expiresAt: 1000 });
    mocks.complete.mockImplementation(async (sessionId, connection) => ({
      sessionId,
      status: "completed",
      message: "登录成功",
      expiresAt: 1000,
      connection,
    }));
    mocks.cancel.mockReturnValue(true);
    mocks.createProviderConnection.mockResolvedValue(RAW_CONNECTION);
    mocks.validateDoubaoCookie.mockImplementation((value) => String(value).trim());
    mocks.createDoubaoDeviceParams.mockReturnValue(DEVICE);
  });

  it("starts a QR session without exposing credentials", async () => {
    mocks.create.mockResolvedValue({
      sessionId: "s1",
      status: "waiting_scan",
      message: "",
      expiresAt: 1000,
      image: "data:image/png;base64,AAAA",
    });

    const result = await start();

    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      success: true,
      sessionId: "s1",
      status: "waiting_scan",
      message: "",
      expiresAt: 1000,
      image: "data:image/png;base64,AAAA",
    });
    expect(JSON.stringify(result.body)).not.toContain("secret-cookie");
  });

  it("does not create a connection while the QR is still waiting", async () => {
    mocks.poll.mockResolvedValue({ sessionId: "s1", status: "scanned", message: "已扫码", expiresAt: 1000 });

    const result = await poll(pollRequest("s1"));

    expect(result.body.status).toBe("scanned");
    expect(mocks.createProviderConnection).not.toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it("stores confirmed QR credentials and returns a sanitized connection", async () => {
    mocks.poll.mockResolvedValue({
      sessionId: "s1",
      status: "confirmed",
      message: "登录成功",
      expiresAt: 1000,
      credentials: { cookie: "secret-cookie", device: DEVICE },
    });
    mocks.complete.mockImplementation(async (sessionId, connection) => ({
      sessionId,
      status: "completed",
      message: "登录成功",
      expiresAt: 1000,
      connection,
    }));

    const result = await poll(pollRequest("s1"));

    expect(mocks.createProviderConnection).toHaveBeenCalledWith({
      provider: "doubao-work",
      authType: "oauth",
      name: undefined,
      accessToken: "secret-cookie",
      providerSpecificData: DEVICE,
      testStatus: "active",
      isActive: true,
    });
    expect(result.body.status).toBe("completed");
    expect(result.body.connection).toEqual({ id: "conn-1", provider: "doubao-work", authType: "oauth", name: "Account 1" });
    expect(JSON.stringify(result.body)).not.toContain("secret-cookie");
    expect(JSON.stringify(result.body)).not.toContain("verify_a_b_c_d_e");
    expect(mocks.complete).toHaveBeenCalledWith("s1", result.body.connection);
  });

  it("maps missing QR sessions to 404 and validation errors to 400", async () => {
    mocks.poll.mockRejectedValue(Object.assign(new Error("扫码会话不存在"), { statusCode: 404 }));
    const missing = await poll(pollRequest("gone"));
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: "扫码会话不存在" });

    const noId = await poll(pollRequest(""));
    expect(noId.status).toBe(400);

    mocks.validateDoubaoCookie.mockImplementation(() => {
      throw Object.assign(new Error("Cookie 缺少非空 sessionid"), { statusCode: 400 });
    });
    const badCookie = await cookie(jsonRequest({ cookie: "ttwid=x" }));
    expect(badCookie.status).toBe(400);
    expect(badCookie.body).toEqual({ error: "Cookie 缺少非空 sessionid" });
    expect(mocks.createProviderConnection).not.toHaveBeenCalled();
  });

  it("imports a manual Cookie with fresh device parameters", async () => {
    const result = await cookie(jsonRequest({ cookie: " sessionid=abc; ttwid=def ", name: "豆包主号" }));

    expect(mocks.validateDoubaoCookie).toHaveBeenCalledWith(" sessionid=abc; ttwid=def ");
    expect(mocks.createDoubaoDeviceParams).toHaveBeenCalledTimes(1);
    expect(mocks.createProviderConnection).toHaveBeenCalledWith({
      provider: "doubao-work",
      authType: "oauth",
      name: "豆包主号",
      accessToken: "sessionid=abc; ttwid=def",
      providerSpecificData: DEVICE,
      testStatus: "active",
      isActive: true,
    });
    expect(result.body.connection.accessToken).toBeUndefined();
    expect(result.body.connection.providerSpecificData).toBeUndefined();
  });

  it("dedupes overlapping QR poll requests into a single connection", async () => {
    mocks.poll.mockResolvedValue({
      sessionId: "s1",
      status: "confirmed",
      message: "登录成功",
      expiresAt: 1000,
      credentials: { cookie: "cookie-dup", device: DEVICE },
    });
    mocks.complete.mockResolvedValue({ sessionId: "s1", status: "completed", message: "登录成功", expiresAt: 1000, connection: { id: "conn-1", provider: "doubao-work" } });

    const [first, second] = await Promise.all([poll(pollRequest("s1")), poll(pollRequest("s1"))]);

    expect(first.body.connection.id).toBe("conn-1");
    expect(second.body.connection.id).toBe("conn-1");
    expect(mocks.createProviderConnection).toHaveBeenCalledTimes(1);
  });

  it("cancels a QR session and rejects a missing sessionId", async () => {
    const ok = await cancel(pollRequest("s1"));
    expect(ok.body).toEqual({ success: true });
    expect(mocks.cancel).toHaveBeenCalledWith("s1");

    const bad = await cancel(pollRequest(""));
    expect(bad.status).toBe(400);
  });

  it("replays completed sessions with sanitized stored connections only", async () => {
    mocks.poll.mockResolvedValue({
      sessionId: "s1",
      status: "completed",
      message: "登录成功",
      expiresAt: 1000,
      connection: RAW_CONNECTION,
    });

    const result = await poll(pollRequest("s1"));

    expect(result.body.status).toBe("completed");
    expect(result.body.connection).toEqual({ id: "conn-1", provider: "doubao-work", authType: "oauth", name: "Account 1" });
    expect(mocks.createProviderConnection).not.toHaveBeenCalled();
  });

  it("whitelists session fields instead of forwarding upstream secrets", async () => {
    mocks.poll.mockResolvedValue({
      sessionId: "s1",
      status: "waiting_scan",
      message: "",
      expiresAt: 1000,
      credentials: { cookie: "secret-cookie" },
      cookies: { sessionid: "secret-cookie" },
      csrfToken: "secret-csrf",
      qrToken: "secret-qr-token",
    });

    const result = await poll(pollRequest("s1"));

    expect(result.body).toEqual({ success: true, sessionId: "s1", status: "waiting_scan", message: "", expiresAt: 1000 });
    expect(JSON.stringify(result.body)).not.toContain("secret-cookie");
    expect(JSON.stringify(result.body)).not.toContain("secret-csrf");
    expect(JSON.stringify(result.body)).not.toContain("secret-qr-token");
  });

  it("never issues an upstream chat request from any auth route", async () => {
    mocks.create.mockResolvedValue({ sessionId: "s2", status: "waiting_scan", message: "", expiresAt: 1000 });
    mocks.poll.mockResolvedValue({ sessionId: "s2", status: "waiting_scan", message: "", expiresAt: 1000 });

    await start();
    await poll(pollRequest("s2"));
    await cookie(jsonRequest({ cookie: "sessionid=abc" }));
    await cancel(pollRequest("s2"));

    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
