import { beforeEach, describe, expect, it, vi } from "vitest";

const getProviderConnections = vi.fn();
const updateProviderConnection = vi.fn();

vi.mock("@/lib/localDb", () => ({ getProviderConnections, updateProviderConnection }));

const { syncProviderSchedules } = await import("../../src/shared/services/providerScheduleSync.js");

const at = (iso) => new Date(iso).getTime();
const TZ = "Asia/Shanghai";

const peak = {
  enabled: true,
  mode: "block",
  days: [1, 2, 3, 4, 5],
  start: "14:00",
  end: "18:00",
  timezone: TZ,
};

const conn = (overrides = {}) => ({
  id: "conn-1",
  provider: "glm",
  isActive: true,
  providerSchedule: peak,
  ...overrides,
});

beforeEach(() => {
  getProviderConnections.mockReset();
  updateProviderConnection.mockReset();
  updateProviderConnection.mockResolvedValue({});
});

describe("provider schedule sync", () => {
  it("switches a connection off when its window opens", async () => {
    getProviderConnections.mockResolvedValue([conn()]);

    const changed = await syncProviderSchedules(at("2026-11-18T14:00:00+08:00"));

    expect(changed).toBe(1);
    expect(updateProviderConnection).toHaveBeenCalledWith("conn-1", expect.objectContaining({
      isActive: false,
      scheduleDisabled: true,
      scheduleDisabledReason: "active-window",
    }));
  });

  it("switches back on only what it switched off", async () => {
    getProviderConnections.mockResolvedValue([conn({ isActive: false, scheduleDisabled: true })]);

    const changed = await syncProviderSchedules(at("2026-11-18T18:00:00+08:00"));

    expect(changed).toBe(1);
    expect(updateProviderConnection).toHaveBeenCalledWith("conn-1", { isActive: true, scheduleDisabled: false });
  });

  it("leaves a manually disabled connection alone outside the window", async () => {
    getProviderConnections.mockResolvedValue([conn({ isActive: false })]);

    const changed = await syncProviderSchedules(at("2026-11-18T18:00:00+08:00"));

    expect(changed).toBe(0);
    expect(updateProviderConnection).not.toHaveBeenCalled();
  });

  it("does not rewrite a connection already off inside the window", async () => {
    getProviderConnections.mockResolvedValue([conn({ isActive: false, scheduleDisabled: true })]);

    const changed = await syncProviderSchedules(at("2026-11-18T15:00:00+08:00"));

    expect(changed).toBe(0);
  });

  it("ignores connections without a schedule", async () => {
    getProviderConnections.mockResolvedValue([conn({ providerSchedule: null, isActive: true })]);

    const changed = await syncProviderSchedules(at("2026-11-18T15:00:00+08:00"));

    expect(changed).toBe(0);
  });
});
