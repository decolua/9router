import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "9router-realtime-http-"));
vi.stubEnv("DATA_DIR", dataDir);
for (const name of ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) vi.stubEnv(name, undefined);
const [db, { getAdapter }, { resolveOpenAIVoiceSession }, live, realtime] = await Promise.all([
  import("@/lib/db/index.js"),
  import("@/lib/db/driver.js"),
  import("@/sse/services/realtimeSessions.js"),
  import("../../src/app/api/v1/live/[...voice]/route.js"),
  import("../../src/app/api/v1/realtime/[...voice]/route.js"),
]);

const upstream = vi.fn();
const webhookSecret = Buffer.from("fixture-webhook-secret-for-voice");
let owner;
let other;
let restricted;
let account;

beforeAll(async () => {
  owner = await db.createApiKey("Owner", "http-test-machine");
  other = await db.createApiKey("Other", "http-test-machine");
  restricted = await db.createApiKey("Restricted", "http-test-machine");
  await db.updateApiKey(restricted.id, { access: { restricted: true, allow: ["openai/gpt-live-1.1", "openai/gpt-realtime-2.1"] } });
  account = await db.createProviderConnection({ provider: "openai", authType: "apikey", name: "Primary", apiKey: "fixture-primary", priority: 1 });
  await db.createProviderConnection({ provider: "openai", authType: "apikey", name: "Secondary", apiKey: "fixture-secondary", priority: 2 });
  vi.stubGlobal("fetch", upstream);
});

beforeEach(() => {
  upstream.mockReset();
  upstream.mockImplementation(() => { throw new Error("Unconfigured upstream"); });
});

test("returns 504 when a provider never sends response headers", async () => {
  const schedule = globalThis.setTimeout;
  const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, ms, ...args) =>
    schedule(callback, ms === 30_000 ? 1 : ms, ...args));
  upstream.mockImplementation((_, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  try {
    const response = await action("realtime", "client_secrets", {
      data: { session: { type: "realtime", model: "gpt-realtime-2.1" } },
    });
    expect(response.status).toBe(504);
    expect(await response.json()).toEqual({ error: { message: "OpenAI voice request timed out" } });
  } finally {
    timer.mockRestore();
  }
});

