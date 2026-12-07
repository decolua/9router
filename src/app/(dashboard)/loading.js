/* Instant navigation feedback for every dashboard route.
   One glass panel with shimmer lines: contiguous, same surface language as the
   rest of the app, so the swap to the real page is barely visible. */
export default function DashboardLoading() {
  return (
    <div
      aria-busy="true"
      aria-live="polite"
      className="animate-pulse mx-auto w-full max-w-[1280px] px-4 py-6 sm:px-6"
    >
      <div className="neo-panel rounded-[18px] bg-surface p-5">
        <div className="mb-5 flex items-center gap-3">
          <div className="h-2.5 w-24 rounded-sm bg-white/15" />
          <div className="h-2.5 w-10 rounded-sm bg-white/10" />
        </div>
        <div className="flex flex-col gap-3">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="flex items-center gap-3">
              <div className="size-8 shrink-0 rounded-lg bg-white/10" />
              <div className="min-w-0 flex-1">
                <div className="mb-2 h-2.5 rounded-sm bg-white/[0.12]" style={{ width: `${76 - i * 6}%` }} />
                <div className="h-2 rounded-sm bg-white/[0.08]" style={{ width: `${48 - i * 4}%` }} />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
