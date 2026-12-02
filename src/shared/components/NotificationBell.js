"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ChangelogModal from "./ChangelogModal";
import BellMenu from "./BellMenu";
import NotifToast, { mergeLiveTasks } from "./NotifToast";
import { useSessionStore } from "@/store/sessionStore";
import { useTaskStore } from "@/store/taskStore";
import { cn } from "@/shared/utils/cn";

const POLL_MS = 60000;

// Each severity owns a fill colour, not just an icon tint: in a panel that is
// mostly text, a solid bar down the left edge is what lets the eye sort the
// list before reading a word of it.
const SEVERITY_STYLE = {
  error: { bar: "bg-[var(--md-primary)]", chip: "bg-[var(--md-primary)]", text: "text-[#8f2b12]", icon: "report", tag: "Alert" },
  warning: { bar: "bg-[var(--md-warning-container)]", chip: "bg-[var(--md-warning-container)]", text: "text-[#7a5200]", icon: "warning_amber", tag: "Warn" },
  info: { bar: "bg-[var(--md-info-container)]", chip: "bg-[var(--md-info-container)]", text: "text-[#0f5c6b]", icon: "announcement", tag: "Info" },
};

/**
 * Notification bell: quota pressure, updates and anything the scan route
 * derives. A key-signed session gets nothing - these messages describe this
 * install, not the caller's own key.
 *
 * Live long tasks live here too, through NotifToast. The import progress the
 * operator used to read off a card floating over the table covered the very
 * page they were trying to work on, so that dock is gone: every long
 * operation reports into the task store and surfaces here. Progress is
 * visible while this menu is open, and the badge says the rest of the time.
 */
