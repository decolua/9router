import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

// 模型定时开关：per-provider 的一组时间窗口规则，存 kv scope。
// 结构：{ [providerAlias]: ScheduleRule[] }
const SCOPE = "modelSchedules";

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function normalizeRule(data) {
  const modelIds = Array.isArray(data.modelIds)
    ? [...new Set(data.modelIds.filter((m) => typeof m === "string" && m))]
    : [];
  const days = Array.isArray(data.days)
    ? [...new Set(data.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))]
    : [];
  const start = TIME_RE.test(data.start) ? data.start : null;
  const end = TIME_RE.test(data.end) ? data.end : null;
  const note = typeof data.note === "string" ? data.note.slice(0, 500) : "";
  return {
    id: data.id || uuidv4(),
    modelIds,
    days,
    start,
    end,
    enabled: data.enabled !== false,
    note,
  };
}

function readProvider(db, alias) {
  const row = db.get(`SELECT value FROM kv WHERE scope = ? AND key = ?`, [SCOPE, alias]);
  const list = row ? parseJson(row.value, []) : [];
  return Array.isArray(list) ? list.map(normalizeRule) : [];
}

function writeProvider(db, alias, list) {
  if (!Array.isArray(list) || list.length === 0) {
    db.run(`DELETE FROM kv WHERE scope = ? AND key = ?`, [SCOPE, alias]);
    return;
  }
  db.run(
    `INSERT INTO kv(scope, key, value) VALUES(?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
    [SCOPE, alias, stringifyJson(list)],
  );
}

export async function getModelSchedules() {
  const db = await getAdapter();
  const rows = db.all(`SELECT key, value FROM kv WHERE scope = ?`, [SCOPE]);
  const out = {};
  for (const r of rows) {
    const list = parseJson(r.value, []);
    if (Array.isArray(list)) out[r.key] = list.map(normalizeRule);
  }
  return out;
}

export async function getModelSchedulesByProvider(providerAlias) {
  const db = await getAdapter();
  return readProvider(db, providerAlias);
}

export async function createModelSchedule(providerAlias, data) {
  if (!providerAlias || !data || typeof data !== "object") return null;
  const db = await getAdapter();
  let created = null;
  db.transaction(() => {
    const current = readProvider(db, providerAlias);
    const rule = normalizeRule({ ...data, id: uuidv4() });
    writeProvider(db, providerAlias, [...current, rule]);
    created = rule;
  });
  return created;
}

export async function updateModelSchedule(providerAlias, id, patch) {
  if (!providerAlias || !id) return null;
  const db = await getAdapter();
  let updated = null;
  db.transaction(() => {
    const current = readProvider(db, providerAlias);
    const idx = current.findIndex((r) => r.id === id);
    if (idx === -1) return;
    const merged = normalizeRule({ ...current[idx], ...patch, id: current[idx].id });
    const next = current.map((r, i) => (i === idx ? merged : r));
    writeProvider(db, providerAlias, next);
    updated = merged;
  });
  return updated;
}

export async function deleteModelSchedule(providerAlias, id) {
  if (!providerAlias || !id) return false;
  const db = await getAdapter();
  let ok = false;
  db.transaction(() => {
    const current = readProvider(db, providerAlias);
    const next = current.filter((r) => r.id !== id);
    if (next.length === current.length) return;
    writeProvider(db, providerAlias, next);
    ok = true;
  });
  return ok;
}

/** 全量替换某 provider 的规则（UI 保存整组时用；写入即归一化校验） */
export async function replaceModelSchedules(providerAlias, rules) {
  if (!providerAlias || !Array.isArray(rules)) return [];
  const db = await getAdapter();
  let next = [];
  db.transaction(() => {
    next = rules.map(normalizeRule);
    writeProvider(db, providerAlias, next);
  });
  return next;
}
