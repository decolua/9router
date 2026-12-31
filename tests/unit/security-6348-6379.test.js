import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { createRequire } from "node:module";
import http from "node:http";
import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);

const TEST_CLI_TOKEN = "real-cli-token-fixture-0123456789abcdef";
const TEST_PEER_TOKEN = "peer-token-fixture-6348-6379";

const mocks = vi.hoisted(() => {
  process.env.JWT_SECRET = "test-jwt-secret-for-6348-6379-only";
  return {
    getSettings: vi.fn(),
    updateSettings: vi.fn(),
    exportDb: vi.fn(),
    importDb: vi.fn(),
    getApiKeys: vi.fn(),
    createApiKey: vi.fn(),
    getApiKeyPeriodUsage: vi.fn(),
    getConsistentMachineId: vi.fn(),
    applyOutboundProxyEnv: vi.fn(),
    resetComboRotation: vi.fn(),
    validateApiKey: vi.fn(),
  };
});

vi.mock("next/server", () => ({
  NextResponse: {
    next: vi.fn(() => ({ ok: true })),
    json: vi.fn((body, init = {}) => ({
      status: init.status ?? 200,
      headers: init.headers ?? {},
      body,
    })),
    redirect: vi.fn((url) => ({ status: 307, url })),
  },
}));

const sessionDir = mkdtempSync(join(tmpdir(), "9router-auth-"));
vi.mock("@/lib/dataDir", () => ({ DATA_DIR: sessionDir }));

afterAll(() => {
  globalThis._dbAdapter?.instance?.close();
  rmSync(sessionDir, { recursive: true, force: true });
});

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
  updateSettings: mocks.updateSettings,
  exportDb: mocks.exportDb,
  importDb: mocks.importDb,
  getApiKeys: mocks.getApiKeys,
  createApiKey: mocks.createApiKey,
  validateApiKey: mocks.validateApiKey,
}));

vi.mock("@/lib/db/index.js", () => ({
  getApiKeyPeriodUsage: mocks.getApiKeyPeriodUsage,
}));

vi.mock("@/shared/utils/machineId", () => ({
  getConsistentMachineId: mocks.getConsistentMachineId,
}));

vi.mock("@/lib/network/outboundProxy", () => ({
  applyOutboundProxyEnv: mocks.applyOutboundProxyEnv,
}));

vi.mock("open-sse/services/combo.js", () => ({
  resetComboRotation: mocks.resetComboRotation,
}));

const { NextRequest } = await vi.importActual("next/server");
const { createDashboardAuthToken } = await import("@/lib/auth/dashboardSession");
const { hasValidCliToken } = await import("@/dashboardGuard");
const databaseRoute = await import("@/app/api/settings/database/route.js");
const settingsRoute = await import("@/app/api/settings/route.js");
const keysRoute = await import("@/app/api/keys/route.js");
const resetPasswordRoute = await import("@/app/api/auth/reset-password/route.js");

function makeRequest(headers = {}, body = undefined, cookieValue = undefined) {
  const h = new Headers(headers);
  const jsonSpy = vi.fn(async () => body);
  return {
    headers: h,
    cookies: {
      get: vi.fn((name) => (name === "auth_token" && cookieValue ? { value: cookieValue } : undefined)),
    },
    json: jsonSpy,
  };
}

