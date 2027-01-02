import { afterAll, beforeAll, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

vi.mock("next/server", () => ({
  NextResponse: { json: (body, init) => Response.json(body, init) },
}));
vi.mock("@/lib/oauth/providers", async importOriginal => ({
  ...await importOriginal(),
  exchangeTokens: vi.fn(),
}));

const originalDir = process.env.DATA_DIR;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-siwc-"));
const redirectUri = "http://127.0.0.1:1456/auth/callback";
let db, GET, POST, exchangeTokens, first;
const details = (clientId, subject) => ({
  provider: "chatgpt", authType: "oauth", email: "shared@example.test",
  accessToken: "original", providerSpecificData: { clientId, subject },
});

beforeAll(async () => {
  process.env.DATA_DIR = dir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  ({ GET, POST } = await import("@/app/api/oauth/[provider]/[action]/route.js"));
  ({ exchangeTokens } = await import("@/lib/oauth/providers"));
  first = await db.createProviderConnection(details("oaiapp_first", "subject-a"));
});
afterAll(async () => {
  if (db) {
    const { getAdapter } = await import("@/lib/db/driver.js");
    (await getAdapter()).close();
  }
  fs.rmSync(dir, { recursive: true, force: true });
  if (originalDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDir;
});

function authorize(id) {
  const params = new URLSearchParams({ redirect_uri: redirectUri });
  if (id) params.set("reconnect_connection_id", id);
  return GET(new Request("http://localhost/api/oauth/chatgpt/authorize?" + params),
    { params: Promise.resolve({ provider: "chatgpt", action: "authorize" }) });
}
function paste(state, clientId, reconnectConnectionId) {
  return POST(new Request("http://localhost/api/oauth/chatgpt/exchange", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ state, code: "fixture-code", meta: { clientId }, reconnectConnectionId }),
  }), { params: Promise.resolve({ provider: "chatgpt", action: "exchange" }) });
}

it("starts a dynamic registration even when an issued id exists", async () => {
  const { authUrl } = await (await authorize()).json();
  const url = new URL(authUrl);
  expect(url.searchParams.get("client_id")).toBe("dynamic_agent_client");
  expect(url.searchParams.has("agent_name_hint")).toBe(true);
});

it("stores independent registrations sharing an email", async () => {
  const other = await db.createProviderConnection(details("oaiapp_second", "subject-b"));
  expect(other.id).not.toBe(first.id);
  const a = await (await authorize(first.id)).json();
  const b = await (await authorize(other.id)).json();
  expect(a.state).not.toBe(b.state);
  expect(a.nonce).not.toBe(b.nonce);
  expect(new URL(b.authUrl).searchParams.get("client_id")).toBe("oaiapp_second");
  expect(new URL(a.authUrl).searchParams.get("client_id")).toBe("oaiapp_first");
  expect(new URL(b.authUrl).searchParams.has("agent_name_hint")).toBe(false);
  exchangeTokens.mockResolvedValueOnce({ ...details("oaiapp_second", "subject-b"), accessToken: "renewed" });
  const result = await paste(b.state, undefined, first.id);
  expect(result.status).toBe(200);
  expect((await result.json()).connection.id).toBe(other.id);
  expect(exchangeTokens).toHaveBeenLastCalledWith("chatgpt", "fixture-code", redirectUri, b.codeVerifier,
    b.state, { clientId: "oaiapp_second", nonce: b.nonce });
  expect((await db.getProviderConnectionById(first.id)).accessToken).toBe("original");
  expect((await db.getProviderConnectionById(other.id)).accessToken).toBe("renewed");
});

it("keeps a fresh callback independent of another pending sign-in and makes replays idempotent", async () => {
  const a = await (await authorize(first.id)).json();
  const b = await (await authorize()).json();
  exchangeTokens.mockResolvedValueOnce(details("oaiapp_new", "new-subject"));
  const before = exchangeTokens.mock.calls.length;
  const added = await (await paste(b.state, "oaiapp_new")).json();
  expect(added.connection.id).not.toBe(first.id);
  expect((await (await paste(b.state, "oaiapp_new")).json()).connection.id).toBe(added.connection.id);
  expect(exchangeTokens.mock.calls).toHaveLength(before + 1);
  expect(exchangeTokens).toHaveBeenLastCalledWith("chatgpt", "fixture-code", redirectUri, b.codeVerifier,
    b.state, { clientId: "oaiapp_new", nonce: b.nonce });
  expect((await paste(a.state, "oaiapp_new")).status).toBe(400);
});

it("expires stale sessions before exchange", async () => {
  const auth = await (await authorize()).json();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 301000);
  try {
    expect((await paste(auth.state, "oaiapp_stale")).status).toBe(400);
  } finally {
    clock.mockRestore();
  }
});

it("keeps the loopback callback alive when a different window closes", async () => {
  const { stopChatGptProxy } = await import("@/lib/oauth/utils/server.js");
  const a = await (await authorize(first.id)).json();
  const b = await (await authorize()).json();
  const listen = http.Server.prototype.listen;
  let server;
  const spy = vi.spyOn(http.Server.prototype, "listen").mockImplementationOnce(function (_port, host, cb) {
    server = this;
    return listen.call(this, 0, host, cb);
  });
  const action = (name, state) => GET(new Request("http://localhost/api/oauth/chatgpt/" + name + "?state=" + state),
    { params: Promise.resolve({ provider: "chatgpt", action: name }) });
  try {
    expect((await (await action("start-proxy", b.state)).json()).serverSide).toBe(true);
    await action("stop-proxy", a.state);
    expect((await paste(a.state, "oaiapp_first")).status).toBe(400);
    const url = "http://127.0.0.1:" + server.address().port + "/auth/callback?state=" + b.state +
      "&code=fixture&client_id=oaiapp_loopback";
    function callback(headers = {}) {
      return new Promise((resolve, reject) => {
        http.get(url, { headers }, res => { res.resume(); resolve(res.statusCode); }).on("error", reject);
      });
    }
    expect(await callback({ Origin: "https://example.test" })).toBe(403);
    exchangeTokens.mockResolvedValueOnce(details("oaiapp_loopback", "loopback"));
    expect(await callback()).toBe(200);
    expect(exchangeTokens).toHaveBeenLastCalledWith("chatgpt", "fixture", redirectUri, b.codeVerifier,
      b.state, { clientId: "oaiapp_loopback", nonce: b.nonce });
  } finally {
    spy.mockRestore();
    stopChatGptProxy();
  }
});

it("rejects a missing or foreign connection", async () => {
  const other = await db.createProviderConnection({ ...details("oaiapp_other", "subject-c"), provider: "github" });
  expect((await authorize("missing")).status).toBe(404);
  expect((await authorize(other.id)).status).toBe(404);
});

it("does not exchange a mismatched client id or a fresh callback without one", async () => {
  const before = exchangeTokens.mock.calls.length;
  const existing = await (await authorize(first.id)).json();
  const fresh = await (await authorize()).json();
  expect((await paste(existing.state, "oaiapp_other")).status).toBe(400);
  expect((await paste(fresh.state)).status).toBe(400);
  expect(exchangeTokens.mock.calls).toHaveLength(before);
});

it("does not replace a connection if the verified subject changed", async () => {
  const existing = await (await authorize(first.id)).json();
  exchangeTokens.mockResolvedValueOnce({ ...details("oaiapp_first", "unrelated"), accessToken: "wrong" });
  expect((await paste(existing.state, "oaiapp_first")).status).toBe(400);
  expect((await db.getProviderConnectionById(first.id)).accessToken).toBe("original");
});
