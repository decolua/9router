import { randomBytes, randomInt } from "node:crypto";
import { doubaoDebug, doubaoError } from "open-sse/utils/doubaoDebug.js";

const BASE_URL = "https://www.doubao.com";
// The official web login entry: binding the QR token to it makes the flow look
// like the site's own login instead of a bare homepage visit.
const LOGIN_ENTRY = `${BASE_URL}/chat/?channel=Y8r6k&from_login=1`;
const PASSPORT_AID = 497858;
const TTL_MS = 120000;
const CLEANUP_MS = 30000;
const MAX_SESSIONS = 20;
const MAX_COOKIE_BYTES = 64 * 1024;
const ALLOWED_HOSTS = new Set(["www.doubao.com", "accounts.doubao.com"]);
const PASSPORT_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  Referer: "https://www.doubao.com/chat/login",
  Origin: "https://www.doubao.com",
};
const QR_ENDPOINTS = {
  csrf: (aid) => `${BASE_URL}/passport/safe/csrf_token/?aid=${aid}`,
  qrcode: (aid) => `${BASE_URL}/passport/web/get_qrcode/?next=${encodeURIComponent(LOGIN_ENTRY)}&aid=${aid}`,
  check: (token, aid) => `${BASE_URL}/passport/web/check_qrconnect/?next=${encodeURIComponent(LOGIN_ENTRY)}&token=${encodeURIComponent(token)}&aid=${aid}`,
  chat: `${BASE_URL}/chat`,
};
const PNG_PREFIX = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_QR_BYTES = 1024 * 1024;

function cookieMap(headers) {
  const values = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [headers.get("set-cookie")].filter(Boolean);
  const cookies = new Map();
  for (const value of values) {
    const pair = value.split(";", 1)[0].trim();
    const index = pair.indexOf("=");
    if (index > 0) cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
  }
  return cookies;
}

function hasCookiePair(cookieHeader, name) {
  return cookieHeader.split(";").some((part) => {
    const index = part.indexOf("=");
    return index > 0 && part.slice(0, index).trim() === name && part.slice(index + 1).trim().length > 0;
  });
}

function header(cookies) {
  return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
}

function assertAllowedUrl(raw) {
  const url = new URL(raw, BASE_URL);
  if (url.protocol !== "https:" || !ALLOWED_HOSTS.has(url.hostname)) {
    throw Object.assign(new Error("redirect host is not allowed"), { statusCode: 400 });
  }
  return url.toString();
}

function digits(length) {
  let value = "";
  for (let index = 0; index < length; index += 1) value += String(randomInt(0, 10));
  return value;
}

// 手动 Cookie 导入与扫码确认都需要同一套设备指纹；导出供路由层调用。
export function createDoubaoDeviceParams() {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const group = (length) => Array.from({ length }, () => alphabet[randomInt(0, alphabet.length)]).join("");
  return {
    fp: `verify_${[8, 4, 4, 4, 12].map(group).join("_")}`,
    deviceId: `7${digits(15)}`,
    webId: `76${digits(17)}`,
  };
}

export function validateDoubaoCookie(cookie) {
  if (
    typeof cookie !== "string"
    || /[\r\n\0\u0100-\uFFFF]/.test(cookie)
    || Buffer.byteLength(cookie, "utf8") > MAX_COOKIE_BYTES
  ) {
    throw Object.assign(new Error("Cookie 格式无效"), { statusCode: 400 });
  }
  const trimmed = cookie.trim();
  if (hasCookiePair(trimmed, "sessionid")) return trimmed;
  throw Object.assign(new Error("Cookie 缺少非空 sessionid"), { statusCode: 400 });
}

function readPng(value) {
  if (typeof value !== "string" || !value) return null;
  let base64 = value;
  if (base64.startsWith("data:")) {
    const comma = base64.indexOf(",");
    if (comma < 0) return null;
    base64 = base64.slice(comma + 1);
  }
  if (Buffer.byteLength(base64, "utf8") > Math.ceil(MAX_QR_BYTES / 3) * 4) return null;
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length < PNG_PREFIX.length || !bytes.subarray(0, PNG_PREFIX.length).equals(PNG_PREFIX)) return null;
  if (bytes.length > MAX_QR_BYTES) return null;
  return bytes;
}

