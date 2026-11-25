// Per-connection active window.
//
// Some upstream plans bill differently during peak hours (Z.ai GLM Coding
// charges peak/off-peak rates), so a provider may be worth switching OFF on a
// fixed wall-clock window and back ON outside it.
//
// A schedule is one daily window plus a set of days. `days` refer to the day
// the window STARTS, which is what makes an overnight window (18:00 → 14:00)
// expressible: days=[1..5] means it opens Monday 18:00 and closes Tuesday
// 14:00, and so on.
//
// Two modes:
//   block — connection is unavailable INSIDE the window (peak block)
//   allow — connection is available ONLY INSIDE the window
//
// Stored on the connection record as `providerSchedule`; `null`/disabled means
// "no schedule, behave like a normal connection".

import { getLocalTimezone } from "@/shared/services/quotaPingSchedule";

export const PROVIDER_SCHEDULE_MODE = {
  BLOCK: "block",
  ALLOW: "allow",
};

export const DAY_OPTIONS = [
  { value: 1, label: "Mon" },
  { value: 2, label: "Tue" },
  { value: 3, label: "Wed" },
  { value: 4, label: "Thu" },
  { value: 5, label: "Fri" },
  { value: 6, label: "Sat" },
  { value: 0, label: "Sun" },
];

const DAY_LABELS = DAY_OPTIONS.reduce((acc, day) => {
  acc[day.value] = day.label;
  return acc;
}, {});

export const PROVIDER_SCHEDULE_DEFAULTS = {
  mode: PROVIDER_SCHEDULE_MODE.BLOCK,
  // Mon–Fri 14:00–18:00 — the Z.ai GLM Coding peak window.
  days: [1, 2, 3, 4, 5],
  start: "14:00",
  end: "18:00",
};

export function getDefaultProviderSchedule() {
  return {
    ...PROVIDER_SCHEDULE_DEFAULTS,
    days: [...PROVIDER_SCHEDULE_DEFAULTS.days],
    timezone: getLocalTimezone(),
  };
}

export function parseClock(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? "").trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

export function formatClock(minutes) {
  const total = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function isValidTimezone(timezone) {
  if (!timezone || typeof timezone !== "string") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

function normalizeDays(raw) {
  const source = Array.isArray(raw) ? raw : PROVIDER_SCHEDULE_DEFAULTS.days;
  const days = [...new Set(
    source
      .map((day) => Number(day))
      .filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
  )].sort((a, b) => a - b);
  return days.length > 0 ? days : null;
}

// Fully defaulted schedule, or null when it is absent / disabled / unusable.
export function normalizeProviderSchedule(raw) {
  if (!raw || raw.enabled !== true) return null;

  const start = parseClock(raw.start);
  const end = parseClock(raw.end);
  if (start === null || end === null || start === end) return null;

  const days = normalizeDays(raw.days);
  if (!days) return null;

  return {
    enabled: true,
    mode: raw.mode === PROVIDER_SCHEDULE_MODE.ALLOW ? PROVIDER_SCHEDULE_MODE.ALLOW : PROVIDER_SCHEDULE_MODE.BLOCK,
    days,
    start: formatClock(start),
    end: formatClock(end),
    timezone: isValidTimezone(raw.timezone) ? raw.timezone : getLocalTimezone(),
  };
}

// Persisted form: same shape as normalizeProviderSchedule but keeps the values
// while disabled (`enabled: false`) so the modal can prefill them next time.
export function toProviderScheduleRecord(raw) {
  if (!raw) return null;
  const schedule = normalizeProviderSchedule({ ...raw, enabled: true });
  if (!schedule) return null;
  return { ...schedule, enabled: raw.enabled === true };
}

// Wall clock in `timezone` → { day: 0=Sun..6=Sat, minutes: 0..1439 }.
export function getZonedClock(nowMs, timezone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(nowMs));

  const out = {};
  for (const part of parts) {
    if (part.type !== "literal") out[part.type] = Number(part.value);
  }

  const day = new Date(Date.UTC(out.year, out.month - 1, out.day)).getUTCDay();
  return { day, minutes: out.hour * 60 + out.minute };
}

function isWindowActive(schedule, nowMs) {
  const start = parseClock(schedule.start);
  const end = parseClock(schedule.end);
  if (start === null || end === null || start === end) return false;

  const { day, minutes } = getZonedClock(nowMs, schedule.timezone);
  const days = new Set(schedule.days);

  if (start < end) {
    // Same-day window.
    return days.has(day) && minutes >= start && minutes < end;
  }

  // Overnight window: opened on a scheduled day after `start`, closed the next
  // morning before `end`.
  if (days.has(day) && minutes >= start) return true;
  const previousDay = (day + 6) % 7;
  return days.has(previousDay) && minutes < end;
}

export function isProviderScheduleBlocked(schedule, nowMs = Date.now()) {
  if (!schedule) return false;
  const inWindow = isWindowActive(schedule, nowMs);
  return schedule.mode === PROVIDER_SCHEDULE_MODE.ALLOW ? !inWindow : inWindow;
}

// Schedule attached to a connection record (top-level, with the earlier
// providerSpecificData location accepted for forwards compatibility).
export function getConnectionSchedule(connection) {
  if (!connection) return null;
  return normalizeProviderSchedule(connection.providerSchedule ?? connection.providerSpecificData?.providerSchedule);
}

export function isConnectionBlockedBySchedule(connection, nowMs = Date.now()) {
  return isProviderScheduleBlocked(getConnectionSchedule(connection), nowMs);
}

// Next minute at which the blocked/available state flips — used for UI copy.
export function getNextScheduleTransition(schedule, nowMs = Date.now(), maxDays = 8) {
  if (!schedule) return null;
  const current = isProviderScheduleBlocked(schedule, nowMs);
  const limit = maxDays * 1440;
  for (let minute = 1; minute <= limit; minute += 1) {
    const at = nowMs + minute * 60000;
    if (isProviderScheduleBlocked(schedule, at) !== current) {
      return { at, blocked: !current };
    }
  }
  return null;
}

function summarizeDays(days) {
  const sorted = [...days].sort((a, b) => a - b);
  if (sorted.length === 7) return "Every day";
  if (sorted.length === 5 && sorted.join(",") === "1,2,3,4,5") return "Mon–Fri";
  return sorted.map((day) => DAY_LABELS[day] || String(day)).join(", ");
}

export function describeProviderSchedule(schedule) {
  if (!schedule) return "";
  const window = `${schedule.start}–${schedule.end}`;
  const action = schedule.mode === PROVIDER_SCHEDULE_MODE.ALLOW ? "only on" : "off";
  return `${summarizeDays(schedule.days)} ${window} → ${action}`;
}
