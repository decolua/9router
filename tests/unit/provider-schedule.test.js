import { describe, expect, it } from "vitest";

import {
  PROVIDER_SCHEDULE_MODE,
  describeProviderSchedule,
  getConnectionSchedule,
  getNextScheduleTransition,
  isConnectionBlockedBySchedule,
  isProviderScheduleBlocked,
  normalizeProviderSchedule,
  toProviderScheduleRecord,
} from "../../src/shared/services/providerSchedule.js";

const TZ = "Asia/Shanghai";
const at = (iso) => new Date(iso).getTime();

// Z.ai GLM Coding peak: Mon–Fri 14:00–18:00, disabled inside the window.
const PEAK = {
  enabled: true,
  mode: PROVIDER_SCHEDULE_MODE.BLOCK,
  days: [1, 2, 3, 4, 5],
  start: "14:00",
  end: "18:00",
  timezone: TZ,
};

describe("provider active window", () => {
  it("ignores absent and disabled schedules", () => {
    expect(normalizeProviderSchedule(null)).toBeNull();
    expect(normalizeProviderSchedule({ enabled: false, start: "14:00", end: "18:00" })).toBeNull();
    expect(isProviderScheduleBlocked(null)).toBe(false);
  });

  it("rejects unusable windows", () => {
    expect(normalizeProviderSchedule({ ...PEAK, start: "25:00" })).toBeNull();
    expect(normalizeProviderSchedule({ ...PEAK, start: "14:00", end: "14:00" })).toBeNull();
    expect(normalizeProviderSchedule({ ...PEAK, days: [] })).toBeNull();
  });

  it("blocks inside a same-day peak window and opens after it", () => {
    expect(isProviderScheduleBlocked(PEAK, at("2026-11-18T13:59:00+08:00"))).toBe(false);
    expect(isProviderScheduleBlocked(PEAK, at("2026-11-18T14:00:00+08:00"))).toBe(true);
    expect(isProviderScheduleBlocked(PEAK, at("2026-11-18T17:59:00+08:00"))).toBe(true);
    expect(isProviderScheduleBlocked(PEAK, at("2026-11-18T18:00:00+08:00"))).toBe(false);
  });

  it("does not apply on days outside the set", () => {
    // 2026-11-21 is Saturday.
    expect(isProviderScheduleBlocked(PEAK, at("2026-11-21T15:00:00+08:00"))).toBe(false);
  });

  it("carries an overnight window into the next morning", () => {
    const overnight = { ...PEAK, start: "18:00", end: "14:00" };
    // Friday 23:00 → inside.
    expect(isProviderScheduleBlocked(overnight, at("2026-11-20T23:00:00+08:00"))).toBe(true);
    // Saturday 10:00 → still inside Friday's window.
    expect(isProviderScheduleBlocked(overnight, at("2026-11-21T10:00:00+08:00"))).toBe(true);
    // Saturday 15:00 → window closed.
    expect(isProviderScheduleBlocked(overnight, at("2026-11-21T15:00:00+08:00"))).toBe(false);
    // Monday 10:00 → Sunday is not a scheduled day, so nothing carried over.
    expect(isProviderScheduleBlocked(overnight, at("2026-11-23T10:00:00+08:00"))).toBe(false);
  });

  it("inverts the result in allow-only mode", () => {
    const allow = { ...PEAK, mode: PROVIDER_SCHEDULE_MODE.ALLOW };
    expect(isProviderScheduleBlocked(allow, at("2026-11-18T15:00:00+08:00"))).toBe(false);
    expect(isProviderScheduleBlocked(allow, at("2026-11-18T20:00:00+08:00"))).toBe(true);
  });

  it("reads the schedule from either storage location", () => {
    expect(getConnectionSchedule({ providerSchedule: PEAK })?.start).toBe("14:00");
    expect(getConnectionSchedule({ providerSpecificData: { providerSchedule: PEAK } })?.start).toBe("14:00");
    expect(isConnectionBlockedBySchedule({ providerSchedule: PEAK }, at("2026-11-18T15:00:00+08:00"))).toBe(true);
    expect(isConnectionBlockedBySchedule({ providerSchedule: PEAK }, at("2026-11-18T18:30:00+08:00"))).toBe(false);
  });

  it("reports the next switch time", () => {
    const next = getNextScheduleTransition(normalizeProviderSchedule(PEAK), at("2026-11-18T15:00:00+08:00"));
    expect(next?.blocked).toBe(false);
    expect(new Date(next.at).toISOString()).toBe("2026-11-18T10:00:00.000Z");
  });

  it("keeps values while disabled so the form can prefill them", () => {
    const record = toProviderScheduleRecord({ ...PEAK, enabled: false });
    expect(record?.enabled).toBe(false);
    expect(record?.start).toBe("14:00");
    expect(normalizeProviderSchedule(record)).toBeNull();
  });

  it("describes the window for the UI", () => {
    expect(describeProviderSchedule(normalizeProviderSchedule(PEAK))).toBe("Mon–Fri 14:00–18:00 → off");
  });
});
