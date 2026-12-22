import { describe, it, expect, vi, afterEach } from "vitest";
import { createAckFeed, frameNeedsAck, shouldAckReplay } from "../../open-sse/executors/claudeCliAckFeed.js";

/**
 * Replaying history into `claude -p` one acknowledged frame at a time.
 *
 * Measured on 2.1.333 with the request bodies captured: frames written to stdin
 * all at once are not placed as history. The CLI queues the `shouldQuery:false`
 * ones and folds them into the newest turn, so the model sees the assistant
 * answers first and every earlier question inside the last one. Writing a frame
 * and waiting for the CLI's zero-turn `result` before the next one keeps the
 * order (user, assistant, user, ...). Hermes' claude-subscription-directsdk
 * feeds its replay the same way.
 */

const user = (text, history = true) => ({ type: "user", message: { role: "user", content: [{ type: "text", text }] }, ...(history ? { shouldQuery: false } : {}) });
const assistant = (text) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const flush = () => new Promise((r) => setImmediate(r));

function harness(frames, extra = {}) {
  const written = [];
  const events = [];
  const feed = createAckFeed({
    frames,
    write: async (data) => { written.push(data); events.push("write"); return true; },
    end: () => { events.push("end"); },
    timeoutMs: 1000,
    ...extra,
  });
  return { feed, written, events };
}
const lines = (written) => written.flatMap((w) => w.split("\n").filter(Boolean)).map((l) => JSON.parse(l));

afterEach(() => vi.useRealTimers());

describe("which replays are fed frame by frame", () => {
  it("needs an acknowledgment for a history user frame only", () => {
    expect(frameNeedsAck(user("q1"))).toBe(true);
    expect(frameNeedsAck(user("q3", false))).toBe(false);
    expect(frameNeedsAck(assistant("a1"))).toBe(false);
    expect(frameNeedsAck(null)).toBe(false);
  });

  it("applies when there is history to place and not otherwise", () => {
    expect(shouldAckReplay([user("q1"), assistant("a1"), user("q2", false)])).toBe(true);
    expect(shouldAckReplay([user("q1", false)])).toBe(false);
    expect(shouldAckReplay([assistant("a"), user("q", false)])).toBe(false);
    expect(shouldAckReplay([])).toBe(false);
    expect(shouldAckReplay(null)).toBe(false);
  });
});

describe("feeding a replay", () => {
  it("does not send the next frame until the CLI acknowledged a history frame", async () => {
    const { feed, written, events } = harness([user("q1"), assistant("a1"), user("q2", false)]);
    const done = feed.start();
    await flush();
    expect(lines(written).map((f) => f.type)).toEqual(["user"]);          // q1 sent, waiting for it

    feed.ack();
    await flush();
    // The assistant frame needs no acknowledgment, so the query follows at once.
    expect(lines(written).map((f) => f.type)).toEqual(["user", "assistant", "user"]);
    expect(events.at(-1)).toBe("end");
    await done;
    expect(events.filter((e) => e === "end")).toHaveLength(1);
  });

  it("waits again for every further history frame", async () => {
    const frames = [user("q1"), assistant("a1"), user("q2"), assistant("a2"), user("q3", false)];
    const { feed, written } = harness(frames);
    const done = feed.start();
    await flush();
    expect(lines(written)).toHaveLength(1);
    feed.ack(); await flush();
    expect(lines(written)).toHaveLength(3);                                // q1, a1, q2 — held at q2's acknowledgment
    feed.ack(); await flush();
    expect(lines(written)).toHaveLength(5);
    await done;
    expect(lines(written).map((f) => f.shouldQuery)).toEqual([false, undefined, false, undefined, undefined]);
  });

  it("keeps an acknowledgment that arrives before the wait begins", async () => {
    const written = [];
    let feed;
    feed = createAckFeed({
      frames: [user("q1"), user("q2", false)],
      // The CLI answers faster than the writer gets back to us.
      write: async (data) => { written.push(data); feed.ack(); return true; },
      end: () => {},
      timeoutMs: 1000,
    });
    await feed.start();
    expect(lines(written)).toHaveLength(2);
  });

  it("is not thrown off by more acknowledgments than it asked for", async () => {
    const { feed, written } = harness([user("q1"), user("q2", false)]);
    feed.ack(); feed.ack(); feed.ack();
    await feed.start();
    expect(lines(written)).toHaveLength(2);
  });

  it("ends stdin after the query, once", async () => {
    const { feed, events } = harness([user("q1"), user("q2", false)]);
    feed.ack();
    await feed.start();
    expect(events).toEqual(["write", "write", "end"]);
  });

  it("writes each frame as one JSON line", async () => {
    const { feed, written } = harness([user("q1"), user("q2", false)]);
    feed.ack();
    await feed.start();
    for (const chunk of written) expect(chunk).toMatch(/^\{.*\}\n$/s);
    expect(written.every((chunk) => chunk.split("\n").filter(Boolean).length === 1)).toBe(true);
  });
});

describe("when the CLI stops answering", () => {
  it("gives it the rest at once, the way it always was, and says so", async () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const { feed, written, events } = harness(
      [user("q1"), assistant("a1"), user("q2"), assistant("a2"), user("q3", false)],
      { onTimeout },
    );
    const done = feed.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(lines(written)).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onTimeout.mock.calls[0][0]).toMatchObject({ frame: 0, sent: 1 });
    expect(lines(written)).toHaveLength(5);                                 // nothing was dropped
    expect(written.at(-1).split("\n").filter(Boolean)).toHaveLength(4);     // the rest in one write
    expect(events.at(-1)).toBe("end");
    expect(feed.state.degraded).toBe(true);
  });

  it("does not start a timer for a frame that needs none", async () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const { feed } = harness([user("q1", false)], { onTimeout });
    await feed.start();
    await vi.advanceTimersByTimeAsync(5000);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it("does not time out once the acknowledgment came", async () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const { feed } = harness([user("q1"), user("q2", false)], { onTimeout });
    const done = feed.start();
    await vi.advanceTimersByTimeAsync(10);
    feed.ack();
    await done;
    await vi.advanceTimersByTimeAsync(5000);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(feed.state.degraded).toBe(false);
  });
});

describe("when the child goes away", () => {
  it("stops writing and does not end a stdin that is gone", async () => {
    const { feed, written, events } = harness([user("q1"), user("q2"), user("q3", false)]);
    const done = feed.start();
    await flush();
    feed.stop();
    await done;
    expect(lines(written)).toHaveLength(1);
    expect(events).not.toContain("end");
  });

  it("stops when a write fails", async () => {
    const written = [];
    const end = vi.fn();
    const feed = createAckFeed({
      frames: [user("q1"), user("q2", false)],
      write: async (data) => { written.push(data); return false; },
      end,
      timeoutMs: 1000,
    });
    await feed.start();
    expect(written).toHaveLength(1);
    expect(end).not.toHaveBeenCalled();
  });

  it("ignores stop and acknowledgments that come after it finished", async () => {
    const { feed, events } = harness([user("q1"), user("q2", false)]);
    feed.ack();
    await feed.start();
    feed.stop();
    feed.ack();
    expect(events.filter((e) => e === "end")).toHaveLength(1);
  });
});