describe("custom-server header stripping (#6348 / #6379)", () => {
  const originalCreateServer = http.createServer;
  let server;
  let port;
  let baseUrl;
  let seenHeaders;

  beforeAll(async () => {
    delete require.cache[require.resolve("../../custom-server.js")];
    require("../../custom-server.js");
    server = http.createServer((req, res) => {
      seenHeaders = req.headers;
      res.setHeader("Content-Type", "text/plain");
      res.end("ok");
    });
    server.on("upgrade", (_req, socket) => socket.destroy());
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    http.createServer = originalCreateServer;
  });

  it("strips Next.js preview/middleware bypass headers on HTTP requests", async () => {
    await fetch(baseUrl, {
      headers: {
        "X-Prerender-Revalidate": "forged-value",
        "X-Prerender-Revalidate-If-Generated": "1",
        "X-Middleware-Subrequest": "middleware:middleware:middleware",
      },
    });

    expect(seenHeaders["x-prerender-revalidate"]).toBeUndefined();
    expect(seenHeaders["x-prerender-revalidate-if-generated"]).toBeUndefined();
    expect(seenHeaders["x-middleware-subrequest"]).toBeUndefined();
  });

  it("keeps x-9r-cli-token on direct loopback requests without proxy headers", async () => {
    await fetch(baseUrl, {
      headers: { "x-9r-cli-token": TEST_CLI_TOKEN },
    });

    expect(seenHeaders["x-9r-cli-token"]).toBe(TEST_CLI_TOKEN);
  });

  it("strips x-9r-cli-token when forwarding headers indicate a proxied caller", async () => {
    await fetch(baseUrl, {
      headers: {
        "x-9r-cli-token": TEST_CLI_TOKEN,
        "x-forwarded-for": "203.0.113.42",
      },
    });

    expect(seenHeaders["x-9r-cli-token"]).toBeUndefined();
    expect(seenHeaders["x-9r-via-proxy"]).toBe("1");
  });

  it("strips x-9r-cli-token and bypass headers when TCP socket peer is non-loopback", () => {
    let innerHeaders;
    const fakeReq = {
      socket: { remoteAddress: "203.0.113.99" },
      headers: {
        "x-9r-cli-token": TEST_CLI_TOKEN,
        "x-prerender-revalidate": "forged",
        "x-prerender-revalidate-if-generated": "1",
        "x-middleware-subrequest": "sub",
      },
    };
    // Invoke custom-server's wrapped handler directly against a non-loopback socket.
    const spyServer = http.createServer((req) => {
      innerHeaders = req.headers;
    });
    spyServer.emit("request", fakeReq, {});

    expect(innerHeaders["x-9r-cli-token"]).toBeUndefined();
    expect(innerHeaders["x-prerender-revalidate"]).toBeUndefined();
    expect(innerHeaders["x-prerender-revalidate-if-generated"]).toBeUndefined();
    expect(innerHeaders["x-middleware-subrequest"]).toBeUndefined();
    expect(innerHeaders["x-9r-real-ip"]).toBe("203.0.113.99");
  });

  it("strips bypass headers and proxied x-9r-cli-token on h2c upgrade replay", async () => {
    const response = await new Promise((resolve, reject) => {
      const chunks = [];
      const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
        socket.write([
          "GET /api/settings HTTP/1.1",
          `Host: 127.0.0.1:${port}`,
          "Connection: Upgrade, HTTP2-Settings",
          "Upgrade: h2c",
          "HTTP2-Settings: AAEAAEAAAAIAAAAAAAMAAAAAAAQBAAAAAAUAAEAAAAYABgAA",
          "X-Prerender-Revalidate: forged-h2c",
          "X-Prerender-Revalidate-If-Generated: 1",
          "X-Middleware-Subrequest: middleware:h2c",
          "X-Forwarded-For: 203.0.113.77",
          `X-9r-Cli-Token: ${TEST_CLI_TOKEN}`,
          "",
          "",
        ].join("\r\n"));
      });
      socket.setTimeout(2_000, () => {
        socket.destroy();
        reject(new Error("h2c replay timed out"));
      });
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      socket.on("error", reject);
    });

    expect(response).toMatch(/^HTTP\/1\.1 200 OK\r\n/);
    expect(seenHeaders["x-prerender-revalidate"]).toBeUndefined();
    expect(seenHeaders["x-prerender-revalidate-if-generated"]).toBeUndefined();
    expect(seenHeaders["x-middleware-subrequest"]).toBeUndefined();
    expect(seenHeaders["x-9r-cli-token"]).toBeUndefined();
    expect(seenHeaders["x-9r-via-proxy"]).toBe("1");
  });
});

