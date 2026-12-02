"use client";

import { useMemo, useState } from "react";
import PropTypes from "prop-types";
import { useTaskStore } from "@/store/taskStore";

/**
 * Merge the two live-task sources into one queue for the bell.
 *
 * The task store is the fresher copy: a polled server job whose task id is
 * already a task in the store is dropped, or one run would show twice - two
 * rows, two percents, two places to click. What is left from the poll is a
 * run whose owning page is closed and never adopted it into the store, which
 * is exactly the case the bell exists for: "where did that import go".
 */
export function mergeLiveTasks(tasks, jobs) {
  const seen = new Set(tasks.map((t) => t.id));
  const merged = tasks.map((t) => ({
    id: t.id,
    title: t.title,
    message: t.message,
    progress: t.progress,
    // Store rows retire through the store itself; polled-only rows have no
    // store entry, so the X on those only hides them in this panel.
    source: "store",
    // A task stays in the store after it finishes so the bell can say so; the
    // store's own timer retires it, so state is carried, not assumed.
    state: t.state || "running",
    // Where this run is driven from, so a row can still take the operator back
    // to it once the page that started it is closed.
    href: t.href || null,
  }));
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (!job || !job.taskId || seen.has(job.taskId)) continue;
    seen.add(job.taskId);
    merged.push({
      id: job.taskId,
      title: job.title,
      message: job.message,
      progress: job.progress,
      state: job.status === "queued" ? "queued" : "running",
      href: job.href || null,
      source: "job",
    });
  }
  return merged;
}

// The store carries whole percents and a
// caller handing in a fraction is read as one. Splitting the rule would let
// the bell and the floating card disagree about the same run.
function percentOf(progress) {
  if (typeof progress !== "number" || !Number.isFinite(progress)) return null;
  return Math.min(100, Math.max(0, Math.round(progress <= 1 ? progress * 100 : progress)));
}

/**
 * The bell's live-task surface: title, done/total, a percent bar and the task
 * state, read straight from the task store the operations report into.
 *
 * A direct subscription, not a prop: the point of this surface is that a task
 * started on any page appears in the bell at the same paint the banner gets
 * it, with no second poll to fall behind. The polled server-job list rides in
 * as a prop only to cover runs no page has adopted.
 */
