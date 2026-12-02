import { SignJWT, jwtVerify } from "jose";
import bcrypt from "bcryptjs";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DATA_DIR } from "@/lib/dataDir";
import { getSettings } from "@/lib/localDb";

const DEFAULT_PASSWORD = "123456";
const SESSION_MAX_AGE_SEC = 24 * 60 * 60;

let cachedSecret = null;

async function getJwtSecret() {
  if (cachedSecret) return cachedSecret;

  let secret = process.env.JWT_SECRET || "";
  const isWorkers = typeof WebSocketPair !== "undefined";
  if (isWorkers && !secret) {
    try {
      const { getCloudflareContext } = await import("@opennextjs/cloudflare");
      const context = getCloudflareContext();
      secret = context?.env?.JWT_SECRET || "";
    } catch {}
  }

  if (!secret && !isWorkers) {
    const file = path.join(DATA_DIR, "jwt-secret");
    try {
      secret = fs.readFileSync(file, "utf8").trim();
    } catch {}
    if (!secret) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      secret = crypto.randomBytes(32).toString("hex");
      fs.writeFileSync(file, secret, { mode: 0o600 });
    }
  }

  if (!secret) {
    throw new Error("[AUTH] Set the JWT_SECRET Cloudflare Worker secret before using dashboard authentication.");
  }
  cachedSecret = new TextEncoder().encode(secret);
  return cachedSecret;
}

export function shouldUseSecureCookie(request) {
  const forceSecureCookie = process.env.AUTH_COOKIE_SECURE === "true";
  const forwardedProto = request?.headers?.get?.("x-forwarded-proto");
  const isHttpsRequest = forwardedProto === "https";
  return forceSecureCookie || isHttpsRequest;
}

export async function createDashboardAuthToken(claims = {}) {
  return new SignJWT({ authenticated: true, ...claims })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("24h")
    .sign(await getJwtSecret());
}

export async function verifyDashboardAuthToken(token) {
  if (!token) return false;
  try {
    await jwtVerify(token, await getJwtSecret());
    return true;
  } catch {
    return false;
  }
}

export async function getDashboardAuthSession(token) {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, await getJwtSecret());
    return payload;
  } catch {
    return null;
  }
}

export async function setDashboardAuthCookie(cookieStore, request, claims = {}) {
  const token = await createDashboardAuthToken(claims);
  cookieStore.set("auth_token", token, {
    httpOnly: true,
    secure: shouldUseSecureCookie(request),
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_MAX_AGE_SEC,
  });
}

export function clearDashboardAuthCookie(cookieStore) {
  cookieStore.delete("auth_token");
}

async function resolveInitialPassword() {
  let configured = process.env.INITIAL_PASSWORD || "";
  const isWorkers = typeof WebSocketPair !== "undefined";
  if (isWorkers && !configured) {
    try {
      const { getCloudflareContext } = await import("@opennextjs/cloudflare");
      configured = getCloudflareContext()?.env?.INITIAL_PASSWORD || "";
    } catch {}
  }
  return {
    password: configured || (isWorkers ? "" : DEFAULT_PASSWORD),
    configured: Boolean(configured),
  };
}

export async function hasInitialPasswordConfigured() {
  return (await resolveInitialPassword()).configured;
}

// Verify the current dashboard password (re-auth for sensitive actions).
export async function verifyDashboardPassword(password) {
  if (typeof password !== "string" || !password) return false;
  const settings = await getSettings();
  const storedHash = settings?.password;
  if (storedHash) return bcrypt.compare(password, storedHash);
  const initial = await resolveInitialPassword();
  if (!initial.password) {
    console.error("[AUTH] Set INITIAL_PASSWORD as a Cloudflare Worker secret before enabling dashboard login.");
    return false;
  }
  return password === initial.password;
}