describe("API route auth defense-in-depth (#6348 / #6379)", () => {
  let validSessionToken;

  beforeAll(async () => {
    validSessionToken = await createDashboardAuthToken({ role: "admin" });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NINEROUTER_PEER_TOKEN = TEST_PEER_TOKEN;
    process.env.INITIAL_PASSWORD = "correct-password";
    mocks.getSettings.mockResolvedValue({ requireLogin: true, password: null });
    mocks.updateSettings.mockResolvedValue({ requireLogin: true, password: null });
    mocks.exportDb.mockResolvedValue({ version: 1, settings: {} });
    mocks.importDb.mockResolvedValue(undefined);
    mocks.getApiKeys.mockResolvedValue([{ id: "k1", key: "sk-test", name: "default" }]);
    mocks.createApiKey.mockResolvedValue({
      id: "k2",
      key: "sk-new",
      name: "created",
      machineId: "machine-1",
    });
    mocks.getApiKeyPeriodUsage.mockResolvedValue(null);
    mocks.getConsistentMachineId.mockResolvedValue(TEST_CLI_TOKEN);
  });

  describe("hasValidCliToken constant-time validation", () => {
    it("accepts only the exact CLI token and rejects mismatches without throwing", async () => {
      expect(await hasValidCliToken(makeRequest({ "x-9r-cli-token": TEST_CLI_TOKEN }))).toBe(true);
      expect(await hasValidCliToken(makeRequest({ "x-9r-cli-token": "1" }))).toBe(false);
      expect(await hasValidCliToken(makeRequest({ "x-9r-cli-token": `${TEST_CLI_TOKEN}-extra` }))).toBe(false);
      // Same JS string length as TEST_CLI_TOKEN but different UTF-8 byte length.
      const multiByte = "é".repeat(TEST_CLI_TOKEN.length);
      expect(await hasValidCliToken(makeRequest({ "x-9r-cli-token": multiByte }))).toBe(false);
      expect(await hasValidCliToken(makeRequest({}))).toBe(false);
    });
  });

  describe("/api/settings/database GET & POST (#6379)", () => {
    it("rejects GET with fake/arbitrary x-9r-cli-token", async () => {
      const res = await databaseRoute.GET(
        makeRequest({ "x-9r-cli-token": "1", "x-9r-password": "correct-password" })
      );
      expect(res.status).toBe(401);
      expect(mocks.exportDb).not.toHaveBeenCalled();
    });

    it("rejects GET with no auth even when requireLogin is false", async () => {
      mocks.getSettings.mockResolvedValue({ requireLogin: false, password: null });
      const res = await databaseRoute.GET(
        makeRequest({ "x-9r-password": "correct-password" })
      );
      expect(res.status).toBe(401);
      expect(mocks.exportDb).not.toHaveBeenCalled();
    });

    it("accepts GET with valid x-9r-cli-token", async () => {
      const res = await databaseRoute.GET(
        makeRequest({ "x-9r-cli-token": TEST_CLI_TOKEN })
      );
      expect(res.status).toBe(200);
      expect(mocks.exportDb).toHaveBeenCalledTimes(1);
    });

    it("accepts GET with valid session cookie + password and rejects missing password", async () => {
      const noPw = await databaseRoute.GET(makeRequest({}, undefined, validSessionToken));
      expect(noPw.status).toBe(401);
      expect(mocks.exportDb).not.toHaveBeenCalled();

      const ok = await databaseRoute.GET(
        makeRequest({ "x-9r-password": "correct-password" }, undefined, validSessionToken)
      );
      expect(ok.status).toBe(200);
      expect(mocks.exportDb).toHaveBeenCalledTimes(1);
    });

    it("rejects POST with fake/arbitrary x-9r-cli-token before parsing body", async () => {
      const req = makeRequest({ "x-9r-cli-token": "anything" }, { password: "correct-password" });
      const res = await databaseRoute.POST(req);
      expect(res.status).toBe(401);
      expect(req.json).not.toHaveBeenCalled();
      expect(mocks.importDb).not.toHaveBeenCalled();
    });

    it("rejects POST without session cookie even if password is valid", async () => {
      const req = makeRequest({}, { password: "correct-password" });
      const res = await databaseRoute.POST(req);
      expect(res.status).toBe(401);
      expect(req.json).not.toHaveBeenCalled();
      expect(mocks.importDb).not.toHaveBeenCalled();
    });

    it("accepts POST with valid x-9r-cli-token", async () => {
      const res = await databaseRoute.POST(
        makeRequest({ "x-9r-cli-token": TEST_CLI_TOKEN }, { settings: {} })
      );
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true });
      expect(mocks.importDb).toHaveBeenCalledTimes(1);
    });

    it("accepts POST with valid session cookie + password and rejects wrong password", async () => {
      const bad = await databaseRoute.POST(
        makeRequest({}, { password: "wrong" }, validSessionToken)
      );
      expect(bad.status).toBe(401);
      expect(mocks.importDb).not.toHaveBeenCalled();

      const ok = await databaseRoute.POST(
        makeRequest({}, { password: "correct-password", settings: {} }, validSessionToken)
      );
      expect(ok.status).toBe(200);
      expect(mocks.importDb).toHaveBeenCalledTimes(1);
    });
  });

  describe("/api/keys GET & POST (#6348)", () => {
    it("returns 401 when requireLogin=true and no valid session or CLI token", async () => {
      const getRes = await keysRoute.GET(makeRequest());
      expect(getRes.status).toBe(401);
      expect(mocks.getApiKeys).not.toHaveBeenCalled();

      const fakeCliGet = await keysRoute.GET(makeRequest({ "x-9r-cli-token": "fake" }));
      expect(fakeCliGet.status).toBe(401);

      const postRes = await keysRoute.POST(makeRequest({}, { name: "oops" }));
      expect(postRes.status).toBe(401);
      expect(mocks.createApiKey).not.toHaveBeenCalled();
    });

    it("allows valid session cookie, valid CLI token, and requireLogin=false", async () => {
      const cookieGet = await keysRoute.GET(makeRequest({}, undefined, validSessionToken));
      expect(cookieGet.status).toBe(200);

      const cookiePost = await keysRoute.POST(makeRequest({}, { name: "k" }, validSessionToken));
      expect(cookiePost.status).toBe(201);

      const cliGet = await keysRoute.GET(makeRequest({ "x-9r-cli-token": TEST_CLI_TOKEN }));
      expect(cliGet.status).toBe(200);

      mocks.getSettings.mockResolvedValue({ requireLogin: false, password: null });
      const openGet = await keysRoute.GET(makeRequest());
      expect(openGet.status).toBe(200);
    });
  });

  describe("/api/settings GET & PATCH (#6348)", () => {
    it("returns 401 with no-store when requireLogin=true and unauthenticated", async () => {
      const getRes = await settingsRoute.GET(makeRequest());
      expect(getRes.status).toBe(401);
      expect(getRes.headers["Cache-Control"]).toBe("no-store");
      expect(mocks.getSettings).toHaveBeenCalledTimes(1); // checked requireLogin only

      const patchRes = await settingsRoute.PATCH(makeRequest({}, { theme: "dark" }));
      expect(patchRes.status).toBe(401);
      expect(patchRes.headers["Cache-Control"]).toBe("no-store");
      expect(mocks.updateSettings).not.toHaveBeenCalled();
    });

    it("allows valid session cookie, valid CLI token, and requireLogin=false", async () => {
      const cookieGet = await settingsRoute.GET(
        new NextRequest("http://localhost/api/settings", {
          headers: { cookie: `auth_token=${encodeURIComponent(validSessionToken)}` },
        })
      );
      expect(cookieGet.status).toBe(200);

      const cookiePatch = await settingsRoute.PATCH(
        makeRequest({}, { theme: "dark" }, validSessionToken)
      );
      expect(cookiePatch.status).toBe(200);

      const cliGet = await settingsRoute.GET(makeRequest({ "x-9r-cli-token": TEST_CLI_TOKEN }));
      expect(cliGet.status).toBe(200);

      mocks.getSettings.mockResolvedValue({ requireLogin: false, password: null });
      const openGet = await settingsRoute.GET(makeRequest());
      expect(openGet.status).toBe(200);
    });
  });

  describe("/api/auth/reset-password POST (#6348)", () => {
    it("rejects remote or untrusted-peer callers without valid CLI token", async () => {
      const remote = await resetPasswordRoute.POST(
        makeRequest({
          "x-9r-peer-token": TEST_PEER_TOKEN,
          "x-9r-real-ip": "203.0.113.5",
        }, {}, validSessionToken)
      );
      expect(remote.status).toBe(403);
      expect(mocks.updateSettings).not.toHaveBeenCalled();
    });

    it("allows valid CLI token or authorized direct loopback request", async () => {
      const cli = await resetPasswordRoute.POST(
        makeRequest({ "x-9r-cli-token": TEST_CLI_TOKEN })
      );
      expect(cli.status).toBe(200);
      expect(mocks.updateSettings).toHaveBeenCalledWith({ password: null });

      const local = await resetPasswordRoute.POST(
        makeRequest({
          "x-9r-peer-token": TEST_PEER_TOKEN,
          "x-9r-real-ip": "127.0.0.1",
        }, {}, validSessionToken)
      );
      expect(local.status).toBe(200);
    });
  });
});
