import { afterEach, describe, expect, it, vi } from "vitest";
import { loadUsagePeriod } from "@/shared/utils/usagePeriod.js";

afterEach(() => vi.unstubAllGlobals());

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("usage period requests", () => {
  it("ignores an older response even when its JSON finishes last", async () => {
    const old = deferred();
    const update = vi.fn();
    const settled = vi.fn();
    const fetch = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: () => old.promise })
      .mockResolvedValueOnce(Response.json({ requests: 70 }));
    vi.stubGlobal("fetch", fetch);

    const dispose = loadUsagePeriod("today", update, settled);
    await flush();
    dispose();
    loadUsagePeriod("7d", update, settled);
    await flush();
    old.resolve({ requests: 10 });
    await flush();

    expect(update.mock.calls).toEqual([[{ requests: 70 }]]);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it("does not end loading while the current period is pending", async () => {
    const first = deferred();
    const last = deferred();
    vi.stubGlobal("fetch", vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise));
    const update = vi.fn();
    const settled = vi.fn();
    const dispose = loadUsagePeriod("today", update, settled);
    dispose();
    const stop = loadUsagePeriod("30d", update, settled);
    first.resolve(Response.json({ requests: 1 }));
    await flush();
    expect(settled).not.toHaveBeenCalled();
    stop();
    last.resolve(Response.json({ requests: 2 }));
    await flush();
    expect(update).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
  });

  it.each(["network", "http", "json"])("clears stale totals after a current %s error", async (kind) => {
    const fetch = vi.fn();
    if (kind === "network") fetch.mockRejectedValue(new Error("offline"));
    else fetch.mockResolvedValue(new Response("invalid", { status: kind === "http" ? 500 : 200 }));
    vi.stubGlobal("fetch", fetch);
    const update = vi.fn();
    const settled = vi.fn();
    loadUsagePeriod("7d", update, settled);
    await flush();
    expect(update).toHaveBeenCalledExactlyOnceWith(null);
    expect(settled).toHaveBeenCalledOnce();
  });
});
