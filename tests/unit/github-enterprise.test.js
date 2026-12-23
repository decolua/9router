import { beforeEach, describe, expect, it, vi } from "vitest";

const proxyFetch = vi.hoisted(() => vi.fn());
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: proxyFetch }));

import { GithubExecutor } from "../../open-sse/executors/github.js";
import { clearCopilotModelCache, resolveCopilotModels } from "../../open-sse/services/copilotModels.js";
import { refreshCopilotToken } from "../../open-sse/services/tokenRefresh/providers.js";
import { getUsageForProvider } from "../../open-sse/services/usage.js";
import githubEnterprise from "../../src/lib/oauth/providers/github-enterprise.js";
import { USAGE_SUPPORTED_PROVIDERS } from "../../src/shared/constants/providers.js";
import { parseQuotaData } from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";

const tenant = "https://tenant.ghe.com";
const endpoint = "https://copilot-api.tenant.ghe.com/prefix";
const credentials = {
  accessToken: "fake-oauth",
  copilotToken: "fake-copilot",
  providerSpecificData: { enterpriseUrl: tenant, copilotToken: "fake-copilot", copilotApiEndpoint: endpoint },
};

beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  proxyFetch.mockReset();
  clearCopilotModelCache();
});

describe("GitHub Enterprise quota tracking", () => {
  const connection = { provider: "github-enterprise", ...credentials };

  it("discovers Enterprise accounts and fetches each tenant's quotas securely", async () => {
    expect(USAGE_SUPPORTED_PROVIDERS).toContain("github-enterprise");
    const data = {
      copilot_plan: "enterprise",
      quota_reset_date: "2027-01-01",
      quota_snapshots: {
        chat: { unlimited: true },
        premium_interactions: { entitlement: 100, remaining: 75, unlimited: false },
      },
    };
    proxyFetch.mockImplementation(() => Promise.resolve(Response.json(data)));
    const result = await getUsageForProvider(connection);
    await getUsageForProvider({
      ...connection,
      providerSpecificData: { enterpriseUrl: "https://other.ghe.com" },
    });

    expect(proxyFetch.mock.calls.map(([url]) => url)).toEqual([
      "https://api.tenant.ghe.com/copilot_internal/user",
      "https://api.other.ghe.com/copilot_internal/user",
    ]);
    expect(proxyFetch.mock.calls.every(([, options]) =>
      options.redirect === "error" && options.strictTls === true &&
      options.headers.Authorization === "token fake-oauth"
    )).toBe(true);
    expect(parseQuotaData("github-enterprise", result)).toEqual([
      { name: "chat", used: 0, total: 0, resetAt: "2027-01-01T00:00:00.000Z", unlimited: true },
      { name: "premium_interactions", used: 25, total: 100, resetAt: "2027-01-01T00:00:00.000Z", unlimited: false },
    ]);
  });

  it("does not send credentials for invalid tenants or through a relay", async () => {
    for (const enterpriseUrl of [undefined, "https://github.com", "https://tenant.ghe.com.evil.example"]) {
      await expect(getUsageForProvider({
        ...connection, providerSpecificData: { enterpriseUrl },
      })).rejects.toThrow();
    }
    await expect(getUsageForProvider(connection, { vercelRelayUrl: "https://relay.example" }))
      .rejects.toThrow("Vercel relay is not supported");
    expect(proxyFetch).not.toHaveBeenCalled();
  });

  it("reports missing or malformed quotas without inventing unlimited usage", async () => {
    proxyFetch.mockResolvedValueOnce(Response.json({ quota_snapshots: {} }));
    expect(await getUsageForProvider(connection)).toEqual({
      message: "Enterprise Copilot did not return quota data.",
    });
    proxyFetch.mockResolvedValueOnce(Response.json({ quota_snapshots: { chat: { remaining: 10 } } }));
    await expect(getUsageForProvider(connection)).rejects.toThrow("Invalid Enterprise quota snapshot: chat");
  });

  it("parses limited quotas and hides Enterprise error response bodies", async () => {
    proxyFetch.mockResolvedValueOnce(Response.json({
      monthly_quotas: { chat: 50 }, limited_user_quotas: { chat: 20 },
    }));
    const result = await getUsageForProvider(connection);
    expect(result.quotas).toEqual({ chat: { used: 20, total: 50, unlimited: false, resetAt: null } });
    proxyFetch.mockResolvedValueOnce(new Response("sensitive upstream details", { status: 403 }));
    await expect(getUsageForProvider(connection)).rejects.toThrow("HTTP 403");
    proxyFetch.mockResolvedValueOnce(new Response("sensitive upstream details", { status: 403 }));
    await expect(getUsageForProvider(connection)).rejects.not.toThrow("sensitive upstream details");
  });

  it("preserves the GitHub.com usage endpoint and parser behavior", async () => {
    proxyFetch.mockResolvedValueOnce(Response.json({
      quota_snapshots: { chat: { entitlement: 100, remaining: 80, unlimited: false } },
    }));
    const result = await getUsageForProvider({ provider: "github", accessToken: "fake-oauth" });
    expect(proxyFetch.mock.calls[0][0]).toBe("https://api.github.com/copilot_internal/user");
    expect(parseQuotaData("github", result)[0]).toMatchObject({ name: "chat", used: 20, total: 100 });
  });
});

