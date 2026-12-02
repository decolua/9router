import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "./jsonCol.js";

export function makeKv(scope) {
  return {
    async get(key, fallback = null) {
      const db = await getAdapter();
      const row = await db.get(`SELECT value FROM kv WHERE scope = ? AND key = ?`, [scope, key]);
      return row ? parseJson(row.value, fallback) : fallback;
    },
    async getAll() {
      const db = await getAdapter();
      const rows = await db.all(`SELECT key, value FROM kv WHERE scope = ?`, [scope]);
      const out = {};
      for (const r of rows) out[r.key] = parseJson(r.value);
      return out;
    },
    async set(key, value) {
      const db = await getAdapter();
      await db.run(
        `INSERT INTO kv(scope, key, value) VALUES(?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
        [scope, key, stringifyJson(value)]
      );
    },
    async setMany(obj) {
      const db = await getAdapter();
      const entries = Object.entries(obj);
      if (typeof db.batch === "function") {
        await db.batch(entries.map(([key, value]) => ({
          sql: `INSERT INTO kv(scope, key, value) VALUES(?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
          params: [scope, key, stringifyJson(value)],
        })));
        return;
      }
      db.transaction(() => {
        for (const [key, value] of entries) {
          db.run(
            `INSERT INTO kv(scope, key, value) VALUES(?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
            [scope, key, stringifyJson(value)]
          );
        }
      });
    },
    async remove(key) {
      const db = await getAdapter();
      await db.run(`DELETE FROM kv WHERE scope = ? AND key = ?`, [scope, key]);
    },
    async clear() {
      const db = await getAdapter();
      await db.run(`DELETE FROM kv WHERE scope = ?`, [scope]);
    },
  };
}
