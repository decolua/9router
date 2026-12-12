import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  resolveAntigravityIdeVersion,
  getCachedAntigravityIdeVersion,
  getAntigravityIdeUserAgent,
  clearAntigravityVersionCaches,
  ANTIGRAVITY_VERSION_FAILURE_BACKOFF_MS,
} from "../../open-sse/services/antigravityVersion.js";

const feed = (versions) => async () => new Response(JSON.stringify(versions.map((version) => ({ version, execution_id: "1" }))));

describe("Antigravity hub version feed", () => {
  beforeEach(() => { clearAntigravityVersionCaches(); delete process.env.ANTIGRAVITY_HUB_CLIENT_VERSION; });
  afterEach(() => { vi.restoreAllMocks(); delete process.env.ANTIGRAVITY_HUB_CLIENT_VERSION; });

  it("follows the newest feed release and caches it", async () => {
    const fetchImpl = vi.fn(feed(["2.38.0", "2.39.0", "2.37.0"]));
    expect(await resolveAntigravityIdeVersion(fetchImpl)).toBe("2.39.0");
    expect(await resolveAntigravityIdeVersion(fetchImpl)).toBe("2.39.0");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(getCachedAntigravityIdeVersion()).toBe("2.39.0");
  });

  it("never reports less than the floor, even when the feed lags", async () => {
    expect(await resolveAntigravityIdeVersion(feed(["2.1.0"]))).toBe("2.38.0");
  });

  it("falls back to the floor on a failed lookup and does not retry inside the backoff", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = vi.fn(async () => new Response("nope", { status: 503 }));
    expect(await resolveAntigravityIdeVersion(fetchImpl)).toBe("2.38.0");
    expect(await resolveAntigravityIdeVersion(fetchImpl)).toBe("2.38.0");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(ANTIGRAVITY_VERSION_FAILURE_BACKOFF_MS).toBeGreaterThan(0);
  });

  it("lets a well-formed override win and ignores a malformed one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.ANTIGRAVITY_HUB_CLIENT_VERSION = "2.50.1";
    expect(await resolveAntigravityIdeVersion(feed(["2.39.0"]))).toBe("2.50.1");
    process.env.ANTIGRAVITY_HUB_CLIENT_VERSION = "v2.50-beta";
    expect(getCachedAntigravityIdeVersion()).toBe("2.38.0");
  });

  it("sends cl= only for a recorded build", async () => {
    expect(getAntigravityIdeUserAgent()).toBe("antigravity/hub/2.38.0 (aidev_client; os_type=darwin; arch=arm64; cl=1036773067)");
    await resolveAntigravityIdeVersion(feed(["2.39.0"]));
    expect(getAntigravityIdeUserAgent()).toBe("antigravity/hub/2.39.0 (aidev_client; os_type=darwin; arch=arm64)");
  });
});
