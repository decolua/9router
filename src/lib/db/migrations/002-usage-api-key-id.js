// Stop storing client API keys in usage data. usageHistory gets apiKeyId (apiKeys.id);
// the raw apiKey column is rewritten to a masked label (kept only so rows of deleted
// keys still group and display); usageDaily's byApiKey buckets are rewritten the same way.
// Idempotent: reruns find only masked labels and change nothing.
import { lookupKeyRef, scrubDayApiKeys } from "../helpers/apiKeyRef.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

export default {
  version: 2,
  name: "usage-api-key-id",
  up(db) {
    // A stamped DB may predate these tables; the additive sync creates them with the new shape.
    const has = (t) => !!db.get(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`, [t]);

    if (has("usageHistory")) {
      const cols = db.all(`PRAGMA table_info(usageHistory)`).map((c) => c.name);
      if (!cols.includes("apiKeyId")) db.exec(`ALTER TABLE usageHistory ADD COLUMN apiKeyId TEXT`);

      // One UPDATE per distinct key (a handful), via the old (apiKey, timestamp) index.
      for (const { apiKey } of db.all(`SELECT DISTINCT apiKey FROM usageHistory WHERE apiKey IS NOT NULL`)) {
        const { id, label } = lookupKeyRef(db, apiKey);
        if (id || label !== apiKey) {
          db.run(`UPDATE usageHistory SET apiKeyId = ?, apiKey = ? WHERE apiKey = ?`, [id, label, apiKey]);
        }
      }
      db.exec(`DROP INDEX IF EXISTS idx_uh_key_ts`);
      // Created here, not in TABLES: 001 replays TABLES on unstamped DBs whose table lacks the column.
      db.exec(`CREATE INDEX IF NOT EXISTS idx_uh_keyid_ts ON usageHistory(apiKeyId, timestamp)`);
    }

    if (has("usageDaily")) {
      for (const row of db.all(`SELECT dateKey, data FROM usageDaily`)) {
        const day = parseJson(row.data, {});
        if (scrubDayApiKeys(db, day)) db.run(`UPDATE usageDaily SET data = ? WHERE dateKey = ?`, [stringifyJson(day), row.dateKey]);
      }
    }
  },
};
