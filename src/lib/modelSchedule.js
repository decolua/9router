// 模型定时开关核心逻辑（DB 读取为 async；窗口判定为纯函数，便于单测）。
// 规则语义：days 为空或含 7 天 = 每天生效；start/end 为 "HH:MM" 服务端本地时间；
// start > end 视为跨午夜（如 22:00–02:00）。

import { getAdapter } from "./db/driver.js";
import { getDisabledModels } from "./db/repos/disabledModelsRepo.js";
import { parseJson } from "./db/helpers/jsonCol.js";

const SCOPE = "modelSchedules";

/** "HH:MM" → 当日 0 时起的分钟数；非法输入返回 null */
export function toMinutes(hhmm) {
  if (typeof hhmm !== "string") return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/**
 * 判断某时刻是否落在规则窗口内（纯函数）。
 * @param {object} rule - { days?, start, end, enabled }
 * @param {Date} now
 */
export function isRuleActive(rule, now = new Date()) {
  if (!rule || rule.enabled === false) return false;
  const start = toMinutes(rule.start);
  const end = toMinutes(rule.end);
  if (start === null || end === null) return false;

  if (Array.isArray(rule.days) && rule.days.length > 0 && rule.days.length < 7) {
    if (!rule.days.includes(now.getDay())) return false;
  }

  const t = now.getHours() * 60 + now.getMinutes();
  // 跨午夜：start > end → 落在 [start, 24:00) 或 [00:00, end)
  if (start > end) return t >= start || t < end;
  return t >= start && t < end;
}

async function readRules() {
  const db = await getAdapter();
  const rows = db.all(`SELECT key, value FROM kv WHERE scope = ?`, [SCOPE]);
  const out = [];
  for (const r of rows) {
    const list = parseJson(r.value, []);
    if (!Array.isArray(list)) continue;
    for (const rule of list) out.push({ providerAlias: r.key, rule });
  }
  return out;
}

/** 当前时刻生效的规则（含所属 provider） */
export async function getActiveScheduleRules(now = new Date()) {
  const all = await readRules();
  return all.filter(({ rule }) => isRuleActive(rule, now));
}

/** 定时禁用集合 { [alias]: modelId[] }（仅当前时段生效的） */
export async function getScheduledDisabledModels(now = new Date()) {
  const byProvider = {};
  for (const { providerAlias, rule } of await getActiveScheduleRules(now)) {
    const ids = Array.isArray(rule.modelIds) ? rule.modelIds : [];
    if (ids.length === 0) continue;
    const set = byProvider[providerAlias] || (byProvider[providerAlias] = new Set());
    for (const id of ids) set.add(id);
  }
  return Object.fromEntries(Object.entries(byProvider).map(([k, v]) => [k, [...v]]));
}

/**
 * 生效禁用集合 = 手动禁用 ∪ 当前时段定时禁用。
 * 返回结构与 getDisabledModels 完全一致（{ [alias]: modelId[] }），
 * 使 /v1/models 等消费点仅替换调用即可生效。
 */
export async function getEffectiveDisabledModels(now = new Date()) {
  const manual = await getDisabledModels();
  const scheduled = await getScheduledDisabledModels(now);
  const out = {};
  const keys = new Set([...Object.keys(manual || {}), ...Object.keys(scheduled || {})]);
  for (const k of keys) {
    out[k] = [...new Set([...(manual?.[k] || []), ...(scheduled?.[k] || [])])];
  }
  return out;
}

/** 某 provider 的某模型当前是否被定时禁用 */
export async function isModelScheduledDisabled(alias, modelId, now = new Date()) {
  const map = await getScheduledDisabledModels(now);
  return Array.isArray(map[alias]) && map[alias].includes(modelId);
}
