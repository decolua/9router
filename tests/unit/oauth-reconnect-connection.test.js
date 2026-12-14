/**
 * Reconnect from the Edit Connection modal: a fresh OAuth login posted with
 * reconnectConnectionId must refresh the tokens of THAT connection — same id,
 * name, priority, isActive and settings — instead of adding a new account.
 * Runs the real /exchange and /poll routes against a real SQLite DB; only the
 * upstream token exchange is mocked.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body, init) => ({ status: init?.status || 200, body, json: async () => body }),
  },
}));

vi.mock("@/lib/oauth/providers", () => ({
  getProvider: vi.fn(),
  generateAuthData: vi.fn(),
  exchangeTokens: vi.fn(async () => ({
    accessToken: "new-access",
    refreshToken: "new-refresh",
    expiresIn: 3600,
    scope: "user:inference",
  })),
  requestDeviceCode: vi.fn(),
  pollForToken: vi.fn(async () => ({
    success: true,
    // github mapTokens returns its own name; reconnect must not rename the connection
    tokens: { accessToken: "gh-new-access", refreshToken: "gh-new-refresh", expiresIn: 3600, name: "octocat" },
  })),
}));

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let POST;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-reconnect-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  ({ POST } = await import("../../src/app/api/oauth/[provider]/[action]/route.js"));
});

afterAll(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

const post = (provider, action, body) =>
  POST(
    new Request(`http://localhost/api/oauth/${provider}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ provider, action }) },
  );

const exchangeBody = { code: "c", redirectUri: "http://localhost/callback", codeVerifier: "v", state: "s" };

async function seedExpired(provider, name, priority) {
  const conn = await db.createProviderConnection({
    provider,
    authType: "oauth",
    name,
    priority,
    accessToken: "old-access",
    refreshToken: "old-refresh",
    expiresAt: "2026-11-30T00:00:00.000Z",
    testStatus: "unavailable",
    lastError: "OAuth access token has expired",
    providerSpecificData: { proxyPoolId: "pool-1" },
  });
  await db.updateProviderConnection(conn.id, { isActive: false });
  return conn;
}

describe("OAuth reconnect keeps the existing connection", () => {
  it("/exchange with reconnectConnectionId refreshes tokens in place", async () => {
    const old = await seedExpired("claude", "QUI21 - work", 3);
    const before = (await db.getProviderConnections({ provider: "claude" })).length;

    const res = await post("claude", "exchange", { ...exchangeBody, reconnectConnectionId: old.id });
    expect(res.status).toBe(200);
    expect(res.body.connection.id).toBe(old.id);

    const list = await db.getProviderConnections({ provider: "claude" });
    expect(list).toHaveLength(before);
    const after = await db.getProviderConnectionById(old.id);
    expect(after).toMatchObject({
      name: "QUI21 - work",
      priority: 3,
      isActive: false,
      accessToken: "new-access",
      refreshToken: "new-refresh",
      testStatus: "active",
      lastError: null,
      providerSpecificData: { proxyPoolId: "pool-1" },
    });
    expect(new Date(after.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it("/poll (device code) with reconnectConnectionId refreshes tokens in place", async () => {
    const old = await seedExpired("github", "my-copilot", 2);

    const res = await post("github", "poll", { deviceCode: "d", reconnectConnectionId: old.id });
    expect(res.status).toBe(200);
    expect(res.body.connection.id).toBe(old.id);

    const after = await db.getProviderConnectionById(old.id);
    expect(after).toMatchObject({ name: "my-copilot", priority: 2, accessToken: "gh-new-access" });
    expect(await db.getProviderConnections({ provider: "github" })).toHaveLength(1);
  });

  it("rejects a reconnect id that belongs to another provider", async () => {
    const other = await seedExpired("gemini-cli", "g", 1);
    const res = await post("claude", "exchange", { ...exchangeBody, reconnectConnectionId: other.id });
    expect(res.status).toBe(404);
    expect((await db.getProviderConnectionById(other.id)).accessToken).toBe("old-access");
  });

  it("without reconnectConnectionId still adds a new connection", async () => {
    const before = (await db.getProviderConnections({ provider: "claude" })).length;
    const res = await post("claude", "exchange", exchangeBody);
    expect(res.status).toBe(200);
    expect(await db.getProviderConnections({ provider: "claude" })).toHaveLength(before + 1);
  });
});
