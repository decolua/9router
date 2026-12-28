import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "module";
import fs from "fs";
import os from "os";
import path from "path";

const require = createRequire(import.meta.url);
const { formatThroughput, startThroughputPoll, isThroughputEnabled, setThroughputEnabled } =
  require("../../cli/src/cli/tray/throughput.js");

describe("tray throughput title", () => {
  it.each([
    [null, ""],
    [{ active: 0, tokensPerSecond: 0, waitingMs: 0 }, ""],
    [{ active: 1, tokensPerSecond: 0, waitingMs: 12_400 }, "… 12s"],
    [{ active: 1, tokensPerSecond: 47.6, waitingMs: 0 }, "48 t/s"],
    [{ active: 1, tokensPerSecond: 0, waitingMs: 0 }, "0 t/s"],
  ])("formats %j as %j", (snapshot, title) => {
    expect(formatThroughput(snapshot)).toBe(title);
  });
});

describe("tray throughput poll", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const live = (tokensPerSecond) => ({ success: true, data: { active: 1, tokensPerSecond, waitingMs: 0 } });

  it("reports title changes only, and clears the title on failure and on stop", async () => {
    const titles = [];
    const replies = [live(10), live(10), live(20), { success: false }, live(30)];
    const stop = startThroughputPoll({ fetchLive: async () => replies.shift() ?? live(30), onTitle: (t) => titles.push(t) });
    await vi.advanceTimersByTimeAsync(4500);
    expect(titles).toEqual(["10 t/s", "20 t/s", "", "30 t/s"]);
    stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(titles).toEqual(["10 t/s", "20 t/s", "", "30 t/s", ""]);
  });

  it("does not keep a stale number when the server stops answering", async () => {
    const titles = [];
    let calls = 0;
    const stop = startThroughputPoll({
      fetchLive: () => (++calls === 1 ? Promise.resolve(live(10)) : new Promise(() => {})),
      onTitle: (t) => titles.push(t),
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(titles).toEqual(["10 t/s", ""]);
    stop();
  });
});

describe("tray throughput preference", () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-tray-")); vi.stubEnv("DATA_DIR", dir); });
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); });

  it("is off by default, persists, and survives a corrupt file", () => {
    expect(isThroughputEnabled()).toBe(false);
    setThroughputEnabled(true);
    expect(isThroughputEnabled()).toBe(true);
    setThroughputEnabled(false);
    expect(isThroughputEnabled()).toBe(false);
    fs.writeFileSync(path.join(dir, "tray.json"), "{broken");
    expect(isThroughputEnabled()).toBe(false);
  });
});
