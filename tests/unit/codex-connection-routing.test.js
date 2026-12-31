import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getExecutor } from "open-sse/executors/index.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { refreshTokenByProvider } from "open-sse/services/tokenRefresh.js";
import { checkAndRefreshToken } from "@/sse/services/tokenRefresh.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { updateProviderConnection } from "@/lib/localDb.js";

vi.mock("open-sse/utils/proxyFetch.js", async original => ({
  ...await original(), proxyAwareFetch: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: vi.fn() }));
vi.mock("@/lib/localDb.js", () => ({
  getProviderConnectionById: vi.fn(async () => null), updateProviderConnection: vi.fn(async () => ({})),
}));

const route = { proxyPoolId: "pool", strictProxy: true, connectionProxyEnabled: true,
  connectionProxyUrl: "http://example.test:3100" };
const success = () => Response.json({ access_token: "rotated", refresh_token: "new", expires_in: 3600 });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn(async () => success()));
  proxyAwareFetch.mockImplementation(async () => success());
  resolveConnectionProxyConfig.mockResolvedValue(route);
});
afterEach(() => vi.unstubAllGlobals());

it("honors the resolved usage route on an executor refresh", async () => {
  const tokens = await getExecutor("codex").refreshCredentials({ refreshToken: "quota" }, null, route);
  expect(tokens.accessToken).toBe("rotated");
  expect(proxyAwareFetch).toHaveBeenCalledWith(expect.stringMatching(/^https:/),
    expect.objectContaining({ method: "POST", redirect: "error" }), expect.objectContaining(route));
  expect(fetch).not.toHaveBeenCalled();
});

it("uses the connection route when invoked from chat without an explicit override", async () => {
  await refreshTokenByProvider("codex", {
    refreshToken: "on-demand", providerSpecificData: { ...route, connectionProxyPoolId: "selected" },
  });
  expect(proxyAwareFetch.mock.calls[0]?.[2]).toMatchObject({ strictProxy: true, proxyPoolId: "selected" });
  expect(fetch).not.toHaveBeenCalled();
});

it("resolves the stored pool on scheduled refresh without persisting transport details", async () => {
  const data = { proxyPoolId: "pool" };
  const result = await checkAndRefreshToken("codex", {
    connectionId: "abc", refreshToken: "scheduled", providerSpecificData: data,
  }, { force: true });
  expect(result.accessToken).toBe("rotated");
  expect(resolveConnectionProxyConfig).toHaveBeenCalledWith(data);
  expect(proxyAwareFetch.mock.calls[0]?.[2]).toMatchObject(route);
  expect(JSON.stringify(updateProviderConnection.mock.calls)).not.toContain("example.test");
  expect(fetch).not.toHaveBeenCalled();
});

it("does not make a direct retry when the configured route fails", async () => {
  proxyAwareFetch.mockRejectedValueOnce(new Error("private diagnostic"));
  const log = { error: vi.fn() };
  const result = await refreshTokenByProvider("codex", { refreshToken: "offline", proxyOptions: route }, log);
  expect(result).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  expect(JSON.stringify(log.error.mock.calls)).not.toContain("private diagnostic");
});

it("preserves strict intent when the pool has no currently usable endpoint", async () => {
  const config = { proxyPoolId: "offline", strictProxy: true, connectionProxyEnabled: false };
  proxyAwareFetch.mockRejectedValueOnce(new Error("offline"));
  expect(await refreshTokenByProvider("codex", { refreshToken: "inactive", proxyOptions: config })).toBeNull();
  expect(proxyAwareFetch.mock.calls[0][2]).toMatchObject(config);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([{ source: "error" }, { vercelRelayUrl: "https://example.test/relay" }])(
  "never sends a rotating token on a failed lookup or via a URL-rewriting relay", async config => {
    const result = await refreshTokenByProvider("codex", { refreshToken: JSON.stringify(config), proxyOptions: config });
    expect(result).toBeNull();
    expect(proxyAwareFetch).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

it("keeps the existing unconfigured refresh path", async () => {
  const result = await refreshTokenByProvider("codex", { refreshToken: "plain" });
  expect(result.refreshToken).toBe("new");
  expect(fetch).toHaveBeenCalledOnce();
  expect(proxyAwareFetch).not.toHaveBeenCalled();
});