afterAll(async () => {
  (await getAdapter()).close?.();
  delete globalThis._dbAdapter;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

function request(path, { method = "POST", key = owner?.key, data, headers = {} } = {}) {
  const outgoing = new Headers(headers);
  if (key) outgoing.set("Authorization", `Bearer ${key}`);
  if (data !== undefined && !(data instanceof FormData) && !outgoing.has("Content-Type")) outgoing.set("Content-Type", "application/json");
  return new Request(`http://localhost/v1/${path}`, { method, headers: outgoing, body: data instanceof FormData || typeof data === "string" ? data : JSON.stringify(data) });
}

function action(family, path, options) {
  const req = request(`${family}/${path}`, options);
  const voice = path.split("?", 1)[0].split("/");
  return (family === "live" ? live : realtime)[req.method](req, { params: Promise.resolve({ voice }) });
}

test("authenticates, enforces model policy, and refuses potentially mutable client credentials for restricted keys", async () => {
  const session = { model: "gpt-live-1.1" };
  expect((await action("live", "sessions", { key: "", data: { session, transport: { type: "webrtc" } } })).status).toBe(401);
  expect((await action("realtime", "client_secrets", { key: restricted.key, data: { session: { model: "gpt-realtime-2.1" } } })).status).toBe(403);
  expect((await action("live", "sessions", { key: restricted.key, data: { session, transport: { type: "webrtc" } } })).status).toBe(403);
  expect((await action("live", "sessions", { key: restricted.key, data: { session: { model: "gpt-live-other" }, transport: { type: "sip" } } })).status).toBe(403);
  expect((await action("live", "sessions/../../models")).status).toBe(404);
  expect(upstream).not.toHaveBeenCalled();
});

test("enforces upstream key expiry and usage limits before OpenAI or Gemini token issuance", async () => {
  const { POST: geminiToken } = await import("@/app/api/v1beta/auth_tokens/route.js");
  const tokenRequest = () => geminiToken(request("beta/auth_tokens", { data: {
    bidiGenerateContentSetup: { model: "models/gemini-3.8-live" },
  } }));
  const openaiSecret = () => action("realtime", "client_secrets", { data: { session: { model: "gpt-realtime-2.1" } } });
  const adapter = await getAdapter();
  try {
    await db.updateApiKey(owner.id, { expiresAt: new Date(0).toISOString() });
    for (const response of [await openaiSecret(), await tokenRequest()]) {
      expect(response.status).toBe(401);
      expect(response.headers.get("x-should-retry")).toBe("false");
    }
    await db.updateApiKey(owner.id, { expiresAt: null, limit: { type: "tokens", value: 1, reset: "never" } });
    adapter.run("INSERT INTO usageHistory(timestamp, apiKey, promptTokens, completionTokens) VALUES (?, ?, ?, ?)",
      [new Date().toISOString(), owner.key, 1, 1]);
    for (const response of [await openaiSecret(), await tokenRequest()]) {
      expect(response.status).toBe(429);
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(upstream).not.toHaveBeenCalled();
  } finally {
    await db.updateApiKey(owner.id, { expiresAt: null, limit: null });
    adapter.run("DELETE FROM usageHistory WHERE apiKey = ?", [owner.key]);
  }
});

test("creates multipart Realtime WebRTC and pins later controls to its owning key and account", async () => {
  const form = new FormData();
  form.set("sdp", new Blob(["v=0"], { type: "application/sdp" }));
  form.set("session", new Blob([JSON.stringify({ type: "realtime", model: "gpt-realtime-2.1" })], { type: "application/json" }));
  upstream.mockResolvedValueOnce(new Response("v=0 answer", { status: 201, headers: { Location: "https://api.openai.com/v1/realtime/calls/rtc_fixture", "Content-Type": "application/sdp" } }));
  const created = await action("realtime", "calls?dcid=3&ignored=1", { data: form, headers: { Cookie: "must-not-forward" } });
  expect(created.status).toBe(201);
  expect(created.headers.get("Location")).toBe("/v1/realtime/calls/rtc_fixture");
  expect(await created.text()).toBe("v=0 answer");
  const [url, options] = upstream.mock.calls[0];
  expect(url).toBe("https://api.openai.com/v1/realtime/calls?dcid=3");
  expect(options.headers.get("Authorization")).toBe("Bearer fixture-primary");
  expect(options.headers.get("Cookie")).toBeNull();
  expect(options.redirect).toBe("error");
  expect(options.body.get("sdp")).toBe("v=0");

  expect((await action("realtime", "calls/rtc_fixture/hangup", { key: other.key })).status).toBe(404);
  expect(upstream).toHaveBeenCalledTimes(1);
  await db.updateProviderConnection(account.id, { isActive: false });
  try {
    expect((await action("realtime", "calls/rtc_fixture/hangup")).status).toBe(503);
  } finally {
    await db.updateProviderConnection(account.id, { isActive: true });
  }
  expect(upstream).toHaveBeenCalledTimes(1);
  await db.updateApiKey(owner.id, { access: { restricted: true, allow: [] } });
  try {
    expect((await action("realtime", "calls/rtc_fixture/hangup")).status).toBe(403);
  } finally {
    await db.updateApiKey(owner.id, { access: { restricted: false, allow: [] } });
  }
  upstream.mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect((await action("realtime", "calls/rtc_fixture/hangup")).status).toBe(204);
  expect(upstream.mock.lastCall[1].headers.get("Authorization")).toBe("Bearer fixture-primary");
});

test("preserves GPT-Live transport options, downloads only owned recordings, and registers a fork", async () => {
  const config = { session: { model: "gpt-live-1.1", store: true }, transport: { type: "webrtc", sdp: "v=0", dcid: 5 } };
  upstream.mockResolvedValueOnce(Response.json({ session: { id: "live_source" }, transport: { type: "webrtc", sdp: "v=0 answer" } }, { status: 201 }));
  expect((await action("live", "sessions", { data: config })).status).toBe(201);
  expect(JSON.parse(upstream.mock.lastCall[1].body)).toEqual(config);

  expect((await action("live", "sessions/live_source/content", { method: "GET", key: other.key })).status).toBe(404);
  upstream.mockResolvedValueOnce(new Response(new Uint8Array([0, 255]), { headers: { "Content-Type": "audio/wav" } }));
  const audio = await action("live", "sessions/live_source/content", { method: "GET" });
  expect([...new Uint8Array(await audio.arrayBuffer())]).toEqual([0, 255]);
  expect(audio.headers.get("Content-Type")).toBe("audio/wav");
  expect(audio.headers.get("Cache-Control")).toBe("no-store");

  upstream.mockResolvedValueOnce(Response.json({ session: { id: "live_fork" } }, { status: 201 }));
  expect((await action("live", "sessions/live_source/fork", { data: { transport: config.transport } })).status).toBe(201);
  expect(await resolveOpenAIVoiceSession(request("live"), "live", "live_fork")).toMatchObject({ model: "gpt-live-1.1", connectionId: account.id });
});

test("issues ephemeral secrets without exposing the configured provider key", async () => {
  upstream.mockResolvedValueOnce(Response.json({ value: "ek_fixture", expires_at: 1700000000 }, { headers: { "set-cookie": "must-not-forward" } }));
  const response = await action("realtime", "client_secrets", { data: { session: { type: "transcription", audio: { input: { transcription: { model: "gpt-realtime-whisper" } } } } } });
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Set-Cookie")).toBeNull();
  expect(await response.json()).toMatchObject({ value: "ek_fixture" });

  upstream.mockResolvedValueOnce(Response.json({ value: "ek_browser_translation" }))
    .mockResolvedValueOnce(Response.json({ value: "ek_translation" }))
    .mockResolvedValueOnce(new Response("v=0 answer", { status: 201, headers: { "Content-Type": "application/sdp" } }));
  const session = { model: "gpt-realtime-translate", audio: { output: { language: "fa" } } };
  const translationSecret = await action("realtime", "translations/client_secrets", { data: { session } });
  expect(await translationSecret.json()).toMatchObject({ value: "ek_browser_translation" });
  const translated = await action("realtime", "translations/calls", { data: { sdp: "v=0", session } });
  expect(translated.status).toBe(201);
  expect(await translated.text()).toBe("v=0 answer");
  expect(upstream.mock.calls[2][0]).toBe("https://api.openai.com/v1/realtime/translations/client_secrets");
  expect(JSON.parse(upstream.mock.calls[2][1].body)).toEqual({ session });
  expect(upstream.mock.calls[3][1].headers.get("Authorization")).toBe("Bearer ek_translation");
});

test("sanitizes an upstream rejection without returning a credential-bearing error body", async () => {
  upstream.mockResolvedValueOnce(Response.json({ error: "rejected provider credential: fixture-primary" }, { status: 401 }));
  const response = await action("realtime", "client_secrets", { data: { session: { model: "gpt-realtime-2.1" } } });
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: { message: "OpenAI denied the voice request" } });
});

function signedInvite(event, seconds = Math.floor(Date.now() / 1000)) {
  const data = JSON.stringify(event);
  const id = "wh_fixture";
  const mac = createHmac("sha256", webhookSecret).update(`${id}.${seconds}.${data}`).digest("base64");
  return { data, headers: { "webhook-id": id, "webhook-timestamp": String(seconds), "webhook-signature": `v1,${mac}` } };
}

test.each([
  ["realtime", "calls", "rtc_invite", { type: "realtime.call.incoming", data: { call_id: "rtc_invite" } }, { type: "realtime", model: "gpt-realtime-2.1" }],
  ["live", "sessions", "live_invite", { type: "live.transport.incoming", data: { type: "sip", session_id: "live_invite" } }, { session: { model: "gpt-live-1.1" } }],
])("registers signed %s SIP invitations for the configured owner only", async (family, resource, id, event, config) => {
  vi.stubEnv("OPENAI_VOICE_SIP_WEBHOOK_SECRET", `whsec_${webhookSecret.toString("base64")}`);
  vi.stubEnv("OPENAI_VOICE_SIP_FAMILY", family);
  vi.stubEnv("OPENAI_VOICE_SIP_CONNECTION_ID", account.id);
  vi.stubEnv("OPENAI_VOICE_SIP_ROUTER_KEY_ID", restricted.id);
  const signed = signedInvite(event);
  const accept = `${resource}/${id}/accept`;
  expect((await action(family, accept, { key: restricted.key, data: config })).status).toBe(404);
  expect((await action(family, "sip_webhook", { ...signed, key: other.key })).status).toBe(404);
  expect((await action(family, "sip_webhook", { ...signed, data: "{}", key: restricted.key })).status).toBe(401);
  expect((await action(family, "sip_webhook", { ...signedInvite(event, 1), key: restricted.key })).status).toBe(401);
  expect((await action(family, "sip_webhook", { ...signed, key: restricted.key })).status).toBe(204);
  expect((await action(family, accept, { key: other.key, data: config })).status).toBe(404);
  expect(await resolveOpenAIVoiceSession(request("live", { key: restricted.key }), family, id)).toEqual({ status: 404 });
  expect(upstream).not.toHaveBeenCalled();
  upstream.mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect((await action(family, accept, { key: restricted.key, data: config })).status).toBe(204);
  expect((await action(family, "sip_webhook", { ...signed, key: restricted.key })).status).toBe(204);
  const selected = await resolveOpenAIVoiceSession(request("live", { key: restricted.key }), family, id);
  expect(selected).toMatchObject({ model: config.session?.model ?? config.model, connectionId: account.id, pending: false });

  const refer = `${resource}/${id}/refer`;
  upstream.mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect((await action(family, refer, { key: restricted.key, data: { target_uri: "sip:fixture@example.invalid" } })).status).toBe(204);
  expect(upstream.mock.lastCall[0]).toBe(`https://api.openai.com/v1/${family}/${refer}`);
  expect(JSON.parse(upstream.mock.lastCall[1].body)).toEqual({ target_uri: "sip:fixture@example.invalid" });

  upstream.mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect((await action(family, `${resource}/${id}/hangup`, { key: restricted.key })).status).toBe(204);
  const declinedId = `${id}_declined`;
  const decline = signedInvite({ ...event, data: { ...event.data, [family === "live" ? "session_id" : "call_id"]: declinedId } });
  expect((await action(family, "sip_webhook", { ...decline, key: restricted.key })).status).toBe(204);
  upstream.mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect((await action(family, `${resource}/${declinedId}/reject`, { key: restricted.key, data: { status_code: 486 } })).status).toBe(204);
  expect((await action(family, "sip_webhook", { ...decline, key: restricted.key })).status).toBe(204);
  expect((await action(family, `${resource}/${declinedId}/accept`, { key: restricted.key, data: config })).status).toBe(404);
});
