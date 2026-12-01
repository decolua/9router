/**
 * Feeding a replayed conversation to `claude -p`, one acknowledged frame at a time.
 *
 * Written to stdin all at once, history frames (`shouldQuery: false`) are not
 * placed as history. Measured on 2.1.333 with the request bodies captured: the
 * CLI queues them and folds them into the newest user turn, so the model is shown
 * the assistant answers first and every earlier question inside the last one —
 * and answers them all again. Writing one frame, waiting for the CLI to say it
 * took it (a `result` with `num_turns: 0`), and only then writing the next keeps
 * the conversation in order: user, assistant, user, … This is how Hermes'
 * claude-subscription-directsdk feeds its replay.
 *
 * Nothing here knows about processes or streams. The caller supplies `write` and
 * `end`, passes the CLI's acknowledgments to `ack()`, and calls `stop()` when the
 * child is gone — so the ordering and the timeout can be tested without a CLI.
 */

/** A history user frame: the only kind the CLI answers with a zero-turn result. */
export function frameNeedsAck(frame) {
  return frame?.type === "user" && frame.shouldQuery === false;
}

/** Whether a replay has any history to place — a single frame needs no waiting. */
export function shouldAckReplay(frames) {
  return Array.isArray(frames) && frames.length > 1 && frames.some(frameNeedsAck);
}

/**
 * @param {object} options
 * @param {Array<object>} options.frames the whole replay, last frame is the query
 * @param {(data: string) => Promise<boolean>} options.write false when stdin is gone
 * @param {() => void} options.end closes stdin
 * @param {number} options.timeoutMs how long one history frame may go unacknowledged
 * @param {(info: {frame: number, sent: number}) => void} [options.onTimeout]
 */
export function createAckFeed({ frames, write, end, timeoutMs, onTimeout = () => {} }) {
  const state = { sent: 0, acked: 0, degraded: false, finished: false };
  let stopped = false;
  let waiting = null; // { needed, resolve, timer }

  const settle = (outcome) => {
    if (!waiting) return;
    const current = waiting;
    waiting = null;
    clearTimeout(current.timer);
    current.resolve(outcome);
  };

  /** The CLI took one history frame. Counted, so one that arrives early is not lost. */
  function ack() {
    if (state.finished) return;
    state.acked += 1;
    if (waiting && state.acked >= waiting.needed) settle("acked");
  }

  /** The child is gone or the request is over: nothing more may be written. */
  function stop() {
    stopped = true;
    settle("stopped");
  }

  const waitFor = (needed) => new Promise((resolve) => {
    if (stopped) { resolve("stopped"); return; }
    if (state.acked >= needed) { resolve("acked"); return; }
    const timer = setTimeout(() => settle("timeout"), timeoutMs);
    if (timer.unref) timer.unref();
    waiting = { needed, resolve, timer };
  });

  async function start() {
    let needed = 0;
    for (let index = 0; index < frames.length; index += 1) {
      if (stopped) return;
      const frame = frames[index];
      if (!(await write(`${JSON.stringify(frame)}\n`))) return;
      state.sent += 1;
      if (!frameNeedsAck(frame)) continue;

      needed += 1;
      const outcome = await waitFor(needed);
      if (outcome === "stopped") return;
      if (outcome === "timeout") {
        // A CLI that does not answer is no reason to answer the request with
        // nothing: hand over what is left the old way, in one piece.
        state.degraded = true;
        onTimeout({ frame: index, sent: state.sent });
        const rest = frames.slice(index + 1).map((f) => JSON.stringify(f)).join("\n");
        if (rest && !(await write(`${rest}\n`))) return;
        state.sent = frames.length;
        break;
      }
    }
    if (stopped) return;
    state.finished = true;
    end();
  }

  return { start, ack, stop, state };
}
