/* Instant navigation feedback for every dashboard route.
   One centered paper slab with a quiet label: no corner-anchored skeleton box. */
export default function DashboardLoading() {
  return (
    <div
      aria-busy="true"
      aria-live="polite"
      className="flex min-h-[62vh] w-full items-center justify-center px-4 py-6"
    >
      <div className="st-panel flex flex-col items-center gap-3 text-center" style={{ minWidth: 240, padding: "28px 36px" }}>
        <span className="material-symbols-outlined animate-spin" style={{ fontSize: 22, color: "var(--nb-ink)" }} aria-hidden="true">
          progress_activity
        </span>
        <span style={{ fontSize: 13, fontWeight: 600, color: "var(--nb-muted)" }}>Loading…</span>
      </div>
    </div>
  );
}
