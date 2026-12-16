import { getAdapter } from "../driver.js";

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const PRUNE_EVERY_MS = 60 * 60 * 1000;
let lastPruneAt = 0;

// Append-only Cooldown log. Never throws: history must not break routing.
export async function recordCooldownEvent({ connectionId, provider = null, model = null, status = null, reason = null, source = null, durationMs = 0 }) {
  try {
    const db = await getAdapter();
    const now = Date.now();
    db.run(
      `INSERT INTO cooldownEvents(connectionId, provider, model, status, reason, source, durationMs, createdAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      [connectionId, provider, model, status, reason, source, Math.round(durationMs) || 0, new Date(now).toISOString()],
    );
    if (now - lastPruneAt > PRUNE_EVERY_MS) {
      lastPruneAt = now;
      db.run(`DELETE FROM cooldownEvents WHERE createdAt < ?`, [new Date(now - RETENTION_MS).toISOString()]);
    }
  } catch (e) {
    console.warn("[CooldownEvents] record failed:", e.message);
  }
}

export async function getCooldownEvents({ provider = null, connectionId = null, limit = 100 } = {}) {
  const db = await getAdapter();
  const where = [];
  const params = [];
  if (provider) { where.push("provider = ?"); params.push(provider); }
  if (connectionId) { where.push("connectionId = ?"); params.push(connectionId); }
  params.push(Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500));
  return db.all(
    `SELECT * FROM cooldownEvents${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY createdAt DESC LIMIT ?`,
    params,
  );
}