export default function NotifToast({ jobs = [], onPick = null }) {
  const tasks = useTaskStore((state) => state.tasks);
  const dismiss = useTaskStore((state) => state.dismiss);
  // Polled-only rows belong to a run whose page is closed and never entered
  // the store, so there is nothing to retire server-side from here; the X only
  // hides them in this panel until the run itself ends and the poll drops it.
  const [hidden, setHidden] = useState(() => new Set());
  const live = useMemo(
    () =>
      // Finished rows sort last: what is still running is what the operator is
      // scanning for, and it should not sit under a retired run.
      [...mergeLiveTasks(tasks, jobs)]
        .sort((a, b) => Number(a.state === "done") - Number(b.state === "done"))
        .filter((t) => (t.source === "job" ? !hidden.has(t.id) : true)),
    [tasks, jobs, hidden]
  );

  const dismissTask = (task) => {
    if (task.source === "job") {
      setHidden((prev) => new Set(prev).add(task.id));
    } else {
      dismiss(task.id);
    }
  };

  // "Nothing to report" belongs to the notice list below; a section header
  // over an empty list is decoration.
  if (!live.length) return null;

  return (
    <div className="space-y-2 p-2 pb-0">
      <div className="flex items-center gap-1.5 border-2 border-text-main bg-[var(--md-warning-container)] px-2 py-1">
        <span className="material-symbols-outlined text-[14px] text-text-main">
          {live.some((t) => t.state !== "done") ? "progress_activity" : "check_circle"}
        </span>
        <span className="font-mono text-[9.5px] font-black uppercase tracking-[0.12em] text-text-main">
          {live.some((t) => t.state !== "done") ? "Running in background" : "Completed"}
        </span>
        <span className="ml-auto border border-text-main bg-surface px-1 font-mono text-[9px] font-black leading-[14px] text-text-main">
          {live.length}
        </span>
      </div>
      <ul className="max-h-[min(180px,30vh)] space-y-2 overflow-y-auto custom-scrollbar">
        {live.map((task) => {
          const pct = percentOf(task.progress);
          // The message already carries the counts ("20/30 proxies"); the
          // fallbacks describe what is known instead of inventing a number.
          const finished = task.state === "done";
          const line =
            task.message || (finished ? "Completed" : pct !== null ? `${pct}%` : "Starting");
          const counts = /(\d+)\s*\/\s*(\d+)/.exec(task.message || "");
          const aria = [
            task.title || "Working",
            counts ? `${counts[1]} of ${counts[2]}` : null,
            pct !== null ? `${pct}%` : null,
            finished ? "completed" : task.state,
          ]
            .filter(Boolean)
            .join(", ");
          return (
            <li
              key={task.id}
              className="flex items-stretch border-2 border-text-main bg-surface shadow-[3px_3px_0_var(--neo-ink)]"
            >
              <span
                aria-hidden="true"
                className={`w-1.5 shrink-0 ${finished ? "bg-[var(--md-secondary-container)]" : "bg-[var(--md-info-container)]"}`}
              />
              <div className="group flex min-w-0 flex-1 items-start">
                <button
                  type="button"
                  onClick={() => onPick?.(task)}
                  aria-label={aria}
                  className="block min-w-0 flex-1 px-2.5 py-2 text-left transition-colors group-hover:bg-[#fff6dc]"
                >
                  <span className="flex items-baseline gap-2">
                    <span className="truncate text-[12px] font-bold text-text-main">
                      {task.title || "Working"}
                    </span>
                    <span
                      className={`shrink-0 border border-text-main px-1 font-mono text-[8.5px] font-black uppercase leading-[13px] tracking-[0.06em] ${
                        finished ? "bg-[var(--md-secondary-container)] text-text-main" : "bg-[#fff1bf] text-[var(--md-on-surface-variant)]"
                      }`}
                    >
                      {finished ? "Done" : task.state}
                    </span>
                  </span>
                  <span className="mt-0.5 block truncate font-mono text-[10.5px] leading-tight text-text-muted">
                    {line}
                  </span>
                  <span className="mt-1.5 flex items-center gap-1.5">
                    <span className="block h-2 flex-1 overflow-hidden border-2 border-text-main bg-[var(--md-surface-container-low)]">
                      {pct === null ? (
                        <span className="progress-indeterminate block h-full w-2/5 bg-[var(--md-info-container)]" />
                      ) : (
                        <span
                          className={`block h-full transition-[width] duration-300 ${
                            finished ? "bg-[var(--md-secondary-container)]" : "bg-[var(--md-info-container)]"
                          }`}
                          style={{ width: `${pct}%` }}
                        />
                      )}
                    </span>
                    {pct !== null ? (
                      <span className="shrink-0 font-mono text-[10px] font-black tabular-nums text-text-main">
                        {pct}%
                      </span>
                    ) : null}
                  </span>
                </button>
                <div className="flex shrink-0 items-center border-l-2 border-text-main px-1">
                  <button
                    type="button"
                    onClick={() => dismissTask(task)}
                    title="Remove"
                    aria-label={`Remove ${task.title || "task"}`}
                    className="flex size-6 items-center justify-center rounded-[2px] text-text-muted transition-colors hover:bg-[var(--md-primary)] hover:text-text-main"
                  >
                    <span className="material-symbols-outlined text-[15px]">cancel</span>
                  </button>
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

NotifToast.propTypes = {
  /** Polled server jobs, merged in for runs no page has adopted. */
  jobs: PropTypes.arrayOf(
    PropTypes.shape({
      taskId: PropTypes.string,
      title: PropTypes.string,
      message: PropTypes.string,
      progress: PropTypes.number,
      status: PropTypes.string,
      href: PropTypes.string,
    })
  ),
  onPick: PropTypes.func,
};
