// Abuse repository: IP bans plus the event trail that justifies them.
//
// Kept separate from securityEvents (which is the human review log) so a ban
// check on every request is a single indexed lookup, not a scan of the log.
import { getAdapter } from "../driver.js";

const DEFAULT_BAN_MS = 60 * 60 * 1000;

function ensureTables(db) {
  db.run(`
    CREATE TABLE IF NOT EXISTS ipBans (
      ip TEXT PRIMARY KEY,
      reason TEXT,
      bannedBy TEXT,
      createdAt INTEGER NOT NULL,
      expiresAt INTEGER,
      strikes INTEGER DEFAULT 1
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS abuseEvents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ip TEXT,
      type TEXT NOT NULL,
      severity TEXT DEFAULT 'info',
      path TEXT,
      status INTEGER,
      detail TEXT,
      createdAt INTEGER NOT NULL
    )
  `);
  db.run("CREATE INDEX IF NOT EXISTS idx_abuse_ip ON abuseEvents(ip)");
  db.run("CREATE INDEX IF NOT EXISTS idx_abuse_created ON abuseEvents(createdAt DESC)");
}

export async function recordAbuseEvent({ ip, type = "unknown", severity = "info", path = null, status = null, detail = null } = {}) {
  try {
    const db = await getAdapter();
    ensureTables(db);
    db.run(
      "INSERT INTO abuseEvents(ip, type, severity, path, status, detail, createdAt) VALUES(?,?,?,?,?,?,?)",
      [ip || null, String(type).slice(0, 60), severity, path, status, detail ? String(detail).slice(0, 500) : null, Date.now()]
    );
  } catch {
    // telemetry must never break a request
  }
}

export async function listAbuseEvents(limit = 100) {
  const db = await getAdapter();
  ensureTables(db);
  const capped = Math.min(Math.max(Number(limit) || 100, 1), 1000);
  return db.all("SELECT * FROM abuseEvents ORDER BY createdAt DESC LIMIT ?", [capped]);
}

export async function banIp({ ip, reason = "manual", durationMs = DEFAULT_BAN_MS, bannedBy = "operator" } = {}) {
  if (!ip) throw new Error("ip is required");
  const db = await getAdapter();
  ensureTables(db);
  const now = Date.now();
  const expiresAt = durationMs > 0 ? now + durationMs : null;
  db.run(
    `INSERT INTO ipBans(ip, reason, bannedBy, createdAt, expiresAt, strikes) VALUES(?,?,?,?,?,1)
     ON CONFLICT(ip) DO UPDATE SET reason=excluded.reason, bannedBy=excluded.bannedBy, expiresAt=excluded.expiresAt, strikes=ipBans.strikes+1`,
    [ip, String(reason).slice(0, 200), bannedBy, now, expiresAt]
  );
  await recordAbuseEvent({ ip, type: "ip.ban", severity: "warn", detail: reason });
  return { ip, reason, expiresAt };
}

export async function unbanIp(ip) {
  const db = await getAdapter();
  ensureTables(db);
  db.run("DELETE FROM ipBans WHERE ip = ?", [ip]);
  await recordAbuseEvent({ ip, type: "ip.unban", severity: "info" });
  return { ip, unbanned: true };
}

export async function isIpBanned(ip) {
  if (!ip) return false;
  const db = await getAdapter();
  ensureTables(db);
  const row = db.get("SELECT * FROM ipBans WHERE ip = ?", [ip]);
  if (!row) return false;
  if (row.expiresAt && row.expiresAt <= Date.now()) {
    db.run("DELETE FROM ipBans WHERE ip = ?", [ip]);
    return false;
  }
  return true;
}

export async function listIpBans() {
  const db = await getAdapter();
  ensureTables(db);
  const now = Date.now();
  db.run("DELETE FROM ipBans WHERE expiresAt IS NOT NULL AND expiresAt <= ?", [now]);
  const rows = db.all("SELECT * FROM ipBans ORDER BY createdAt DESC", []);
  return rows.map((r) => ({ ...r, remainingMs: r.expiresAt ? Math.max(0, r.expiresAt - now) : null }));
}

export default { recordAbuseEvent, listAbuseEvents, banIp, unbanIp, isIpBanned, listIpBans };
