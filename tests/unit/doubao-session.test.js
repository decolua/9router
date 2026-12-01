import assert from "node:assert/strict";
import { beforeEach, test } from "vitest";

import {
  clearDoubaoIdentityCache,
  cookieValue,
  DoubaoSessionError,
  getDoubaoIdentity,
  identityFromCookie,
} from "../../open-sse/utils/doubaoSession.js";

beforeEach(() => clearDoubaoIdentityCache());

const COOKIE = "sessionid=abc123; s_v_web_id=verify_abc_def; ttwid=1%7Cxyz; device_id=7000000000000009";

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function launchPayload(overrides = {}) {
  return {
    data: {
      assistant_bot_id: "7338286299411103781",
      country: "CN",
      config: { web_id: "7600000000000000002", ttwid: "1|server" },
      ...overrides,
    },
  };
}

function fetchStub(responses) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected fetch ${url}`);
    return typeof next === "function" ? next(url, init) : next;
  };
  impl.calls = calls;
  return impl;
}

test("extracts the browser fingerprint and device ids from the cookie", () => {
  assert.equal(cookieValue(COOKIE, "sessionid"), "abc123");
  assert.equal(cookieValue(COOKIE, "ttwid"), "1|xyz");
  assert.equal(cookieValue(COOKIE, "missing"), "");
  const identity = identityFromCookie(COOKIE);
  assert.equal(identity.fp, "verify_abc_def");
  assert.equal(identity.ttwid, "1|xyz");
  assert.equal(identity.deviceId, "7000000000000009");
  assert.equal(identity.webId, "");
});

test("initializes identity from account info and launch on the web track", async () => {
  const fetchImpl = fetchStub([
    jsonResponse({ data: { user_id_str: "42", screen_name: "tester" } }),
    jsonResponse(launchPayload()),
  ]);

  const identity = await getDoubaoIdentity(COOKIE, { fetchImpl, tzName: "Asia/Shanghai" });

  assert.equal(identity.botId, "7338286299411103781");
  assert.equal(identity.webId, "7600000000000000002");
  assert.equal(identity.deviceId, "7600000000000000002");
  assert.equal(identity.teaUuid, "7600000000000000002");
  assert.equal(identity.ttwid, "1|server");
  assert.equal(identity.country, "CN");
  assert.equal(identity.fp, "verify_abc_def");

  const [infoCall, launchCall] = fetchImpl.calls;
  const infoUrl = new URL(infoCall.url);
  assert.equal(infoUrl.pathname, "/passport/account/info/v2/");
  assert.equal(infoUrl.searchParams.get("aid"), "497858");
  assert.equal(infoUrl.searchParams.get("device_platform"), "web");
  assert.equal(infoUrl.searchParams.get("account_sdk_source"), "web");
  assert.equal(infoUrl.searchParams.get("sdk_version"), "2.2.5");
  assert.equal(infoCall.init.headers.Cookie, COOKIE);
  assert.match(infoCall.init.headers["Agw-Js-Conv"] || infoCall.init.headers["agw-js-conv"], /^str$/);

  const launchUrl = new URL(launchCall.url);
  assert.equal(launchUrl.pathname, "/alice/user/launch");
  assert.equal(launchUrl.searchParams.get("aid"), "497858");
  assert.equal(launchCall.init.method, "POST");
  assert.equal(launchCall.init.body, "{}");
});

test("caches the identity per cookie until it is cleared", async () => {
  const fetchImpl = fetchStub([
    jsonResponse({ data: { user_id_str: "42" } }),
    jsonResponse(launchPayload()),
  ]);
  const first = await getDoubaoIdentity(COOKIE, { fetchImpl });
  const second = await getDoubaoIdentity(COOKIE, { fetchImpl });
  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(second, first);
});

test("falls back to the connection device triple and default bot id", async () => {
  const fetchImpl = fetchStub([
    jsonResponse({ data: { user_id_str: "42" } }),
    jsonResponse({ data: { config: {} } }),
  ]);
  const identity = await getDoubaoIdentity("sessionid=plain", {
    fetchImpl,
    fallback: { fp: "verify_fallback", deviceId: "7000000000000001", webId: "7600000000000000001" },
  });
  assert.equal(identity.botId, "7338286299411103781");
  assert.equal(identity.webId, "7600000000000000001");
  assert.equal(identity.deviceId, "7000000000000001");
  assert.equal(identity.fp, "verify_fallback");
  assert.equal(identity.ttwid, undefined);
});

test("maps an upstream login rejection to a session-expired error", async () => {
  const fetchImpl = fetchStub([
    jsonResponse({ code: 710012001, msg: "登录已过期，请重新登录", message: "login invalid" }),
  ]);
  await assert.rejects(
    () => getDoubaoIdentity(COOKIE, { fetchImpl }),
    (error) => error instanceof DoubaoSessionError
      && error.statusCode === 401
      && /登录/.test(error.message)
      && /Cookie/.test(error.message)
  );
});

test("maps visitor accounts to a session-expired error", async () => {
  const fetchImpl = fetchStub([
    jsonResponse({ data: { user_id_str: "0", is_visitor_account: true } }),
  ]);
  await assert.rejects(
    () => getDoubaoIdentity(COOKIE, { fetchImpl }),
    (error) => error instanceof DoubaoSessionError && error.statusCode === 401
  );
});
