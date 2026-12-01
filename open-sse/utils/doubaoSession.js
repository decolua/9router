import { DOUBAO_PASSPORT_AID } from "../config/doubaoConstants.js";

const BASE = "https://www.doubao.com";
const DEFAULT_BOT_ID = "7338286299411103781";
const IDENTITY_CACHE = new Map();

export class DoubaoSessionError extends Error {
  constructor(message, statusCode = 401) {
    super(message);
    this.name = "DoubaoSessionError";
    this.statusCode = statusCode;
  }
}

export function cookieValue(cookie, name) {
  for (const part of String(cookie || "").split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) {
      try {
        return decodeURIComponent(part.slice(index + 1).trim());
      } catch {
        return part.slice(index + 1).trim();
      }
    }
  }
  return "";
}

export function identityFromCookie(cookie) {
  return {
    fp: cookieValue(cookie, "s_v_web_id"),
    ttwid: cookieValue(cookie, "ttwid") || undefined,
    deviceId: cookieValue(cookie, "device_id"),
    webId: "",
  };
}

function invalidSession(message) {
  return new DoubaoSessionError(`${message}（请重新导入豆包 Cookie）`);
}

async function fetchJson(url, init, fetchImpl) {
  const response = await fetchImpl(url, init);
  if (!response.ok) {
    throw invalidSession(`豆包会话请求失败（HTTP ${response.status}）`);
  }
  const payload = await response.json();
  if (payload && typeof payload.code === "number" && payload.code !== 0) {
    const reason = payload.msg || payload.message || "会话无效";
    throw invalidSession(/登录/.test(reason) ? reason : `豆包会话无效：${reason}`);
  }
  return payload;
}

export async function getDoubaoIdentity(cookie, options = {}) {
  const { fetchImpl = fetch, tzName, fallback } = options;
  if (IDENTITY_CACHE.has(cookie)) return IDENTITY_CACHE.get(cookie);

  const seed = identityFromCookie(cookie);
  const infoUrl = new URL(`${BASE}/passport/account/info/v2/`);
  infoUrl.searchParams.set("aid", String(DOUBAO_PASSPORT_AID));
  infoUrl.searchParams.set("device_platform", "web");
  infoUrl.searchParams.set("account_sdk_source", "web");
  infoUrl.searchParams.set("sdk_version", "2.2.5");

  const info = await fetchJson(infoUrl, {
    method: "GET",
    headers: {
      Cookie: cookie,
      "Agw-Js-Conv": "str",
    },
  }, fetchImpl);
  const account = info?.data;
  if (!account || Number(account.user_id_str) === 0 || account.is_visitor_account) {
    throw invalidSession("豆包账号未登录（游客账号无法使用工作模式）");
  }

  const launchUrl = new URL(`${BASE}/alice/user/launch`);
  launchUrl.searchParams.set("aid", String(DOUBAO_PASSPORT_AID));
  const launch = await fetchJson(launchUrl, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: "{}",
  }, fetchImpl);
  const launchData = launch?.data || {};

  const launchWebId = launchData?.config?.web_id;
  const webId = launchWebId || fallback?.webId || seed.deviceId;
  const identity = {
    botId: launchData.assistant_bot_id || DEFAULT_BOT_ID,
    webId,
    deviceId: launchWebId ? webId : fallback?.deviceId || seed.deviceId,
    teaUuid: webId,
    ttwid: launchData?.config?.ttwid || seed.ttwid,
    country: launchData.country,
    fp: seed.fp || fallback?.fp || "",
  };
  if (tzName) identity.tzName = tzName;

  IDENTITY_CACHE.set(cookie, identity);
  return identity;
}

export function clearDoubaoIdentityCache() {
  IDENTITY_CACHE.clear();
}
