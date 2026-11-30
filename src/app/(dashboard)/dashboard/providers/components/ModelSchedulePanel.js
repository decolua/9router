"use client";

import { useState, useCallback, useEffect } from "react";
import PropTypes from "prop-types";
import { Card, Button, Input, Modal, Badge } from "@/shared/components";

// 模型定时开关面板：为某 provider 的模型配置「每天固定时段自动禁用」规则（高峰期规避）。
// 规则语义：days 为空/7 天 = 每天；start > end = 跨午夜；enabled=false 整条忽略。

const DAY_LABELS = ["日", "一", "二", "三", "四", "五", "六"];
const EMPTY_FORM = { modelIds: [], days: [1, 2, 3, 4, 5], start: "09:00", end: "11:00", note: "" };

function formatRule(rule) {
  if (!rule) return "";
  const days =
    !Array.isArray(rule.days) || rule.days.length === 0 || rule.days.length === 7
      ? "每天"
      : `周${rule.days.map((d) => DAY_LABELS[d]).join("、")}`;
  return `${days} ${rule.start}–${rule.end}`;
}

function isRuleActiveNow(rule, now = new Date()) {
  if (!rule || rule.enabled === false) return false;
  const toMin = (s) => {
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s || "");
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const start = toMin(rule.start);
  const end = toMin(rule.end);
  if (start === null || end === null) return false;
  if (Array.isArray(rule.days) && rule.days.length > 0 && rule.days.length < 7) {
    if (!rule.days.includes(now.getDay())) return false;
  }
  const t = now.getHours() * 60 + now.getMinutes();
  return start > end ? t >= start || t < end : t >= start && t < end;
}

