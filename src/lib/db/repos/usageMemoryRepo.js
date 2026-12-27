// Automatic provider/model memory ledger for the 9Router usage universe.
// Every recorded request upserts a row here so the outer orbit reflects what
// the instance has actually used, without any operator action or toggling.
import { getAdapter } from "../driver.js";

const MAX_MEMORY_ROWS = 120;

let ready = false;

export async function ensureUsageMemoryTable() {
  if (ready) return;
  const db = await getAdapter();
  db.run(`CREATE TABLE IF NOT EXISTS providerMemory (
    key TEXT PRIMARY KEY,
    provider TEXT,
    model TEXT,
    requests INTEGER NOT NULL DEFAULT 1,
    lastSeen TEXT,
    createdAt TEXT
  )`);
  ready = true;
}

export function memoryKey(provider, model) {
  return `${String(provider || "unknown").toLowerCase()}::${String(model || "unknown").toLowerCase()}`;
}

export async function recordUsageMemory({ provider, model, timestamp }) {
  if (!provider && !model) return;
  try {
    await ensureUsageMemoryTable();
    const db = await getAdapter();
    const key = memoryKey(provider, model);
    const ts = timestamp || new Date().toISOString();
    db.run(
      `INSERT INTO providerMemory(key, provider, model, requests, lastSeen, createdAt)
       VALUES(?, ?, ?, 1, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         requests = requests + 1,
         lastSeen = CASE WHEN excluded.lastSeen >= lastSeen THEN excluded.lastSeen ELSE lastSeen END`,
      [key, String(provider || "unknown"), String(model || "unknown"), ts, ts]
    );
  } catch {
    // Memory collection is observational; a write failure never breaks a request.
  }
}

export async function backfillUsageMemory() {
  await ensureUsageMemoryTable();
  const db = await getAdapter();
  const existing = db.all(`SELECT COUNT(*) as count FROM providerMemory`)?.[0]?.count || 0;
  if (existing > 0) return;
  const rows = db.all(
    `SELECT provider, model, COUNT(*) as requests, MAX(timestamp) as lastSeen, MIN(timestamp) as createdAt
     FROM usageHistory
     WHERE provider IS NOT NULL OR model IS NOT NULL
     GROUP BY provider, model
     ORDER BY lastSeen DESC
     LIMIT ?`,
    [MAX_MEMORY_ROWS]
  ) || [];
  for (const r of rows) {
    const key = memoryKey(r.provider, r.model);
    db.run(
      `INSERT OR IGNORE INTO providerMemory(key, provider, model, requests, lastSeen, createdAt)
       VALUES(?, ?, ?, ?, ?, ?)`,
      [key, String(r.provider || "unknown"), String(r.model || "unknown"), Number(r.requests) || 1, r.lastSeen, r.createdAt || r.lastSeen]
    );
  }
}

export async function listUsageMemory(limit = MAX_MEMORY_ROWS) {
  await ensureUsageMemoryTable();
  const db = await getAdapter();
  const rows = db.all(
    `SELECT key, provider, model, requests, lastSeen, createdAt
     FROM providerMemory
     ORDER BY lastSeen DESC, requests DESC
     LIMIT ?`,
    [Math.min(200, Math.max(1, Number(limit) || MAX_MEMORY_ROWS))]
  ) || [];
  return rows.map((r) => ({
    key: r.key,
    provider: r.provider || "unknown",
    model: r.model || "unknown",
    requests: Number(r.requests) || 1,
    lastSeen: r.lastSeen || null,
    createdAt: r.createdAt || null,
  }));
}
