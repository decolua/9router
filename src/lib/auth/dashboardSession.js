import { SignJWT, jwtVerify } from "jose";
import bcrypt from "bcryptjs";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DATA_DIR } from "@/lib/dataDir";
import { getSettings } from "@/lib/localDb";
import { makeExpiringKeys } from "../db/helpers/kvStore.js";
import { getPasswordSessionVersion } from "../db/repos/settingsRepo.js";

const DEFAULT_PASSWORD = "123456";
const SESSION_MAX_AGE_SEC = 24 * 60 * 60;
const SESSION_ALGORITHM = "HS256";
const revokedSessions = makeExpiringKeys("dashboardRevokedSessions");

function loadJwtSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  const file = path.join(DATA_DIR, "jwt-secret");
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {}
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const generated = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(file, generated, { mode: 0o600 });
  return generated;
}

const SECRET = new TextEncoder().encode(loadJwtSecret());

export function shouldUseSecureCookie(request) {
  const forceSecureCookie = process.env.AUTH_COOKIE_SECURE === "true";
  const forwardedProto = request?.headers?.get?.("x-forwarded-proto");
  const isHttpsRequest = forwardedProto === "https";
  return forceSecureCookie || isHttpsRequest;
}

export function isPasswordSession(session) {
  return !!session && !session.oidc && !session.saml;
}

function sessionKey(token) {
  return crypto.createHash("sha256").update(token.slice(0, token.lastIndexOf("."))).digest("hex");
}

export async function createDashboardAuthToken(claims = {}, expectedHash) {
  const payload = { ...claims, authenticated: true };
  if (isPasswordSession(payload)) payload.passwordVersion = await getPasswordSessionVersion(expectedHash);
  return new SignJWT(payload)
    .setProtectedHeader({ alg: SESSION_ALGORITHM })
    .setJti(crypto.randomUUID())
    .setIssuedAt()
    .setExpirationTime(`${SESSION_MAX_AGE_SEC}s`)
    .sign(SECRET);
}

async function readSignedSession(token) {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, SECRET, { algorithms: [SESSION_ALGORITHM], requiredClaims: ["exp", "iat"] });
    return payload.authenticated === true && Number.isSafeInteger(payload.exp * 1000) ? payload : null;
  } catch {
    return null;
  }
}

export async function verifyDashboardAuthToken(token) {
  return !!(await getDashboardAuthSession(token));
}

export async function getDashboardAuthSession(token) {
  const session = await readSignedSession(token);
  if (!session) return null;
  try {
    if (await revokedSessions.get(sessionKey(token)) !== null) return null;
    if (isPasswordSession(session) && (session.passwordVersion ?? null) !== await getPasswordSessionVersion()) return null;
    return session;
  } catch {
    return null;
  }
}

export async function setDashboardAuthCookie(cookieStore, request, claims = {}, expectedHash) {
  const token = await createDashboardAuthToken(claims, expectedHash);
  cookieStore.set("auth_token", token, {
    httpOnly: true,
    secure: shouldUseSecureCookie(request),
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_MAX_AGE_SEC,
  });
}

export async function clearDashboardAuthCookie(cookieStore) {
  const token = cookieStore.get("auth_token")?.value;
  const session = await readSignedSession(token);
  if (session) await revokedSessions.addOnce(sessionKey(token), session.exp * 1000, { durable: true });
  cookieStore.delete("auth_token");
}

// Verify the current dashboard password (re-auth for sensitive actions).
export async function verifyDashboardPassword(password) {
  if (typeof password !== "string" || !password) return false;
  const settings = await getSettings();
  const storedHash = settings?.password;
  if (storedHash) return bcrypt.compare(password, storedHash);
  const initialPassword = process.env.INITIAL_PASSWORD || DEFAULT_PASSWORD;
  return password === initialPassword;
}