async function readQrcodePng(response) {
  const length = Number(response.headers.get("content-length"));
  if (!response.ok) {
    await response.body?.cancel?.();
    throw sessionError(`获取二维码图片失败 (${response.status})`);
  }
  if (Number.isFinite(length) && length > MAX_QR_BYTES) {
    await response.body?.cancel?.();
    throw sessionError("二维码图片无效");
  }
  if (!response.body) {
    const bytes = Buffer.from(await response.arrayBuffer());
    return readPng(bytes.toString("base64"));
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_QR_BYTES) {
        await reader.cancel();
        throw sessionError("二维码图片无效");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks, size);
  if (!bytes.subarray(0, PNG_PREFIX.length).equals(PNG_PREFIX)) throw sessionError("二维码图片无效");
  return bytes;
}

function sessionError(message, statusCode = 502) {
  return Object.assign(new Error(message), { statusCode });
}

function sessionLabel(session) {
  return String(session?.id || "").slice(0, 8);
}

function traceStatus(session, upstreamStatus = "") {
  if (session.lastLoggedStatus === session.status) return;
  session.lastLoggedStatus = session.status;
  doubaoDebug("qr.poll.status", {
    session: sessionLabel(session),
    status: session.status,
    upstream: upstreamStatus || undefined,
    message: session.message || undefined,
  });
}

function traceConfirmed(session) {
  doubaoDebug("qr.poll.confirmed", {
    session: sessionLabel(session),
    cookieCount: session.cookies?.size,
    hasSessionid: session.cookies?.has("sessionid") || false,
  });
}

