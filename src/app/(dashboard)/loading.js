/* Instant navigation feedback for every dashboard route.
   Without a loading.js the App Router keeps the OLD page on screen until the
   new route's server component + its JS have fully arrived, so every sidebar
   click looks frozen for ~1-2s. This skeleton commits immediately, so the
   panel reacts on the first frame and the real page swaps in after. */
export default function DashboardLoading() {
  return (
    <div
      aria-busy="true"
      aria-live="polite"
      className="animate-pulse mx-auto w-full max-w-[1280px] px-4 py-6 sm:px-6"
    >
      <div className="mb-6 flex items-center gap-3">
        <div className="h-2.5 w-24 rounded-sm bg-[var(--neo-ink)]/25" />
        <div className="h-2.5 w-10 rounded-sm bg-[var(--neo-ink)]/15" />
      </div>

      <div className="mb-5 h-[92px] w-full rounded-[4px] border-2 border-[var(--neo-ink)]/30 bg-[var(--md-primary-container)]/35" />

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div
            key={i}
            className="rounded-[4px] border-2 border-[var(--neo-ink)]/25 bg-white/60 p-4"
          >
            <div className="mb-3 h-2.5 w-20 rounded-sm bg-[var(--neo-ink)]/25" />
            <div className="mb-2 h-2 w-full rounded-sm bg-[var(--neo-ink)]/12" />
            <div className="mb-2 h-2 w-4/5 rounded-sm bg-[var(--neo-ink)]/12" />
            <div className="h-2 w-2/3 rounded-sm bg-[var(--neo-ink)]/12" />
          </div>
        ))}
      </div>
    </div>
  );
}
