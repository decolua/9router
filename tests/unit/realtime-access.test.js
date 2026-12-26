import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";

vi.mock("../../src/sse/services/realtimeTransport.js", () => ({ createRealtimeUpgrade: vi.fn() }));

const proxyEnvironment = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"];
const realtimeHook = Symbol.for("9router.realtimeUpgrade");
const dataDir = mkdtempSync(join(tmpdir(), "9router-realtime-access-"));
let adapter;
let policy;
let openai;
let gemini;
let gatewayKey;
let restrictedKey;

vi.stubEnv("DATA_DIR", dataDir);
for (const name of proxyEnvironment) vi.stubEnv(name, undefined);

afterAll(() => {
  delete globalThis[realtimeHook];
  adapter?.close?.();
  delete globalThis._dbAdapter;
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

// Set DATA_DIR before importing the DB modules. Collect the provider registry
// with the suite so cold module loading does not consume the fixture hook's timeout.
const [db, { getAdapter }, { installRealtimeUpgrade }, { createRealtimeUpgrade }] = await Promise.all([
  import("@/lib/db/index.js"),
  import("@/lib/db/driver.js"),
  import("../../src/sse/handlers/realtime.js"),
  import("../../src/sse/services/realtimeTransport.js"),
]);

beforeAll(async () => {
  adapter = await getAdapter();
  installRealtimeUpgrade();
  policy = createRealtimeUpgrade.mock.lastCall[0];

  openai = await db.createProviderConnection({ provider: "openai", authType: "apikey", name: "Fixture OpenAI", apiKey: "fixture-openai" });
  gemini = await db.createProviderConnection({ provider: "gemini", authType: "apikey", name: "Fixture Gemini", apiKey: "fixture-gemini" });
  gatewayKey = await db.createApiKey("Realtime fixture", "test-machine");
  restrictedKey = await db.createApiKey("Restricted fixture", "test-machine");
  await db.updateApiKey(restrictedKey.id, { access: { restricted: true, allow: ["gemini/gemini-3.8-live", "openai/gpt-realtime"] } });
});

beforeEach(async () => {
  for (const name of proxyEnvironment) delete process.env[name];
  await db.updateSettings({ outboundProxyEnabled: false, outboundProxyUrl: "" });
  await db.updateProviderConnection(openai.id, { isActive: true });
  await db.updateProviderConnection(gemini.id, { providerSpecificData: {} });
  await db.updateApiKey(gatewayKey.id, { isActive: true });
});

const bearer = (key) => new Request("http://localhost/v1/realtime", { headers: { Authorization: `Bearer ${key}` } });

test("requires an active 9Router key even when ordinary local HTTP requests do not", async () => {
  await db.updateSettings({ requireApiKey: false });
  expect(await policy.authenticate(new Request("http://localhost/v1/realtime"))).toBe(false);
  expect(await policy.authenticate(bearer("unknown"))).toBe(false);
  expect(await policy.authenticate(bearer(gatewayKey.key))).toBe(true);
  await db.updateApiKey(gatewayKey.id, { isActive: false });
  expect(await policy.authenticate(bearer(gatewayKey.key))).toBe(false);
  expect(await policy.isEventAllowed(bearer(gatewayKey.key), { type: "session.update", session: {} })).toBe(false);
});

test("applies the real model allow list to both provider endpoints", async () => {
  const request = new Request(`http://localhost/?key=${gatewayKey.key}`, {
    headers: { "x-goog-api-key": restrictedKey.key },
  });
  expect(await policy.authenticate(request)).toBe(true);
  expect(await policy.getAccess(request, "gemini", "gemini-3.8-live")).toEqual({ apiKey: "fixture-gemini", connectionId: gemini.id });
  expect(await policy.getAccess(request, "gemini", "gemini-4-live")).toEqual({ status: 403 });
  expect(await policy.getAccess(bearer(restrictedKey.key), "openai", "gpt-realtime")).toEqual({ apiKey: "fixture-openai", connectionId: openai.id });
  expect(await policy.getAccess(bearer(restrictedKey.key), "openai", "gpt-realtime-mini")).toEqual({ status: 403 });
});

test("enforces the allow list for transcription and Responses delegation in session events", async () => {
  const request = bearer(restrictedKey.key);
  const transcription = (model) => ({ type: "session.update", session: { audio: { input: { transcription: { model } } } } });
  const delegation = (model) => ({ type: "session.start", session: { delegation: { type: "responses", responses: { model } } } });
  expect(await policy.isEventAllowed(request, transcription("gpt-live-transcribe"))).toBe(false);
  expect(await policy.isEventAllowed(request, delegation("gpt-5.5"))).toBe(false);
  expect(await policy.isEventAllowed(request, delegation(undefined))).toBe(false);
  expect(await policy.isEventAllowed(request, delegation("gpt-realtime"))).toBe(true);
  expect(await policy.isEventAllowed(bearer(gatewayKey.key), delegation("gpt-5.5"))).toBe(true);
});

test("returns unavailable when the provider connection is disabled", async () => {
  await db.updateProviderConnection(openai.id, { isActive: false });
  expect(await policy.getAccess(bearer(gatewayKey.key), "openai", "gpt-realtime")).toEqual({ status: 503 });
});

test("rechecks restrictions and key limits before using previously minted Gemini tokens", async () => {
  const { registerGeminiLiveToken } = await import("@/sse/services/geminiLiveTokens.js");
  const token = "auth_tokens/fixture-revocation";
  const model = "gemini-3.8-live";
  const request = new Request(`http://localhost/ws?access_token=${token}`);
  expect(registerGeminiLiveToken(token, { keyId: restrictedKey.id, connectionId: gemini.id, model, expiresAt: Date.now() + 60_000 })).toBe(true);
  expect(await policy.getGeminiToken(request)).toEqual({ token, model });
  try {
    await db.updateApiKey(restrictedKey.id, { access: { restricted: true, allow: [] } });
    expect(await policy.getGeminiToken(request)).toBeNull();
    await db.updateApiKey(restrictedKey.id, { access: { restricted: true, allow: [`gemini/${model}`] }, expiresAt: new Date(0).toISOString() });
    expect(await policy.getGeminiToken(request)).toBeNull();
    await db.updateApiKey(restrictedKey.id, { expiresAt: null, limit: { type: "tokens", value: 1, reset: "never" } });
    adapter.run("INSERT INTO usageHistory(timestamp, apiKey, promptTokens, completionTokens) VALUES (?, ?, ?, ?)",
      [new Date().toISOString(), restrictedKey.key, 1, 1]);
    expect(await policy.getGeminiToken(request)).toBeNull();
    expect(await policy.getAccess(bearer(restrictedKey.key), "gemini", model)).toEqual({ status: 429 });
    expect(await policy.isEventAllowed(bearer(restrictedKey.key), { type: "session.update", session: {} })).toBe(false);
  } finally {
    await db.updateApiKey(restrictedKey.id, { access: { restricted: true, allow: ["gemini/gemini-3.8-live", "openai/gpt-realtime"] }, expiresAt: null, limit: null });
    adapter.run("DELETE FROM usageHistory WHERE apiKey = ?", [restrictedKey.key]);
  }
});

test("does not dial directly when an outbound or connection proxy is required", async () => {
  const request = bearer(gatewayKey.key);
  await db.updateSettings({ outboundProxyEnabled: true, outboundProxyUrl: "http://proxy.example.invalid" });
  expect(await policy.getAccess(request, "gemini", "gemini-4-live")).toEqual({ status: 503 });

  await db.updateSettings({ outboundProxyEnabled: false, outboundProxyUrl: "" });
  process.env.HTTPS_PROXY = "http://proxy.example.invalid";
  expect(await policy.getAccess(request, "gemini", "gemini-4-live")).toEqual({ status: 503 });
  delete process.env.HTTPS_PROXY;

  const pool = await db.createProxyPool({ name: "Inactive proxy pool", proxyUrl: "http://proxy.example.invalid", isActive: false });
  await db.updateProviderConnection(gemini.id, { providerSpecificData: { proxyPoolId: pool.id } });
  expect(await policy.getAccess(request, "gemini", "gemini-4-live")).toEqual({ status: 503 });
});