export function createQrLoginStore({ fetchImpl = fetch, now = Date.now, cleanupIntervalMs = CLEANUP_MS } = {}) {
  const sessions = new Map();

  function cleanup() {
    for (const [id, session] of sessions) {
      if (now() >= session.expiresAt) sessions.delete(id);
    }
  }

  const timer = cleanupIntervalMs > 0
    ? setInterval(cleanup, cleanupIntervalMs)
    : null;
  timer?.unref?.();

  function nextId() {
    return randomBytes(32).toString("base64url");
  }

  function publicState(session) {
    const state = {
      sessionId: session.id,
      status: session.status,
      message: session.message || "",
      expiresAt: session.expiresAt,
    };
    if (session.image) state.image = session.image;
    return state;
  }

  function requireSession(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) throw sessionError("扫码会话不存在", 404);
    return session;
  }

  async function request(url, { headers = {}, ...options } = {}) {
    return fetchImpl(url, {
      ...options,
      headers: { ...PASSPORT_HEADERS, ...headers },
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
    });
  }

  function mergeCookies(session, headers) {
    for (const [name, value] of cookieMap(headers)) session.cookies.set(name, value);
  }

  async function fetchJson(session, url, headers) {
    const response = await request(url, { headers: { Cookie: header(session.cookies), ...headers } });
    mergeCookies(session, response.headers);
    if (!response.ok) {
      await response.body?.cancel?.();
      throw sessionError(`请求失败 (${response.status})`);
    }
    try {
      return await response.json();
    } catch {
      throw sessionError("上游返回非 JSON");
    }
  }

  async function followRedirects(session, firstUrl) {
    let url = firstUrl;
    for (let hop = 0; hop < 10; hop += 1) {
      const response = await request(url, { headers: { Cookie: header(session.cookies) } });
      mergeCookies(session, response.headers);
      doubaoDebug("qr.redirect", {
        session: sessionLabel(session),
        hop,
        status: response.status,
        host: new URL(url).hostname,
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) {
          await response.body?.cancel?.();
          throw sessionError("重定向缺少 Location");
        }
        await response.body?.cancel?.();
        url = assertAllowedUrl(new URL(location, url).toString());
        continue;
      }
      await response.body?.cancel?.();
      return response;
    }
    throw sessionError("重定向次数过多");
  }

  async function create() {
    cleanup();
    if (sessions.size >= MAX_SESSIONS) throw sessionError("扫码会话过多，请稍后再试", 429);
    const session = {
      id: nextId(),
      status: "waiting_scan",
      message: "",
      expiresAt: now() + TTL_MS,
      cookies: new Map(),
      csrfToken: "",
      qrToken: "",
      image: "",
      credentials: null,
      pollPromise: null,
    };
    sessions.set(session.id, session);
    doubaoDebug("qr.create.start", { session: sessionLabel(session), expiresAt: session.expiresAt });
    try {
      // Open the official login entry (it may redirect to /chat/); follow
      // same-host hops so the passport cookies are collected from the final page.
      const home = await followRedirects(session, LOGIN_ENTRY);
      if (!home.ok) throw sessionError(`获取首页失败 (${home.status})`);

      for (const name of ["passport_csrf_token", "passport_csrf_token_default"]) {
        const value = session.cookies.get(name);
        if (value) {
          session.csrfToken = value;
          break;
        }
      }
      if (!session.csrfToken) {
        const csrfJson = await fetchJson(session, QR_ENDPOINTS.csrf(PASSPORT_AID));
        session.csrfToken = csrfJson?.data?.passport_csrf_token || session.cookies.get("passport_csrf_token") || "";
      }

      const qrJson = await fetchJson(session, QR_ENDPOINTS.qrcode(PASSPORT_AID), {
        "x-tt-passport-csrf-token": session.csrfToken,
      });
      const qrData = qrJson?.data || {};
      const errorCode = qrData.error_code ?? qrJson?.error_code ?? -1;
      doubaoDebug("qr.create.qrcode", {
        session: sessionLabel(session),
        message: qrJson?.message,
        errorCode,
        hasToken: Boolean(qrData.token),
        hasQrcode: Boolean(qrData.qrcode),
        hasQrcodeUrl: Boolean(qrData.qrcode_url),
        hasCsrf: Boolean(session.csrfToken),
      });
      if (errorCode !== 0 || qrJson?.message !== "success") throw sessionError("获取二维码失败");
      session.qrToken = qrData.token || "";
      if (!session.qrToken) throw sessionError("二维码响应缺少 token");
      let png = readPng(qrData.qrcode || "");
      if (!png && qrData.qrcode_url) {
        const imageUrl = assertAllowedUrl(qrData.qrcode_url);
        const response = await request(imageUrl);
        png = await readQrcodePng(response);
      }
      if (!png) throw sessionError("二维码响应缺少图片");
      session.image = `data:image/png;base64,${png.toString("base64")}`;
      doubaoDebug("qr.create.ok", {
        session: sessionLabel(session),
        cookieCount: session.cookies.size,
        qrBytes: png.length,
      });
      return publicState(session);
    } catch (error) {
      doubaoError("qr.create.fail", error, { session: sessionLabel(session) });
      sessions.delete(session.id);
      throw error;
    }
  }

  function completedPollState(session) {
    return { ...publicState(session), connection: session.connection || null };
  }

  async function pollSession(session) {
    if (now() >= session.expiresAt) {
      session.status = "expired";
      session.message = "二维码已过期";
      delete session.credentials;
      traceStatus(session, "expired");
      return publicState(session);
    }
    if (session.status === "confirmed") return { ...publicState(session), credentials: session.credentials };
    if (session.status === "completed") return completedPollState(session);
    if (session.status === "error" || session.status === "expired") {
      return publicState(session);
    }

    let json;
    try {
      const response = await request(QR_ENDPOINTS.check(session.qrToken, PASSPORT_AID), {
        headers: { Cookie: header(session.cookies), "x-tt-passport-csrf-token": session.csrfToken },
      });
      mergeCookies(session, response.headers);
      if (!response.ok) {
        await response.body?.cancel?.();
        throw sessionError(`请求失败 (${response.status})`);
      }
      json = await response.json();
    } catch (error) {
      doubaoError("qr.poll.network_fail", error, { session: sessionLabel(session) });
      return publicState(session); // keep prior status on network/JSON failure
    }

    const data = json?.data || {};
    const errorCode = data.error_code ?? json?.error_code ?? -1;
    if (errorCode !== 0 || json?.message !== "success") {
      const description = String(data.description || "");
      const key = `${errorCode}:${description}`;
      if (session.lastPollError !== key) {
        session.lastPollError = key;
        doubaoDebug("qr.poll.upstream_error", {
          session: sessionLabel(session),
          errorCode,
          message: json?.message || undefined,
          description: description || undefined,
        });
      }
      const desc = description.toLowerCase();
      if (desc.includes("expired") || desc.includes("过期")) {
        session.status = "expired";
        session.message = "二维码已过期";
        traceStatus(session, "expired");
      } else if (description) {
        // Doubao's risk control rejects confirmations from non-official clients
        // (e.g. 2046 为保证账号安全，暂不支持此操作); stop polling and say so.
        session.status = "error";
        session.message = `扫码登录被豆包拒绝:${description}，请改用 Cookie 导入`;
        traceStatus(session, "error");
      }
      return publicState(session);
    }
    session.lastPollError = "";

    const status = data.status || "";
    if (status === "new") {
      session.status = "waiting_scan";
      session.message = "等待扫码";
    } else if (status === "scanned") {
      session.status = "scanned";
      session.message = "已扫码，请在手机上确认";
    } else if (status === "expired") {
      session.status = "expired";
      session.message = "二维码已过期";
    } else if (status === "confirmed") {
      try {
        const redirectUrl = assertAllowedUrl(data.redirect_url || QR_ENDPOINTS.chat);
        await followRedirects(session, redirectUrl);
        if (session.status === "completed") return completedPollState(session);
        if (!session.cookies.get("sessionid")) throw sessionError("登录回调后未获得 sessionid");
        session.credentials = { cookie: header(session.cookies), device: createDoubaoDeviceParams() };
        session.status = "confirmed";
        session.message = "登录成功";
        traceConfirmed(session);
        traceStatus(session, "confirmed");
        return { ...publicState(session), credentials: session.credentials };
      } catch (error) {
        if (session.status === "completed") return completedPollState(session);
        session.status = "error";
        session.message = error.message || "登录失败";
        doubaoError("qr.poll.confirm_fail", error, {
          session: sessionLabel(session),
          status: session.status,
        });
        return publicState(session);
      }
    }
    traceStatus(session, status);
    return publicState(session);
  }

  function poll(sessionId) {
    let session;
    try {
      session = requireSession(sessionId);
    } catch (error) {
      doubaoError("qr.poll.missing", error, { session: String(sessionId || "").slice(0, 8) });
      return Promise.reject(error);
    }
    if (session.pollPromise) return session.pollPromise;
    const promise = pollSession(session).finally(() => {
      if (session.pollPromise === promise) session.pollPromise = null;
    });
    session.pollPromise = promise;
    return promise;
  }

  async function complete(sessionId, connection) {
    const session = requireSession(sessionId);
    delete session.cookies;
    delete session.csrfToken;
    delete session.qrToken;
    session.credentials = null;
    session.image = "";
    session.status = "completed";
    session.message = "登录成功";
    // Keep only the already-sanitized connection so a repeated poll can replay
    // the success result instead of triggering a second account creation.
    session.connection = connection && typeof connection === "object" ? connection : null;
    doubaoDebug("qr.complete", {
      session: sessionLabel(session),
      connectionId: session.connection?.id,
    });
    return {
      sessionId: session.id,
      status: session.status,
      message: session.message,
      expiresAt: session.expiresAt,
      connection: session.connection,
    };
  }

  return {
    async create() { return create(); },
    poll,
    async complete(sessionId, connection) { return complete(sessionId, connection); },
    cancel(sessionId) {
      doubaoDebug("qr.cancel", { session: String(sessionId || "").slice(0, 8) });
      sessions.delete(sessionId);
      return true;
    },
    close() { if (timer) clearInterval(timer); sessions.clear(); },
  };
}

// 每个 route.js 在 Next.js 中独立打包，模块级变量不跨 bundle 共享。
// 用 globalThis 上的 Symbol 键保存进程级单例，start/poll/cookie/session 四个路由共用同一 Map。
const STORE_KEY = Symbol.for("9router.doubao.qrLoginStore");

export function getQrLoginStore() {
  if (!globalThis[STORE_KEY]) globalThis[STORE_KEY] = createQrLoginStore();
  return globalThis[STORE_KEY];
}
