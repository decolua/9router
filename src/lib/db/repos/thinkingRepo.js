import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../../dataDir.js";
import { getAdapterSync } from "../driver.js";
import { THINKING_LIMITS } from "../../../../open-sse/config/runtimeConfig.js";

const {
  ttlMs: TTL_MS, cleanupMs: CLEANUP_MS, maxRows: MAX_ROWS, maxBytes: MAX_BYTES,
  maxSqlJsBytes: MAX_SQLJS_BYTES, entryBytes: MAX_ITEM_BYTES,
} = THINKING_LIMITS;
const ALGORITHM = "aes-256-gcm";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_FILE = path.join(DATA_DIR, "auth", "thinking-cache.key");
let secret;
let warned = false;

// Only the installation key stays in memory; never put it in SQLite or exported settings.
function keyMaterial() {
  if (secret) return secret;
  fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(KEY_FILE)) {
    try {
      fs.writeFileSync(KEY_FILE, randomBytes(KEY_BYTES), { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  const key = fs.readFileSync(KEY_FILE);
  if (key.length !== KEY_BYTES) throw new Error("Invalid local cache key");
  secret = key;
  return key;
}

function cacheKey(kind, id) {
  return createHash("sha256").update(JSON.stringify([kind, id])).digest("hex");
}

function warnUnavailable() {
  if (warned) return;
  warned = true;
  console.warn("[THINKING] Local replay storage unavailable; skipping cached thinking");
}

export function readThinking(kind, id) {
  if (!id) return null;
  try {
    const key = cacheKey(kind, id);
    const row = getAdapterSync().get(
      "SELECT payload, expiresAt FROM thinkingCache WHERE key = ? AND expiresAt > ? AND sizeBytes <= ?",
      [key, Date.now(), MAX_ITEM_BYTES]
    );
    if (!row) return null;
    const data = Buffer.from(row.payload, "base64");
    const decipher = createDecipheriv(ALGORITHM, keyMaterial(), data.subarray(0, IV_BYTES));
    decipher.setAAD(Buffer.from(`${key}:${row.expiresAt}`));
    decipher.setAuthTag(data.subarray(-TAG_BYTES));
    const plaintext = Buffer.concat([decipher.update(data.subarray(IV_BYTES, -TAG_BYTES)), decipher.final()]);
    return JSON.parse(plaintext.toString("utf8"));
  } catch {
    warnUnavailable();
    return null;
  }
}

function prune(db, now) {
  db.run("DELETE FROM thinkingCache WHERE expiresAt <= ?", [now]);
  const limit = db.driver === "sql.js" ? MAX_SQLJS_BYTES : MAX_BYTES;
  const usage = db.get("SELECT COUNT(*) AS n, SUM(sizeBytes) AS bytes FROM thinkingCache");
  if (usage.n <= MAX_ROWS && usage.bytes <= limit) return;
  db.run(`DELETE FROM thinkingCache WHERE rowid IN (
    SELECT id FROM (
      SELECT rowid AS id, ROW_NUMBER() OVER recent AS position, SUM(sizeBytes) OVER recent AS bytes
      FROM thinkingCache WINDOW recent AS (ORDER BY expiresAt DESC, rowid DESC)
    ) WHERE position > ? OR bytes > ?
  )`, [MAX_ROWS, limit]);
}

// One transaction per completed turn. Null deletes a previously stored entry.
export function writeThinking(changes) {
  if (!changes.length) return false;
  try {
    const db = getAdapterSync();
    const now = Date.now();
    const expiresAt = now + TTL_MS;
    db.transaction(() => {
      for (const { kind, id, value } of changes) {
        const key = cacheKey(kind, id);
        if (value === null) {
          db.run("DELETE FROM thinkingCache WHERE key = ?", [key]);
          continue;
        }
        const iv = randomBytes(IV_BYTES);
        const cipher = createCipheriv(ALGORITHM, keyMaterial(), iv);
        cipher.setAAD(Buffer.from(`${key}:${expiresAt}`));
        const payload = Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]).toString("base64");
        if (payload.length > MAX_ITEM_BYTES) throw new Error("Oversized thinking entry");
        db.run("INSERT OR REPLACE INTO thinkingCache(key, kind, expiresAt, sizeBytes, payload) VALUES(?, ?, ?, ?, ?)",
          [key, kind, expiresAt, payload.length, payload]);
      }
      prune(db, now);
    });
    return true;
  } catch {
    warnUnavailable();
    return false;
  }
}

// Do not open a DB or dirty an idle sql.js database just to check expiry.
setInterval(() => {
  try {
    const db = getAdapterSync();
    const now = Date.now();
    if (db.get("SELECT 1 FROM thinkingCache WHERE expiresAt <= ? LIMIT 1", [now])) prune(db, now);
  } catch {
    warnUnavailable();
  }
}, CLEANUP_MS).unref?.();
