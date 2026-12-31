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
const EXAMPLE_INITIAL_PASSWORD = "change-me";
const EXAMPLE_JWT_SECRET = "change-me-to-a-long-random-secret";
const JWT_SECRET_BYTES = 32;
const SESSION_MAX_AGE_SEC = 24 * 60 * 60;
const SESSION_ALGORITHM = "HS256";
const revokedSessions = makeExpiringKeys("dashboardRevokedSessions");

function configuredValue(value, example) {
  const trimmed = value?.trim();
  return trimmed && trimmed !== example ? value : null;
}

function loadJwtSecret() {
  const configured = configuredValue(process.env.JWT_SECRET, EXAMPLE_JWT_SECRET);
  if (configured) return configured;

  const file = path.join(DATA_DIR, "jwt-secret");
  if (!fs.existsSync(file)) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(file, crypto.randomBytes(JWT_SECRET_BYTES).toString("hex"), { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  const stored = configuredValue(fs.readFileSync(file, "utf8").trim(), EXAMPLE_JWT_SECRET);
  if (!stored) throw new Error("Invalid local dashboard signing key");
  return stored;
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

export async function checkDashboardPassword(password, storedHash) {
  if (typeof password !== "string" || !password) return { isValid: false, isDefault: false };
  if (storedHash) return { isValid: await bcrypt.compare(password, storedHash), isDefault: false };
  const initialPassword = configuredValue(process.env.INITIAL_PASSWORD, EXAMPLE_INITIAL_PASSWORD);
  return { isValid: password === (initialPassword ?? DEFAULT_PASSWORD), isDefault: !initialPassword };
}

// Verify the current dashboard password (re-auth for sensitive actions).
export async function verifyDashboardPassword(password) {
  if (typeof password !== "string" || !password) return false;
  const settings = await getSettings();
  const { isValid } = await checkDashboardPassword(password, settings?.password);
  return isValid;
}
