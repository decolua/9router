import assert from "node:assert/strict";
import { test, vi } from "vitest";

const { createQrLoginStore, getQrLoginStore, validateDoubaoCookie } = await import("../../src/lib/doubao/qrLogin.js");

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
const PNG_BYTES = Buffer.from(PNG_BASE64, "base64");
const PNG_PREFIX = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const LOGIN_ENTRY = "https://www.doubao.com/chat/?channel=Y8r6k&from_login=1";

function jsonResponse(data, headers = {}) {
  return new Response(JSON.stringify(data), { headers: { "content-type": "application/json", ...headers } });
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function passportFetch() {
  const calls = [];
  let override = null;
  const original = async (url) => {
    const value = String(url);
    calls.push(value);
    if (value === "https://www.doubao.com/") {
      return new Response("", { headers: { "set-cookie": "ttwid=base-cookie" } });
    }
    if (value === LOGIN_ENTRY) {
      return new Response("", { headers: { "set-cookie": "ttwid=base-cookie" } });
    }
    if (value.startsWith("https://www.doubao.com/passport/safe/csrf_token/")) {
      return jsonResponse({ error_code: 0, data: { passport_csrf_token: "csrf-test" } });
    }
    if (value.startsWith("https://www.doubao.com/passport/web/get_qrcode/")) {
      return jsonResponse({ message: "success", data: { error_code: 0, token: "qr-test", qrcode: PNG_BASE64 } });
    }
    if (value.startsWith("https://www.doubao.com/passport/web/check_qrconnect/")) {
      return jsonResponse({ message: "success", data: { error_code: 0, status: "confirmed" } });
    }
    if (value === "https://www.doubao.com/chat") {
      return new Response("", { headers: { "set-cookie": "sessionid=login-session; sid_tt=sid" } });
    }
    throw new Error(`unexpected URL: ${value}`);
  };
  const fetchImpl = vi.fn((url, options) => (override || original)(url, options));
  fetchImpl.override = (handler) => { override = handler; };
  return { fetchImpl, calls, original };
}

test("drives the QR flow from homepage cookies to a sessionid", async () => {
  const { fetchImpl, calls } = passportFetch();
  const store = createQrLoginStore({ fetchImpl });
  const started = await store.create();
  assert.equal(started.status, "waiting_scan");
  assert.equal(started.image, `data:image/png;base64,${PNG_BASE64}`);
  assert.match(started.sessionId, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(calls.some((url) => url.startsWith("https://www.doubao.com/passport/web/get_qrcode/")));

  const polled = await store.poll(started.sessionId);
  assert.equal(polled.status, "confirmed");
  assert.equal(polled.credentials.cookie.includes("sessionid=login-session"), true);
  assert.match(polled.credentials.device.fp, /^verify_[A-Za-z0-9]{8}_[A-Za-z0-9]{4}_[A-Za-z0-9]{4}_[A-Za-z0-9]{4}_[A-Za-z0-9]{12}$/);
  assert.match(polled.credentials.device.deviceId, /^7\d{15}$/);
  assert.match(polled.credentials.device.webId, /^76\d{17}$/);
  assert.ok(calls.includes("https://www.doubao.com/chat"));

  const completed = await store.complete(started.sessionId, { id: "conn-1", provider: "doubao-work" });
  assert.equal(completed.connection.id, "conn-1");
  assert.equal(JSON.stringify(completed).includes("login-session"), false);
  assert.equal(JSON.stringify(await store.poll(started.sessionId)).includes("login-session"), false);
  store.close();
});

test("opens the official login entry and follows its redirect to /chat/", async () => {
  const { fetchImpl, original } = passportFetch();
  fetchImpl.override(async (url, options) => {
    const value = String(url);
    if (value === LOGIN_ENTRY) {
      return new Response("", { status: 302, headers: { location: "https://www.doubao.com/chat/" } });
    }
    if (value === "https://www.doubao.com/chat/") {
      return new Response("", { headers: { "set-cookie": "ttwid=redirected-cookie" } });
    }
    return original(url, options);
  });
  const store = createQrLoginStore({ fetchImpl });
  const started = await store.create();
  assert.equal(started.status, "waiting_scan");
  assert.ok(fetchImpl.mock.calls.some(([url]) => String(url) === "https://www.doubao.com/chat/"));
  store.close();
});

test("binds the QR token to the official login entry", async () => {
  const { fetchImpl, calls } = passportFetch();
  const store = createQrLoginStore({ fetchImpl });
  await store.create();
  assert.ok(calls.includes(LOGIN_ENTRY));
  const qrcodeCall = calls.find((url) => url.startsWith("https://www.doubao.com/passport/web/get_qrcode/"));
  assert.ok(qrcodeCall);
  assert.equal(new URL(qrcodeCall).searchParams.get("next"), LOGIN_ENTRY);
  store.close();
});

test("maps new/scanned and keeps the last status on transient network failures", async () => {
  const { fetchImpl, calls, original } = passportFetch();
  let call = 0;
  fetchImpl.override(async (url, options) => {
    if (String(url).includes("check_qrconnect")) {
      const current = call++;
      if (current === 0) throw new Error("temporary network error");
      return jsonResponse({ message: "success", data: { error_code: 0, status: current === 1 ? "new" : "scanned" } });
    }
    return original(url, options);
  });
  const store = createQrLoginStore({ fetchImpl });
  const started = await store.create();
  assert.equal((await store.poll(started.sessionId)).status, "waiting_scan"); // network failure keeps prior state
  assert.equal((await store.poll(started.sessionId)).status, "waiting_scan"); // upstream "new"
  assert.equal((await store.poll(started.sessionId)).status, "scanned");
  store.close();
});

test("surfaces an upstream rejection instead of staying on scanned", async () => {
  const { fetchImpl, original } = passportFetch();
  let call = 0;
  fetchImpl.override(async (url, options) => {
    if (String(url).includes("check_qrconnect")) {
      const current = call++;
      if (current === 0) return jsonResponse({ message: "success", data: { error_code: 0, status: "scanned" } });
      return jsonResponse({
        message: "error",
        data: { error_code: 2046, description: "为保证账号安全，暂不支持此操作" },
      });
    }
    return original(url, options);
  });
  const store = createQrLoginStore({ fetchImpl });
  const started = await store.create();
  assert.equal((await store.poll(started.sessionId)).status, "scanned");
  const rejected = await store.poll(started.sessionId);
  assert.equal(rejected.status, "error");
  assert.ok(rejected.message.includes("为保证账号安全"));
  assert.ok(rejected.message.includes("Cookie"));
  const after = await store.poll(started.sessionId);
  assert.equal(after.status, "error");
  assert.equal(call, 2); // terminal: no further upstream polls
  store.close();
});

test("rejects disallowed redirect hosts without following them", async () => {
  const { fetchImpl, calls, original } = passportFetch();
  fetchImpl.override(async (url, options) => {
    if (String(url).includes("check_qrconnect")) {
      return jsonResponse({
        message: "success",
        data: { error_code: 0, status: "confirmed", redirect_url: "https://evil.test/chat" },
      });
    }
    return original(url, options);
  });
  const store = createQrLoginStore({ fetchImpl });
  const started = await store.create();
  const result = await store.poll(started.sessionId);
  assert.equal(result.status, "error");
  assert.match(result.message, /host|主机|domain/i);
  assert.equal(calls.some((url) => url.includes("evil.test")), false);
  store.close();
});

test("requires a sessionid after the redirect chain", async () => {
  const { fetchImpl, original } = passportFetch();
  fetchImpl.override(async (url, options) => {
    if (String(url) === "https://www.doubao.com/chat") return new Response("", { status: 200 });
    return original(url, options);
  });
  const store = createQrLoginStore({ fetchImpl });
  const started = await store.create();
  const result = await store.poll(started.sessionId);
  assert.equal(result.status, "error");
  assert.match(result.message, /sessionid/);
  store.close();
});

test("follows allowed redirect chains and merges cookies across hops", async () => {
  const { fetchImpl, original } = passportFetch();
  const redirectCookies = [];
  fetchImpl.override(async (url, options) => {
    const value = String(url);
    if (value.includes("check_qrconnect")) {
      return jsonResponse({
        message: "success",
        data: { error_code: 0, status: "confirmed", redirect_url: "https://www.doubao.com/redirect/1" },
      });
    }
    if (value === "https://www.doubao.com/redirect/1") {
      redirectCookies.push(options.headers.Cookie);
      return new Response("", { status: 302, headers: { location: "https://accounts.doubao.com/redirect/2", "set-cookie": "hop1=one" } });
    }
    if (value === "https://accounts.doubao.com/redirect/2") {
      redirectCookies.push(options.headers.Cookie);
      return new Response("", { status: 302, headers: { location: "/redirect/final", "set-cookie": "hop2=two" } });
    }
    if (value === "https://accounts.doubao.com/redirect/final") {
      redirectCookies.push(options.headers.Cookie);
      return new Response("", { headers: { "set-cookie": "sessionid=login-session" } });
    }
    return original(url, options);
  });
  const store = createQrLoginStore({ fetchImpl, cleanupIntervalMs: 0 });
  const started = await store.create();
  const result = await store.poll(started.sessionId);
  assert.equal(result.status, "confirmed");
  assert.match(result.credentials.cookie, /(?:^|; )ttwid=base-cookie(?:;|$)/);
  assert.match(result.credentials.cookie, /(?:^|; )hop1=one(?:;|$)/);
  assert.match(result.credentials.cookie, /(?:^|; )hop2=two(?:;|$)/);
  assert.match(result.credentials.cookie, /(?:^|; )sessionid=login-session(?:;|$)/);
  assert.match(redirectCookies[0], /ttwid=base-cookie/);
  assert.match(redirectCookies[1], /hop1=one/);
  assert.match(redirectCookies[2], /hop1=one/);
  assert.match(redirectCookies[2], /hop2=two/);
  store.close();
});

test("caps redirect chains at ten upstream hops", async () => {
  const { fetchImpl, original } = passportFetch();
  fetchImpl.override(async (url, options) => {
    const value = String(url);
    if (value.includes("check_qrconnect")) {
      return jsonResponse({
        message: "success",
        data: { error_code: 0, status: "confirmed", redirect_url: "https://www.doubao.com/redirect/0" },
      });
    }
    if (value.startsWith("https://www.doubao.com/redirect/")) {
      const hop = Number(value.slice("https://www.doubao.com/redirect/".length));
      return new Response("", { status: 302, headers: { location: `/redirect/${hop + 1}` } });
    }
    return original(url, options);
  });
  const store = createQrLoginStore({ fetchImpl, cleanupIntervalMs: 0 });
  const started = await store.create();
  const result = await store.poll(started.sessionId);
  assert.equal(result.status, "error");
  assert.match(result.message, /重定向次数过多/);
  assert.equal(fetchImpl.mock.calls.filter(([url]) => String(url).startsWith("https://www.doubao.com/redirect/")).length, 10);
  assert.equal(fetchImpl.mock.calls.some(([url]) => url === "https://www.doubao.com/redirect/10"), false);
  store.close();
});

test("shares overlapping polls and cannot regress a completed session", async () => {
  const { fetchImpl, original } = passportFetch();
  const redirectEntered = deferred();
  const pendingRedirects = [];
  let redirectCount = 0;
  fetchImpl.override(async (url, options) => {
    const value = String(url);
    if (value === "https://www.doubao.com/chat") {
      redirectCount += 1;
      redirectEntered.resolve();
      return new Promise((resolve) => {
        pendingRedirects.push(() => resolve(new Response("", { headers: { "set-cookie": "sessionid=login-session" } })));
      });
    }
    return original(url, options);
  });
  const store = createQrLoginStore({ fetchImpl, cleanupIntervalMs: 0 });
  const started = await store.create();
  const firstPoll = store.poll(started.sessionId);
  await redirectEntered.promise;
  const secondPoll = store.poll(started.sessionId);
  const sharedPromise = firstPoll === secondPoll;
  await new Promise((resolve) => setImmediate(resolve));

  pendingRedirects.shift()();
  const firstResult = await firstPoll;
  assert.equal(firstResult.status, "confirmed");
  await store.complete(started.sessionId, { id: "conn-overlap" });
  while (pendingRedirects.length > 0) pendingRedirects.shift()();
  const secondResult = await secondPoll;

  assert.equal(sharedPromise, true);
  assert.equal(secondResult.status, "confirmed");
  assert.equal(fetchImpl.mock.calls.filter(([url]) => String(url).includes("check_qrconnect")).length, 1);
  assert.equal(redirectCount, 1);
  assert.equal((await store.poll(started.sessionId)).status, "completed");
  store.close();
});

test("expires sessions after 120 seconds and caps active sessions at 20", async () => {
  const { fetchImpl } = passportFetch();
  let clock = 1000;
  const store = createQrLoginStore({ fetchImpl, now: () => clock, cleanupIntervalMs: 0 });
  const started = await store.create();
  clock += 120001;
  assert.equal((await store.poll(started.sessionId)).status, "expired");
  store.close();

  const capped = createQrLoginStore({ fetchImpl, cleanupIntervalMs: 0 });
  const sessions = await Promise.all(Array.from({ length: 20 }, () => capped.create()));
  await assert.rejects(() => capped.create(), (error) => error.statusCode === 429);
  assert.equal(sessions.length, 20);
  capped.close();
});

test("cancel removes a session so a later poll returns 404", async () => {
  const { fetchImpl } = passportFetch();
  const store = createQrLoginStore({ fetchImpl, cleanupIntervalMs: 0 });
  const started = await store.create();
  assert.equal(store.cancel(started.sessionId), true);
  await assert.rejects(() => store.poll(started.sessionId), (error) => error.statusCode === 404);
  store.close();
});

test("accepts a nonempty sessionid anywhere in a trimmed Cookie header", () => {
  assert.equal(validateDoubaoCookie(" sessionid=abc; ttwid=def "), "sessionid=abc; ttwid=def");
  assert.equal(validateDoubaoCookie("ttwid=def; sessionid=abc; sid_tt=sid"), "ttwid=def; sessionid=abc; sid_tt=sid");
});

test("rejects invalid Cookie headers with statusCode 400", () => {
  const invalidCookies = [
    undefined,
    null,
    42,
    {},
    ["sessionid=abc"],
    "ttwid=def",
    "sessionid=; ttwid=def",
    "sessionid=a\r\nX: y",
    "sessionid=a\rX: y",
    "sessionid=a\nX: y",
    "sessionid=a\0X: y",
    "sessionid=😀",
    "sessionid=Ā",
    `sessionid=${"a".repeat(65536)}`,
  ];
  for (const cookie of invalidCookies) {
    assert.throws(() => validateDoubaoCookie(cookie), (error) => error.statusCode === 400);
  }
});

test("fetches qrcode_url only from allowed HTTPS Doubao hosts", async () => {
  for (const host of ["www.doubao.com", "accounts.doubao.com"]) {
    const qrcodeUrl = `https://${host}/qrcode.png`;
    const { fetchImpl, original } = passportFetch();
    fetchImpl.override(async (url, options) => {
      if (String(url).startsWith("https://www.doubao.com/passport/web/get_qrcode/")) {
        return jsonResponse({ message: "success", data: { error_code: 0, token: "qr-test", qrcode_url: qrcodeUrl } });
      }
      if (String(url) === qrcodeUrl) return new Response(PNG_BYTES);
      return original(url, options);
    });
    const store = createQrLoginStore({ fetchImpl, cleanupIntervalMs: 0 });
    const started = await store.create();
    assert.equal(started.image, `data:image/png;base64,${PNG_BASE64}`);
    assert.equal(fetchImpl.mock.calls.some(([url]) => url === qrcodeUrl), true);
    store.close();
  }
});

test("rejects a disallowed qrcode_url without fetching it", async () => {
  for (const qrcodeUrl of [
    "https://evil.test/qrcode.png",
    "https://www.doubao.com.evil.test/qrcode.png",
    "http://www.doubao.com/qrcode.png",
  ]) {
    const { fetchImpl, original } = passportFetch();
    fetchImpl.override(async (url, options) => {
      if (String(url).startsWith("https://www.doubao.com/passport/web/get_qrcode/")) {
        return jsonResponse({ message: "success", data: { error_code: 0, token: "qr-test", qrcode_url: qrcodeUrl } });
      }
      return original(url, options);
    });
    const store = createQrLoginStore({ fetchImpl, cleanupIntervalMs: 0 });
    await assert.rejects(() => store.create(), (error) => error.statusCode === 400 && /host|主机|domain/i.test(error.message));
    assert.equal(fetchImpl.mock.calls.some(([url]) => url === qrcodeUrl), false);
    store.close();
  }
});

test("validates PNG signature and the 1 MiB bound for qrcode_url", async () => {
  for (const png of [
    Buffer.from("not-a-png"),
    Buffer.concat([Buffer.alloc(PNG_BYTES.length), PNG_PREFIX]),
    Buffer.concat([PNG_PREFIX, Buffer.alloc(1024 * 1024 - PNG_PREFIX.length + 1)]),
  ]) {
    const qrcodeUrl = "https://www.doubao.com/qrcode.png";
    const { fetchImpl, original } = passportFetch();
    fetchImpl.override(async (url, options) => {
      if (String(url).startsWith("https://www.doubao.com/passport/web/get_qrcode/")) {
        return jsonResponse({ message: "success", data: { error_code: 0, token: "qr-test", qrcode_url: qrcodeUrl } });
      }
      if (String(url) === qrcodeUrl) return new Response(png);
      return original(url, options);
    });
    const store = createQrLoginStore({ fetchImpl, cleanupIntervalMs: 0 });
    await assert.rejects(() => store.create(), (error) => error.statusCode === 502 && /图片|PNG/i.test(error.message));
    store.close();
  }
});

test("cancels an oversized qrcode_url response body before rejecting", async () => {
  const qrcodeUrl = "https://www.doubao.com/qrcode.png";
  const { fetchImpl, original } = passportFetch();
  const cancel = vi.fn();
  fetchImpl.override(async (url, options) => {
    if (String(url).startsWith("https://www.doubao.com/passport/web/get_qrcode/")) {
      return jsonResponse({ message: "success", data: { error_code: 0, token: "qr-test", qrcode_url: qrcodeUrl } });
    }
    if (String(url) === qrcodeUrl) {
      const body = new ReadableStream({ cancel });
      return new Response(body, { headers: { "content-length": String(1024 * 1024 + 1) } });
    }
    return original(url, options);
  });
  const store = createQrLoginStore({ fetchImpl, cleanupIntervalMs: 0 });
  await assert.rejects(() => store.create(), (error) => error.statusCode === 502);
  assert.equal(cancel.mock.calls.length, 1);
  store.close();
});

test("shares one process-wide store through the Symbol registry", () => {
  const key = Symbol.for("9router.doubao.qrLoginStore");
  const previous = globalThis[key];
  delete globalThis[key];
  const first = getQrLoginStore();
  try {
    assert.equal(first, getQrLoginStore());
  } finally {
    first.close();
    if (previous === undefined) delete globalThis[key];
    else globalThis[key] = previous;
  }
});
