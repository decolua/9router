import { beforeEach, describe, expect, it } from "vitest";
import { createThroughputMeter } from "../../src/lib/throughputMeter.js";

describe("throughput meter", () => {
  let now;
  let meter;
  beforeEach(() => {
    now = 1_000_000;
    meter = createThroughputMeter(() => now);
  });
  // 40 chars every 100ms = 400 chars/s = 100 tok/s
  const stream = (request, ms) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 100) { now += 100; request.addOutput(40); }
  };

  it("is idle without requests", () => {
    expect(meter.snapshot()).toEqual({ active: 0, tokensPerSecond: 0, waitingMs: 0 });
  });

  it("reports how long a request has waited for its first token", () => {
    meter.start();
    now += 12_000;
    expect(meter.snapshot()).toEqual({ active: 1, tokensPerSecond: 0, waitingMs: 12_000 });
  });

  it("measures a steady stream, including soon after it starts", () => {
    const request = meter.start();
    stream(request, 1500);
    expect(meter.snapshot().tokensPerSecond).toBeGreaterThan(90);
    expect(meter.snapshot().tokensPerSecond).toBeLessThan(115);
    stream(request, 10_000);
    expect(meter.snapshot()).toMatchObject({ active: 1, waitingMs: 0 });
    expect(meter.snapshot().tokensPerSecond).toBeGreaterThan(95);
    expect(meter.snapshot().tokensPerSecond).toBeLessThan(105);
  });

  it("drops to zero when an open stream stalls, and is not 'waiting'", () => {
    const request = meter.start();
    stream(request, 3000);
    now += 3500;
    expect(meter.snapshot()).toEqual({ active: 1, tokensPerSecond: 0, waitingMs: 0 });
  });

  it("adds up parallel requests", () => {
    const a = meter.start();
    const b = meter.start();
    for (let i = 0; i < 50; i++) { now += 100; a.addOutput(40); b.addOutput(40); }
    const { active, tokensPerSecond } = meter.snapshot();
    expect(active).toBe(2);
    expect(tokensPerSecond).toBeGreaterThan(190);
    expect(tokensPerSecond).toBeLessThan(210);
  });

  it("goes idle at once when the last request finishes, and forgets its output", () => {
    const request = meter.start();
    stream(request, 2000);
    request.finish();
    request.finish();
    request.addOutput(4000);
    expect(meter.snapshot().active).toBe(0);
    meter.start();
    expect(meter.snapshot()).toEqual({ active: 1, tokensPerSecond: 0, waitingMs: 0 });
  });

  it("ignores chunks without output", () => {
    const request = meter.start();
    now += 5000;
    request.addOutput(0);
    expect(meter.snapshot().waitingMs).toBe(5000);
  });
});