export default function NotificationBell() {
  const role = useSessionStore((state) => state.role);
  const isAdmin = role !== "apikey";
  const [open, setOpen] = useState(false);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [items, setItems] = useState([]);
  const [unread, setUnread] = useState(0);
  const [jobs, setJobs] = useState([]);
  // "Unread only" is a view over the same list, not a second fetch: the panel
  // already holds every notice, and the operator asking "what still needs me"
  // should not have to scan past what they have read.
  const [onlyUnread, setOnlyUnread] = useState(false);
  const ref = useRef(null);

  const load = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const res = await fetch("/api/notifications", { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      setItems(Array.isArray(data.notifications) ? data.notifications : []);
      setUnread(Number(data.unread) || 0);
    } catch {
      // A failed poll must not disturb the header.
    }
  }, [isAdmin]);

  // Conditions are derived server-side (deduped); polling keeps the badge fresh
  // without a socket, and the scan is cheap because nothing new is written twice.
  useEffect(() => {
    if (!isAdmin) return undefined;
    load();
    fetch("/api/notifications/scan", { cache: "no-store" }).catch(() => {});
    const timer = setInterval(() => {
      load();
      fetch("/api/notifications/scan", { cache: "no-store" }).catch(() => {});
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [isAdmin, load]);

  // Running server-side operations. Listed here so a job that outlived the page
  // that started it is still reachable: the banner sits collapsed in a corner
  // with nothing pointing at it, and "where did that import go" has no answer
  // without this list.
  const loadJobs = useCallback(async () => {
    if (!isAdmin) return;
    const live = [];
    try {
      // The proxy-import job predates the generic runner and keeps its own
      // store, so both lists are read and shown as one queue: to the operator
      // "an operation I started is still running" does not depend on which
      // subsystem happens to own it.
      const [imports, generic] = await Promise.all([
        fetch("/api/proxy-pools/import-jobs", { cache: "no-store" })
          .then((r) => (r.ok ? r.json() : { jobs: [] }))
          .catch(() => ({ jobs: [] })),
        fetch("/api/dashboard-jobs", { cache: "no-store" })
          .then((r) => (r.ok ? r.json() : { jobs: [] }))
          .catch(() => ({ jobs: [] })),
      ]);

      for (const job of Array.isArray(imports.jobs) ? imports.jobs : []) {
        if (job.status === "queued" || job.status === "running") {
          live.push({
            id: job.id,
            taskId: "proxy-pools-import",
            title: "Importing proxies",
            message: job.message || "",
            progress: Number(job.progress) || 0,
            status: job.status,
            href: "/dashboard/proxy-pools",
          });
        }
      }
      for (const job of Array.isArray(generic.jobs) ? generic.jobs : []) {
        if (job.status === "queued" || job.status === "running") {
          live.push({
            id: job.id,
            // The banner for this job is keyed the same way on the task store,
            // which is how the click below knows whether to reopen a banner it
            // is already rendering or to navigate to the page that owns it.
            taskId: `dashboard-job-${job.kind}`,
            title: job.title || job.kind,
            message: job.message || "",
            progress: Number(job.progress) || 0,
            status: job.status,
            href: "/dashboard/proxy-pools",
          });
        }
      }
      live.sort((a, b) => (a.id < b.id ? 1 : -1));
      setJobs(live);
    } catch {
      // A failed poll must not disturb the header.
    }
  }, [isAdmin]);

  useEffect(() => {
    if (!isAdmin) return undefined;
    loadJobs();
    const timer = setInterval(loadJobs, 4000);
    return () => clearInterval(timer);
  }, [isAdmin, loadJobs]);

  // The task store holds whatever banner is mounted; when a job is showing there
  // already the bell only mirrors its state, and clicking must not expand two
  // cards for one operation. (The selector returns the store array itself, not
  // a derived .map(): a derived array is a new reference every render, which
  // re-subscribes the component on every paint and loops the page to death.)
  const tasks = useTaskStore((state) => state.tasks);
  const live = useMemo(() => mergeLiveTasks(tasks, jobs), [tasks, jobs]);
  // A finished run is still listed for its grace window, but it is not work in
  // flight: the dot and the aria label say "running", so they count only these.
  const running = live.filter((t) => t.state !== "done").length;
  // Unread notices plus live tasks: an import still running keeps its badge
  // after the operator has read every notice, which is the case that made the
  // badge feel like it lied.
  const badge = unread + live.length;

  const markAllRead = async () => {
    setUnread(0);
    setItems((prev) => prev.map((n) => ({ ...n, read: true })));
    try {
      const res = await fetch("/api/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "read", id: "all" }),
      });
      if (res.ok) {
        const data = await res.json();
        if (Number.isFinite(data.unread)) setUnread(data.unread);
      }
    } catch {
      load();
    }
  };

  // Per-row controls. Both write through to the feed and then trust the
  // server's own recount, so a concurrent scan cannot leave the badge lying.
  const postRow = async (body, apply) => {
    apply();
    try {
      const res = await fetch("/api/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        const data = await res.json();
        if (Number.isFinite(data.unread)) setUnread(data.unread);
      } else {
        load();
      }
    } catch {
      load();
    }
  };

  const markReadOne = (n) =>
    postRow({ action: "read", id: n.id }, () => {
      setItems((prev) => prev.map((x) => (x.id === n.id ? { ...x, read: true } : x)));
    });

  // Dismissing keeps the row's dedupeKey, so a condition that is still true is
  // announced again by the next scan instead of being suppressed for good.
  const dismissOne = (n) =>
    postRow({ action: "clear", id: n.id }, () => {
      setItems((prev) => prev.filter((x) => x.id !== n.id));
    });

  // A row is a status readout: with the floating dock gone there is nothing to
  // expand, so picking one only helps when it can take the operator to the
  // page that owns the run.
  const handlePick = (task) => {
    setOpen(false);
    if (task.href && typeof window !== "undefined") {
      window.location.assign(task.href);
    }
  };

  if (!isAdmin) return null;

  const visible = items.filter((n) => !n.cleared);
  const shown = onlyUnread ? visible.filter((n) => !n.read) : visible;

  return (
    <div ref={ref}>
      <button
        type="button"
        onClick={() =>
          setOpen((v) => {
            // Refresh on open: a poll interval is right for the badge, but a
            // user opening the panel is asking "what is running right now"
            // and must not wait out the remainder of a 4s tick.
            if (!v) loadJobs();
            return !v;
          })
        }
        className="relative flex size-10 shrink-0 items-center justify-center rounded-[10px] border-2 border-text-main bg-surface text-text-main shadow-[3px_3px_0_var(--neo-ink)] transition-[transform,box-shadow,background-color] duration-150 hover:-translate-y-0.5 hover:bg-[var(--md-warning-container)] active:translate-y-0 active:shadow-[1px_1px_0_var(--neo-ink)]"
        title="Notifications"
        aria-label={`Notifications${unread ? `, ${unread} unread` : ""}${
          running ? `, ${running} running` : ""
        }`}
        aria-expanded={open}
      >
        <span className="material-symbols-outlined text-[20px]">
          {open ? "notifications" : "notifications_active"}
        </span>
        {running > 0 && (
          // Work in flight gets its own corner marker: the badge counts notices
          // and tasks together, so without this a running import and a single
          // unread notice look identical.
          <span
            aria-hidden="true"
            className="absolute -top-1.5 -left-1.5 size-2.5 rounded-[2px] border-2 border-text-main bg-[var(--md-secondary-container)]"
          />
        )}
        {badge > 0 && (
          <span
            className={`absolute -top-2 -right-2 min-w-[18px] px-1 font-mono text-[10px] font-black leading-[16px] text-text-main border-2 border-text-main rounded-[2px] ${
              items.some((n) => !n.read && n.severity === "error") ? "bg-[var(--md-primary)]" : "bg-[var(--md-warning-container)]"
            }`}
          >
            {badge > 99 ? "99+" : badge}
          </span>
        )}
      </button>

      <BellMenu
        open={open}
        onClose={() => setOpen(false)}
        triggerRef={ref}
        label="Notifications"
        header={
          // A solid masthead, not a line of grey label text: the panel needs a
          // clear top edge so it reads as a sheet, and the count belongs where
          // the eye lands first.
          <div className="border-b-2 border-text-main bg-[var(--md-primary-container)]">
            <div className="flex items-center gap-2 px-3 py-2">
              <span className="material-symbols-outlined text-[18px] text-text-main">inbox</span>
              <span className="font-mono text-[11px] font-black uppercase tracking-[0.14em] text-text-main">
                Inbox
              </span>
              <span className="border-2 border-text-main bg-surface px-1.5 py-px font-mono text-[10px] font-black leading-[14px] text-text-main">
                {unread} new
              </span>
              {unread > 0 && (
                <button
                  type="button"
                  onClick={markAllRead}
                  className="ml-auto rounded-[2px] border-2 border-text-main bg-surface px-2 py-1 font-mono text-[9.5px] font-black uppercase tracking-[0.08em] text-text-main shadow-[2px_2px_0_var(--neo-ink)] transition-[transform,box-shadow] duration-100 hover:-translate-y-px hover:bg-[var(--md-secondary-container)] active:translate-y-0 active:shadow-none"
                >
                  Mark all read
                </button>
              )}
            </div>
            <div className="flex items-center gap-1.5 border-t-2 border-text-main px-3 py-1.5">
              {[
                { id: false, label: "All" },
                { id: true, label: "Unread" },
              ].map((f) => (
                <button
                  key={String(f.id)}
                  type="button"
                  onClick={() => setOnlyUnread(f.id)}
                  aria-pressed={onlyUnread === f.id}
                  className={cn(
                    "rounded-[2px] border-2 border-text-main px-2 py-[3px] font-mono text-[9.5px] font-black uppercase tracking-[0.1em] transition-colors",
                    onlyUnread === f.id
                      ? "bg-[var(--md-secondary-container)] text-text-main"
                      : "bg-surface/60 text-[var(--md-on-surface-variant)] hover:bg-[#fff1bf]"
                  )}
                >
                  {f.label}
                </button>
              ))}
              <span className="ml-auto font-mono text-[9px] uppercase tracking-[0.1em] text-[var(--md-on-surface-variant)]">
                {shown.length} item{shown.length === 1 ? "" : "s"}
              </span>
            </div>
          </div>
        }
      >
        <NotifToast jobs={jobs} onPick={handlePick} />
        <div className="space-y-2 p-2">
          {shown.length === 0 ? (
            // Only claim "nothing" when the panel really is empty: a running
            // task listed just above contradicts it.
            <div className="border-2 border-dashed border-text-main/35 px-4 py-6 text-center">
              <span className="material-symbols-outlined text-[22px] text-text-muted">
                {onlyUnread && visible.length > 0 ? "mark_email_read" : "notifications_off"}
              </span>
              <p className="mt-1 font-mono text-[10px] font-black uppercase tracking-[0.12em] text-text-muted">
                {onlyUnread && visible.length > 0
                  ? "All caught up"
                  : live.length > 0
                    ? "No notifications"
                    : "Nothing to report"}
              </p>
              {onlyUnread && visible.length > 0 && (
                <button
                  type="button"
                  onClick={() => setOnlyUnread(false)}
                  className="mt-2 font-mono text-[9.5px] font-black uppercase tracking-[0.1em] text-text-main underline decoration-2 underline-offset-2"
                >
                  Show all
                </button>
              )}
            </div>
          ) : (
            shown.map((n) => {
              const style = SEVERITY_STYLE[n.severity] || SEVERITY_STYLE.info;
              // Every entry opens the changelog: the bell says something
              // changed, and the changelog says what.
              return (
                // Siblings, not a button in a button: the row stays clickable to
                // open the changelog, and the two controls keep their own hit area.
                <div
                  key={n.id}
                  className={cn(
                    "flex items-stretch border-2 border-text-main bg-surface",
                    n.read
                      ? "opacity-70"
                      : "shadow-[3px_3px_0_var(--neo-ink)]"
                  )}
                >
                  <span aria-hidden="true" className={`w-1.5 shrink-0 ${style.bar}`} />
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      setChangelogOpen(true);
                    }}
                    className="min-w-0 flex-1 px-2.5 py-2 text-left transition-colors hover:bg-[#fff6dc]"
                  >
                    <span className="flex items-center gap-1.5">
                      <span
                        className={`border border-text-main px-1 py-px font-mono text-[8.5px] font-black uppercase leading-[12px] text-text-main ${style.chip}`}
                      >
                        {style.tag}
                      </span>
                      <span className="font-mono text-[9px] uppercase tracking-[0.08em] text-text-muted">
                        {new Date(n.at).toLocaleString(undefined, {
                          month: "short",
                          day: "numeric",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                      {!n.read && (
                        <span className="ml-auto shrink-0 font-mono text-[8.5px] font-black uppercase tracking-[0.1em] text-[#8f2b12]">
                          ● new
                        </span>
                      )}
                    </span>
                    <span className="mt-1 block text-[12.5px] font-bold leading-snug text-text-main">
                      {n.title}
                    </span>
                    {n.body && (
                      <span className="mt-0.5 block text-[11.5px] leading-snug text-text-muted break-words">
                        {n.body}
                      </span>
                    )}
                  </button>
                  <div className="flex shrink-0 flex-col justify-center gap-0.5 border-l-2 border-text-main px-1">
                    {!n.read && (
                      <button
                        type="button"
                        onClick={() => markReadOne(n)}
                        title="Mark as read"
                        aria-label={`Mark ${n.title} as read`}
                        className="flex size-6 items-center justify-center rounded-[2px] text-text-muted transition-colors hover:bg-[var(--md-secondary-container)] hover:text-text-main"
                      >
                        <span className="material-symbols-outlined text-[15px]">done_all</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => dismissOne(n)}
                      title="Remove notification"
                      aria-label={`Remove ${n.title}`}
                      className="flex size-6 items-center justify-center rounded-[2px] text-text-muted transition-colors hover:bg-[var(--md-primary)] hover:text-text-main"
                    >
                      <span className="material-symbols-outlined text-[15px]">delete_forever</span>
                    </button>
                  </div>
                </div>
              );
            })
          )}

          <button
            type="button"
            onClick={() => {
              setOpen(false);
              setChangelogOpen(true);
            }}
            className="flex w-full items-center justify-center gap-1.5 rounded-[2px] border-2 border-text-main bg-[var(--md-surface-container-low)] px-2 py-1.5 font-mono text-[9.5px] font-black uppercase tracking-[0.1em] text-text-main transition-colors hover:bg-[var(--md-warning-container)]"
          >
            <span className="material-symbols-outlined text-[14px]">history</span>
            What changed?
          </button>
        </div>
      </BellMenu>

      <ChangelogModal isOpen={changelogOpen} onClose={() => setChangelogOpen(false)} />
    </div>
  );
}
