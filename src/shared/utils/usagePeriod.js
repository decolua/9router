// Only the active period may update the table or clear its loading indicator.
export function loadUsagePeriod(period, onStats, onSettled) {
  const controller = new AbortController();
  const { signal } = controller;

  async function load() {
    let stats = null;
    try {
      const response = await fetch(`/api/usage/stats?period=${encodeURIComponent(period)}`, { signal });
      if (response.ok) stats = await response.json();
    } catch {
      // The current period's error state must not show totals from an older one.
    }
    // A previous response may have reached JSON decoding before cancellation.
    if (signal.aborted) return;
    onStats(stats);
    onSettled();
  }

  void load();
  return () => controller.abort();
}
