import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const PRUNE_EVERY_MS = 60 * 60 * 1000;
let lastPruneAt = 0;

// delivery: "sent" | "failed: <why>" | "no-webhook". Never throws.
export async function recordAlertEvent({ event, message, data = null, delivery }) {
  try {
    const db = await getAdapter();
    const now = Date.now();
    db.run(
      `INSERT INTO alertEvents(event, message, data, delivery, createdAt) VALUES(?, ?, ?, ?, ?)`,
      [event, message, data ? stringifyJson(data) : null, delivery, new Date(now).toISOString()],
    );
    if (now - lastPruneAt > PRUNE_EVERY_MS) {
      lastPruneAt = now;
      db.run(`DELETE FROM alertEvents WHERE createdAt < ?`, [new Date(now - RETENTION_MS).toISOString()]);
    }
  } catch (e) {
    console.warn("[AlertEvents] record failed:", e.message);
  }
}

export async function getAlertEvents({ event = null, limit = 200 } = {}) {
  const db = await getAdapter();
  const params = [];
  let where = "";
  if (event) { where = " WHERE event = ?"; params.push(event); }
  params.push(Math.min(Math.max(parseInt(limit, 10) || 200, 1), 1000));
  return db.all(`SELECT * FROM alertEvents${where} ORDER BY createdAt DESC LIMIT ?`, params)
    .map((r) => ({ ...r, data: parseJson(r.data, null) }));
}
