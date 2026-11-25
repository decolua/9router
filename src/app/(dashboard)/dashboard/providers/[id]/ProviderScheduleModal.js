"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import { Button, Input, Modal, Toggle } from "@/shared/components";
import { cn } from "@/shared/utils/cn";
import {
  DAY_OPTIONS,
  PROVIDER_SCHEDULE_MODE,
  describeProviderSchedule,
  getDefaultProviderSchedule,
  normalizeProviderSchedule,
} from "@/shared/services/providerSchedule";

const MODE_OPTIONS = [
  {
    value: PROVIDER_SCHEDULE_MODE.BLOCK,
    label: "Disable in window",
    hint: "Peak block — connection is off between start and end.",
  },
  {
    value: PROVIDER_SCHEDULE_MODE.ALLOW,
    label: "Only in window",
    hint: "Connection is on between start and end, off the rest of the day.",
  },
];

function toFormState(schedule) {
  const defaults = getDefaultProviderSchedule();
  const source = schedule || defaults;
  return {
    enabled: schedule?.enabled === true,
    mode: schedule?.mode === PROVIDER_SCHEDULE_MODE.ALLOW ? PROVIDER_SCHEDULE_MODE.ALLOW : PROVIDER_SCHEDULE_MODE.BLOCK,
    days: Array.isArray(source.days) ? [...source.days] : [...defaults.days],
    start: source.start || defaults.start,
    end: source.end || defaults.end,
    timezone: source.timezone || defaults.timezone,
  };
}

export default function ProviderScheduleModal({ isOpen, onClose, onSave, connection, schedule = null }) {
  // Mounted only while open, so initial state is always fresh.
  const [form, setForm] = useState(() => toFormState(schedule));

  const update = (patch) => setForm((prev) => ({ ...prev, ...patch }));

  const toggleDay = (day) => {
    const days = form.days.includes(day)
      ? form.days.filter((value) => value !== day)
      : [...form.days, day].sort((a, b) => a - b);
    update({ days });
  };

  const preview = normalizeProviderSchedule({
    enabled: true,
    mode: form.mode,
    days: form.days,
    start: form.start,
    end: form.end,
    timezone: form.timezone,
  });

  const daysValid = form.days.length > 0;
  const rangeValid = form.start !== form.end;
  const canSave = !form.enabled || (daysValid && rangeValid && !!preview);

  const handleSave = () => {
    if (!canSave) return;
    onSave({
      enabled: form.enabled,
      mode: form.mode,
      days: form.days,
      start: form.start,
      end: form.end,
      timezone: form.timezone,
    });
    onClose();
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Active window"
      size="lg"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button onClick={handleSave} disabled={!canSave}>Save</Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-sm text-text-muted">
              Automatically switch this connection off during a fixed daily window — e.g. the
              Z.ai GLM Coding peak hours{connection?.name ? ` for ${connection.name}` : ""}.
            </p>
            <p className="mt-1 text-xs text-text-muted">
              Outside the window it is switched back on. Only changes made by the schedule are reverted.
            </p>
          </div>
          <Toggle
            checked={form.enabled}
            onChange={(enabled) => update({ enabled })}
            label="Enabled"
          />
        </div>

        <div className={cn("flex flex-col gap-4 transition-opacity", form.enabled ? "" : "pointer-events-none opacity-50")}>
          <div className="grid grid-cols-2 gap-1 rounded-[10px] bg-surface-2 p-1">
            {MODE_OPTIONS.map((option) => {
              const isSelected = form.mode === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => update({ mode: option.value })}
                  className={cn(
                    "flex h-9 items-center justify-center gap-1.5 rounded-[8px] px-3 text-sm font-medium transition-all",
                    isSelected ? "bg-surface text-text-main shadow-sm" : "text-text-muted hover:text-text-main"
                  )}
                >
                  {option.label}
                </button>
              );
            })}
          </div>

          <div>
            <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-text-muted">Days</p>
            <div className="flex flex-wrap gap-1.5">
              {DAY_OPTIONS.map((day) => {
                const selected = form.days.includes(day.value);
                return (
                  <button
                    key={day.value}
                    type="button"
                    onClick={() => toggleDay(day.value)}
                    className={cn(
                      "h-8 min-w-11 rounded-[8px] px-2 text-sm font-medium ring-1 transition-colors",
                      selected
                        ? "bg-brand-500/10 text-brand-600 ring-brand-500/30 dark:text-brand-300"
                        : "bg-surface-2 text-text-muted ring-transparent hover:text-text-main"
                    )}
                  >
                    {day.label}
                  </button>
                );
              })}
            </div>
            {!daysValid && <p className="mt-1 text-xs text-red-500">Pick at least one day.</p>}
            <p className="mt-1 text-xs text-text-muted">
              Days mark when the window starts — an overnight window (18:00 → 14:00) carries into the next morning.
            </p>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Input
              label="Window start"
              type="time"
              value={form.start}
              onChange={(e) => update({ start: e.target.value })}
              error={rangeValid ? "" : "Start and end must differ"}
              inputClassName="ring-1 ring-black/10 dark:ring-white/15"
            />
            <Input
              label="Window end"
              type="time"
              value={form.end}
              onChange={(e) => update({ end: e.target.value })}
              inputClassName="ring-1 ring-black/10 dark:ring-white/15"
            />
          </div>

          <p className="text-xs text-text-muted">
            {form.mode === PROVIDER_SCHEDULE_MODE.BLOCK ? MODE_OPTIONS[0].hint : MODE_OPTIONS[1].hint}
          </p>

          {preview && (
            <div className="rounded-[10px] bg-surface-2 px-3 py-2.5">
              <p className="text-xs font-medium uppercase tracking-wide text-text-muted">
                Schedule ({preview.timezone})
              </p>
              <p className="mt-1 text-sm font-medium text-text-main">{describeProviderSchedule(preview)}</p>
              <p className="mt-1 text-xs text-text-muted">
                Switches automatically within a minute of the boundary.
              </p>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

ProviderScheduleModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  onSave: PropTypes.func.isRequired,
  connection: PropTypes.object,
  schedule: PropTypes.object,
};