export function ModelSchedulePanel({ providerAlias, models = [] }) {
  const [rules, setRules] = useState([]);
  const [activeIds, setActiveIds] = useState([]);
  const [error, setError] = useState(null);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);

  const fetchAll = useCallback(async () => {
    if (!providerAlias) return;
    try {
      const [rulesRes, previewRes] = await Promise.all([
        fetch(`/api/models/schedules?providerAlias=${encodeURIComponent(providerAlias)}`, { cache: "no-store" }),
        fetch(`/api/models/schedules/preview?providerAlias=${encodeURIComponent(providerAlias)}`, { cache: "no-store" }),
      ]);
      if (rulesRes.ok) {
        const data = await rulesRes.json();
        setRules(data.rules || []);
      }
      if (previewRes.ok) {
        const data = await previewRes.json();
        setActiveIds(data.disabled?.[providerAlias] || []);
      }
    } catch (e) {
      setError(e?.message || "加载定时规则失败");
    }
  }, [providerAlias]);

  useEffect(() => {
    fetchAll();
  }, [fetchAll]);

  async function saveRule() {
    if (form.modelIds.length === 0) {
      setError("请至少选择一个模型");
      return;
    }
    setError(null);
    try {
      const res = await fetch("/api/models/schedules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerAlias, ...form, enabled: true }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "保存失败");
      setEditing(null);
      setForm(EMPTY_FORM);
      await fetchAll();
    } catch (e) {
      setError(e.message);
    }
  }

  async function toggleRule(rule) {
    setError(null);
    try {
      const res = await fetch(`/api/models/schedules/${encodeURIComponent(rule.id)}?providerAlias=${encodeURIComponent(providerAlias)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !rule.enabled }),
      });
      if (!res.ok) throw new Error("切换失败");
      await fetchAll();
    } catch (e) {
      setError(e.message);
    }
  }

  async function removeRule(rule) {
    setError(null);
    try {
      const res = await fetch(`/api/models/schedules/${encodeURIComponent(rule.id)}?providerAlias=${encodeURIComponent(providerAlias)}`, {
        method: "DELETE",
      });
      if (!res.ok) throw new Error("删除失败");
      await fetchAll();
    } catch (e) {
      setError(e.message);
    }
  }

  function toggleModelId(id) {
    setForm((prev) => ({
      ...prev,
      modelIds: prev.modelIds.includes(id) ? prev.modelIds.filter((m) => m !== id) : [...prev.modelIds, id],
    }));
  }

  function toggleDay(d) {
    setForm((prev) => ({
      ...prev,
      days: prev.days.includes(d) ? prev.days.filter((x) => x !== d) : [...prev.days, d].sort(),
    }));
  }

  return (
    <Card title="模型定时开关" subtitle="高峰期自动禁用指定模型（客户端将从 /v1/models 列表隐藏，直连请求返回 503）">
      <div className="flex flex-col gap-3">
        {error && <p className="text-xs text-red-500">{error}</p>}

        <div className="flex items-center justify-between">
          <span className="text-xs text-text-muted">
            {`共 ${rules.length} 条规则`}
          </span>
          <Button size="sm" onClick={() => { setEditing({}); setForm(EMPTY_FORM); }}>
            <span className="material-symbols-outlined text-sm">add</span>
            新增时段规则
          </Button>
        </div>

        {rules.length === 0 && (
          <p className="text-xs text-text-muted">暂无定时规则。新增后，命中时段的模型会在高峰期自动隐藏。</p>
        )}

        <ul className="flex flex-col gap-2">
          {rules.map((rule) => {
            const active = isRuleActiveNow(rule);
            return (
              <li key={rule.id} className="flex items-start justify-between gap-2 rounded-lg border border-border px-3 py-2">
                <div className="flex flex-col gap-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <code className="text-xs font-mono text-text-muted">{rule.modelIds.join(", ")}</code>
                    <Badge size="sm" variant={active ? "error" : rule.enabled ? "info" : "default"}>
                      {active ? "生效中" : rule.enabled ? "未生效" : "已停用"}
                    </Badge>
                  </div>
                  <span className="text-[11px] text-text-muted/80">
                    {formatRule(rule)}
                    {rule.note ? ` · ${rule.note}` : ""}
                  </span>
                  {active && (
                    <span className="text-[11px] text-red-500/90">
                      当前时段已禁用：{rule.modelIds.filter((m) => activeIds.includes(m)).join(", ") || rule.modelIds.join(", ")}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button onClick={() => void toggleRule(rule)} title={rule.enabled ? "停用" : "启用"} className="p-1 rounded hover:bg-sidebar text-text-muted hover:text-primary">
                    <span className="material-symbols-outlined text-sm">{rule.enabled ? "pause_circle" : "play_circle"}</span>
                  </button>
                  <button onClick={() => void removeRule(rule)} title="删除" className="p-1 rounded hover:bg-sidebar text-text-muted hover:text-red-500">
                    <span className="material-symbols-outlined text-sm">delete</span>
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      </div>

      <Modal open={!!editing} onClose={() => { setEditing(null); setForm(EMPTY_FORM); }} title="新增时段规则">
        <div className="flex flex-col gap-3">
          <div>
            <p className="text-xs text-text-muted mb-1">选择模型（可多选）</p>
            <div className="flex flex-wrap gap-1 max-h-40 overflow-y-auto">
              {models.map((m) => {
                const selected = form.modelIds.includes(m);
                return (
                  <button
                    key={m}
                    onClick={() => toggleModelId(m)}
                    className={`text-[11px] px-2 py-1 rounded border ${selected ? "border-primary text-primary" : "border-border text-text-muted"}`}
                  >
                    {m}
                  </button>
                );
              })}
              {models.length === 0 && <span className="text-xs text-text-muted">该 provider 暂无可用模型</span>}
            </div>
          </div>

          <div>
            <p className="text-xs text-text-muted mb-1">生效星期</p>
            <div className="flex gap-1">
              {DAY_LABELS.map((label, idx) => {
                const selected = form.days.includes(idx);
                return (
                  <button
                    key={label}
                    onClick={() => toggleDay(idx)}
                    className={`text-[11px] w-7 h-7 rounded border ${selected ? "border-primary text-primary" : "border-border text-text-muted"}`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
            <p className="text-[10px] text-text-muted/70 mt-1">全选或全不选 = 每天生效</p>
          </div>

          <div className="flex items-end gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-xs text-text-muted">开始</span>
              <Input type="time" value={form.start} onChange={(e) => setForm((p) => ({ ...p, start: e.target.value }))} />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs text-text-muted">结束</span>
              <Input type="time" value={form.end} onChange={(e) => setForm((p) => ({ ...p, end: e.target.value }))} />
            </label>
            <span className="text-[10px] text-text-muted/70 pb-2">开始晚于结束 = 跨午夜</span>
          </div>

          <label className="flex flex-col gap-1">
            <span className="text-xs text-text-muted">备注（可选）</span>
            <Input value={form.note} placeholder="如：高峰期避开" onChange={(e) => setForm((p) => ({ ...p, note: e.target.value }))} />
          </label>

          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => { setEditing(null); setForm(EMPTY_FORM); }}>取消</Button>
            <Button size="sm" onClick={() => void saveRule()}>保存</Button>
          </div>
        </div>
      </Modal>
    </Card>
  );
}

ModelSchedulePanel.propTypes = {
  providerAlias: PropTypes.string.isRequired,
  models: PropTypes.arrayOf(PropTypes.string),
};
