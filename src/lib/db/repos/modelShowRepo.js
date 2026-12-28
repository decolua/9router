import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";

// Curated "model_show" catalog. Only identifiers & display metadata live here —
// never credentials. Source of truth for the public landing and GET /v1/models.

export const MODEL_SHOW_SOURCE_TYPES = ["provider", "media-provider", "combo"];
export const MODEL_SHOW_CATEGORIES = [
  "llm", "embedding", "image", "tts", "stt", "imageToText", "video", "combo", "other",
];

function rowToEntry(row) {
  if (!row) return null;
  return {
    id: row.id,
    modelId: row.modelId,
    displayName: row.displayName || row.modelId,
    sourceType: row.sourceType,
    category: row.category,
    providerAlias: row.providerAlias || null,
    description: row.description || "",
    isActive: row.isActive !== 0,
    sortOrder: Number(row.sortOrder) || 0,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function clean(input = {}) {
  const modelId = String(input.modelId || "").trim();
  if (!modelId) throw new Error("modelId is required");
  if (modelId.length > 200) throw new Error("modelId too long");
  const sourceType = MODEL_SHOW_SOURCE_TYPES.includes(input.sourceType) ? input.sourceType : "provider";
  const category = MODEL_SHOW_CATEGORIES.includes(input.category) ? input.category : "llm";
  const slash = modelId.indexOf("/");
  return {
    modelId,
    displayName: String(input.displayName || "").trim().slice(0, 120) || null,
    sourceType,
    category,
    providerAlias: String(input.providerAlias || (slash > 0 ? modelId.slice(0, slash) : "")).trim().slice(0, 80) || null,
    description: String(input.description || "").trim().slice(0, 300) || null,
    isActive: input.isActive === false ? 0 : 1,
    sortOrder: Number.isFinite(Number(input.sortOrder)) ? Math.trunc(Number(input.sortOrder)) : 0,
  };
}

export async function listModelShow({ activeOnly = false } = {}) {
  const db = await getAdapter();
  const rows = db.all(
    `SELECT * FROM model_show ${activeOnly ? "WHERE isActive = 1" : ""} ORDER BY sortOrder ASC, category ASC, modelId ASC`
  );
  return rows.map(rowToEntry);
}

export async function getModelShowById(id) {
  const db = await getAdapter();
  return rowToEntry(db.get(`SELECT * FROM model_show WHERE id = ?`, [id]));
}

/** Insert many entries; existing modelId is left untouched (idempotent). Returns {added, skipped}. */
export async function addModelShowEntries(entries) {
  const db = await getAdapter();
  const now = new Date().toISOString();
  let added = 0;
  let skipped = 0;
  db.transaction(() => {
    const maxRow = db.get(`SELECT COALESCE(MAX(sortOrder), 0) AS m FROM model_show`);
    let order = Number(maxRow?.m) || 0;
    for (const raw of entries) {
      const e = clean(raw);
      const exists = db.get(`SELECT id FROM model_show WHERE modelId = ?`, [e.modelId]);
      if (exists) { skipped++; continue; }
      order += 10;
      db.run(
        `INSERT INTO model_show(id, modelId, displayName, sourceType, category, providerAlias, description, isActive, sortOrder, createdAt, updatedAt)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [uuidv4(), e.modelId, e.displayName, e.sourceType, e.category, e.providerAlias, e.description, e.isActive, raw.sortOrder === undefined ? order : e.sortOrder, now, now]
      );
      added++;
    }
  });
  return { added, skipped };
}

export async function updateModelShow(id, patch = {}) {
  const db = await getAdapter();
  let result = null;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM model_show WHERE id = ?`, [id]);
    if (!row) return;
    const cur = rowToEntry(row);
    const merged = clean({ ...cur, ...patch, modelId: cur.modelId });
    db.run(
      `UPDATE model_show SET displayName = ?, category = ?, description = ?, isActive = ?, sortOrder = ?, updatedAt = ? WHERE id = ?`,
      [merged.displayName, merged.category, merged.description, merged.isActive, merged.sortOrder, new Date().toISOString(), id]
    );
    result = rowToEntry(db.get(`SELECT * FROM model_show WHERE id = ?`, [id]));
  });
  return result;
}

export async function deleteModelShow(id) {
  const db = await getAdapter();
  const res = db.run(`DELETE FROM model_show WHERE id = ?`, [id]);
  return (res?.changes ?? 0) > 0;
}