describe("GitHub Enterprise Copilot", () => {
  it("uses the tenant device endpoints and keeps the tenant with the connection", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        device_code: "device", user_code: "code", verification_uri: `${tenant}/login/device`,
      }))
      .mockResolvedValueOnce(Response.json({ access_token: "fake-oauth" }))
      .mockResolvedValueOnce(Response.json({ id: 5, login: "test" }));
    vi.stubGlobal("fetch", fetch);
    proxyFetch.mockResolvedValueOnce(Response.json({
      token: "fake-copilot", expires_at: 3000000000, endpoints: { api: endpoint },
    }));

    const device = await githubEnterprise.requestDeviceCode(githubEnterprise.config, null, { enterpriseUrl: tenant });
    const poll = await githubEnterprise.pollToken(githubEnterprise.config, device.device_code, null, device);
    const extra = await githubEnterprise.postExchange(poll.data, device);
    const mapped = githubEnterprise.mapTokens(poll.data, extra);

    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `${tenant}/login/device/code`, `${tenant}/login/oauth/access_token`, "https://api.tenant.ghe.com/user",
    ]);
    expect(proxyFetch.mock.calls[0][0]).toBe("https://api.tenant.ghe.com/copilot_internal/v2/token");
    expect(mapped.providerSpecificData).toMatchObject({ enterpriseUrl: tenant, copilotApiEndpoint: endpoint });
    expect(fetch.mock.calls.every(([, options]) => options.redirect === "error")).toBe(true);
  });

  it("rejects a device response pointing outside the tenant", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      device_code: "device", user_code: "code", verification_uri: "https://evil.example/login/device",
    })));
    await expect(githubEnterprise.requestDeviceCode(githubEnterprise.config, null, { enterpriseUrl: tenant }))
      .rejects.toThrow("Invalid enterprise device authorization response");
  });

  it("routes chat, responses and messages to the connection endpoint", async () => {
    const exec = new GithubExecutor("github-enterprise");
    proxyFetch.mockResolvedValue(new Response("not supported", { status: 400 }));
    const body = { messages: [{ role: "user", content: "hello" }] };
    await exec.execute({ model: "gpt-5.5", body, stream: false, credentials });
    await exec.executeWithResponsesEndpoint({ model: "gpt-5.5", body, stream: false, credentials });
    await exec.executeWithMessagesEndpoint({ model: "claude-sonnet-5.5", body, stream: true, credentials });
    expect(proxyFetch.mock.calls.map(([url]) => url)).toEqual([
      `${endpoint}/chat/completions`, `${endpoint}/responses`, `${endpoint}/v1/messages`,
    ]);
    expect(proxyFetch.mock.calls.every(([, options]) => options.redirect === "error" && options.strictTls === true)).toBe(true);
    expect(() => exec.buildUrl("gpt", false, 0, { providerSpecificData: { enterpriseUrl: tenant } })).toThrow();
    expect(() => exec.buildHeaders({ accessToken: "fake-oauth" })).toThrow("Missing enterprise Copilot token");
  });

  it("does not share Responses routing decisions across Enterprise endpoints", async () => {
    const exec = new GithubExecutor("github-enterprise");
    const otherCredentials = {
      ...credentials,
      providerSpecificData: {
        ...credentials.providerSpecificData,
        enterpriseUrl: "https://other.ghe.com",
        copilotApiEndpoint: "https://copilot-api.other.ghe.com",
      },
    };
    proxyFetch
      .mockResolvedValueOnce(new Response("The requested model is not supported", { status: 400 }))
      .mockResolvedValueOnce(new Response("", { status: 400 }))
      .mockResolvedValueOnce(new Response("other error", { status: 400 }));
    const body = { messages: [{ role: "user", content: "hello" }] };

    await exec.execute({ model: "gpt-5.5", body, stream: false, credentials });
    await exec.execute({ model: "gpt-5.5", body, stream: false, credentials: otherCredentials });
    expect(proxyFetch.mock.calls.map(([url]) => url)).toEqual([
      `${endpoint}/chat/completions`, `${endpoint}/responses`,
      "https://copilot-api.other.ghe.com/chat/completions",
    ]);
  });

  it("isolates token refresh by tenant and rejects missing or unsafe endpoints", async () => {
    proxyFetch
      .mockResolvedValueOnce(Response.json({ token: "a", expires_at: 3000000000, endpoints: { api: endpoint } }))
      .mockResolvedValueOnce(Response.json({
        token: "b", expires_at: 3000000000, endpoints: { api: "https://copilot-api.other.ghe.com" },
      }))
      .mockResolvedValueOnce(Response.json({ token: "c", expires_at: 3000000000 }));
    const a = await refreshCopilotToken("same-fake-oauth", null, { enterpriseUrl: tenant });
    const b = await refreshCopilotToken("same-fake-oauth", null, { enterpriseUrl: "https://other.ghe.com" });
    const c = await refreshCopilotToken("another-fake-oauth", null, { enterpriseUrl: tenant });
    expect(a.apiEndpoint).toBe(endpoint);
    expect(b.apiEndpoint).toBe("https://copilot-api.other.ghe.com");
    expect(c).toBeNull();
    expect(proxyFetch.mock.calls).toHaveLength(3);
    await expect(refreshCopilotToken("fake", null, { enterpriseUrl: undefined })).rejects.toThrow();
  });

  it("preserves rotated OAuth credentials when a Copilot exchange fails", async () => {
    const exec = new GithubExecutor("github-enterprise");
    proxyFetch
      .mockResolvedValueOnce(new Response("", { status: 401 }))
      .mockResolvedValueOnce(Response.json({ access_token: "new-fake-oauth", refresh_token: "new-fake-refresh" }))
      .mockResolvedValueOnce(new Response("", { status: 403 }));
    const result = await exec.refreshCredentials({
      ...credentials, accessToken: "expired-fake-oauth", refreshToken: "old-fake-refresh",
    });

    expect(result).toMatchObject({ accessToken: "new-fake-oauth", refreshToken: "new-fake-refresh" });
    expect(result.copilotToken).toBeUndefined();
    expect(exec.buildHeaders({ ...credentials, accessToken: result.accessToken }).Authorization)
      .toBe("Bearer fake-copilot");
  });

  it("does not send Enterprise credentials to a Vercel relay", async () => {
    const exec = new GithubExecutor("github-enterprise");
    const proxyOptions = { vercelRelayUrl: "https://relay.example" };
    await expect(exec.execute({
      model: "gpt-5.5", body: { messages: [] }, credentials, proxyOptions,
    })).rejects.toThrow("Vercel relay");
    await expect(refreshCopilotToken("fake-oauth", null, { enterpriseUrl: tenant, proxyOptions }))
      .rejects.toThrow("Vercel relay");
    expect(proxyFetch).not.toHaveBeenCalled();
  });

  it("refreshes model credentials and retries against the new endpoint", async () => {
    const updatedEndpoint = "https://copilot-api.tenant.ghe.com/new-prefix";
    proxyFetch
      .mockResolvedValueOnce(new Response("", { status: 401 }))
      .mockResolvedValueOnce(Response.json({
        token: "new-fake-token", expires_at: 3000000000, endpoints: { api: updatedEndpoint },
      }))
      .mockResolvedValueOnce(Response.json({ data: [
        { id: "enabled", name: "Enabled", capabilities: { type: "chat" }, policy: { state: "enabled" } },
        { id: "disabled", capabilities: { type: "chat" }, policy: { state: "disabled" } },
      ] }));
    const onCredentialsRefreshed = vi.fn();
    const result = await resolveCopilotModels({ ...credentials, accessToken: "models-oauth" }, {
      enterprise: true, onCredentialsRefreshed,
    });
    expect(result.models).toEqual([{ id: "enabled", name: "Enabled" }]);
    expect(proxyFetch.mock.calls.map(([url]) => url)).toEqual([
      `${endpoint}/models`, "https://api.tenant.ghe.com/copilot_internal/v2/token", `${updatedEndpoint}/models`,
    ]);
    expect(onCredentialsRefreshed).toHaveBeenCalledWith(expect.objectContaining({ copilotApiEndpoint: updatedEndpoint }));
    expect(proxyFetch.mock.calls.every(([, options]) => options.strictTls === true)).toBe(true);
  });

  it("keeps model caches separate for connections even when tokens match", async () => {
    proxyFetch
      .mockResolvedValueOnce(Response.json({ data: [{ id: "model-a", capabilities: { type: "chat" } }] }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: "model-b", capabilities: { type: "chat" } }] }));
    const a = await resolveCopilotModels({ ...credentials, id: "a" }, { enterprise: true });
    const b = await resolveCopilotModels({ ...credentials, id: "b" }, { enterprise: true });
    expect(a.models.map((model) => model.id)).toEqual(["model-a"]);
    expect(b.models.map((model) => model.id)).toEqual(["model-b"]);
    expect(proxyFetch).toHaveBeenCalledTimes(2);
  });

  it("fails closed if refreshed Enterprise model credentials cannot be saved", async () => {
    proxyFetch
      .mockResolvedValueOnce(new Response("", { status: 401 }))
      .mockResolvedValueOnce(Response.json({
        token: "new-fake-token", expires_at: 3000000000, endpoints: { api: endpoint },
      }));
    const result = await resolveCopilotModels({
      ...credentials, id: "persistence-failure", accessToken: "fake-persistence-oauth",
    }, {
      enterprise: true,
      onCredentialsRefreshed: async () => { throw new Error("Save failed"); },
    });
    expect(result).toBeNull();
    expect(proxyFetch).toHaveBeenCalledTimes(2);
  });

  it("preserves github.com model refresh when the first token expires", async () => {
    proxyFetch
      .mockResolvedValueOnce(new Response("", { status: 401 }))
      .mockResolvedValueOnce(Response.json({ token: "new-fake-token", expires_at: 3000000000 }))
      .mockResolvedValueOnce(Response.json({ data: [
        { id: "enabled", capabilities: { type: "chat" }, policy: { state: "enabled" } },
      ] }));

    const result = await resolveCopilotModels({
      accessToken: "fake-github-oauth",
      providerSpecificData: { copilotToken: "old-fake-token" },
    });

    expect(result.models).toEqual([{ id: "enabled", name: "enabled" }]);
    expect(proxyFetch.mock.calls.map(([url]) => url)).toEqual([
      "https://api.githubcopilot.com/models", "https://api.github.com/copilot_internal/v2/token",
      "https://api.githubcopilot.com/models",
    ]);
  });
});
