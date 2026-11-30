import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

function rowToCombo(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    models: parseJson(row.models, []),
    // 0 means auto: the window follows the largest member model.
    contextWindow: Number(row.contextWindow) || 0,
    dailyCostLimit: Number(row.dailyCostLimit) || 0,
    costSpent: Number(row.costSpent) || 0,
    costDay: row.costDay || "",
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function getCombos() {
  const db = await getAdapter();
  const rows = db.all(`SELECT * FROM combos ORDER BY createdAt ASC`);
  return rows.map(rowToCombo);
}

export async function getComboById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM combos WHERE id = ?`, [id]);
  return rowToCombo(row);
}

export async function getComboByName(name) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM combos WHERE name = ?`, [name]);
  return rowToCombo(row);
}

export async function createCombo(data) {
  const db = await getAdapter();
  const now = new Date().toISOString();
  const combo = {
    id: uuidv4(),
    name: data.name,
    kind: data.kind || null,
    models: data.models || [],
    contextWindow: Number(data.contextWindow) || 0,
    dailyCostLimit: Number(data.dailyCostLimit) || 0,
    costSpent: Number(data.costSpent) || 0,
    costDay: data.costDay || "",
    createdAt: now,
    updatedAt: now,
  };
  db.run(
    `INSERT INTO combos(id, name, kind, models, contextWindow, dailyCostLimit, costSpent, costDay, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [combo.id, combo.name, combo.kind, stringifyJson(combo.models), combo.contextWindow, combo.dailyCostLimit, combo.costSpent, combo.costDay, combo.createdAt, combo.updatedAt]
  );
  return combo;
}

export async function updateCombo(id, data) {
  const db = await getAdapter();
  let result = null;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM combos WHERE id = ?`, [id]);
    if (!row) return;
    const merged = { ...rowToCombo(row), ...data, updatedAt: new Date().toISOString() };
    db.run(
      `UPDATE combos SET name = ?, kind = ?, models = ?, contextWindow = ?, dailyCostLimit = ?, updatedAt = ? WHERE id = ?`,
      [
        merged.name,
        merged.kind,
        stringifyJson(merged.models || []),
        Number(merged.contextWindow) || 0,
        Number(merged.dailyCostLimit) || 0,
        merged.updatedAt,
        id,
      ]
    );
    result = merged;
  });
  return result;
}

export async function deleteCombo(id) {
  const db = await getAdapter();
  const res = db.run(`DELETE FROM combos WHERE id = ?`, [id]);
  return (res?.changes ?? 0) > 0;
}

// Spend state for one combo by name, used by the routing gate before fan-out.
// Returns null when the name is not a combo so callers can skip the check.
export async function getComboCostState(name) {
  const db = await getAdapter();
  const row = db.get(`SELECT dailyCostLimit, costSpent, costDay FROM combos WHERE name = ?`, [name]);
  if (!row) return null;
  const today = new Date().toISOString().slice(0, 10);
  return {
    dailyCostLimit: Number(row.dailyCostLimit) || 0,
    spent: row.costDay === today ? Number(row.costSpent) || 0 : 0,
  };
}
