import { describe, expect, it } from "vitest";
import { toMuseCookies } from "open-sse/executors/muse-web/session.js";

// Chrome rejects the whole addCookies() batch with "Invalid cookie fields"
// when a `__Host-` cookie carries a dotted Domain, so Muse Web failed on every
// request once the web login captured `__Host-hatch_one_tap`.
describe("Muse Web __Host- cookies", () => {
  const header = "__Host-hatch_one_tap=tap; hatch_sess=session==; hatch_gw=gateway";

  it("seeds __Host- cookies host-only on muse.ai", () => {
    const hostCookie = toMuseCookies(header).find((c) => c.name === "__Host-hatch_one_tap");
    expect(hostCookie).toMatchObject({ value: "tap", domain: "muse.ai", path: "/", secure: true });
  });

  it("keeps the .muse.ai domain for every other cookie", () => {
    const others = toMuseCookies(header).filter((c) => !c.name.startsWith("__Host-"));
    expect(others.map((c) => [c.name, c.value, c.domain])).toEqual([
      ["hatch_sess", "session==", ".muse.ai"],
      ["hatch_gw", "gateway", ".muse.ai"],
    ]);
  });
});
