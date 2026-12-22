// OpenDesign Go device sign-in: one approval returns both the runtime key
// (model traffic) and the control key (quota reads). The control key never
// shows in the vendor's web console, so this flow is the only automatic path.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: vi.fn(),
  default: vi.fn(),
}));

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import opendesignProvider from "../../src/lib/oauth/providers/opendesign.js";
import { getProvider, pollForToken } from "../../src/lib/oauth/providers";
import { getUsageForProvider } from "../../open-sse/services/usage.js";
import { PROVIDERS } from "../../open-sse/providers/index.js";
import { AI_PROVIDERS } from "../../src/shared/constants/providers.js";

const API_BASE = "https://amr-api.open-design.ai/api/v1";
const DEVICE_URL = `${API_BASE}/cli/device-authorizations`;
const WORKSPACES_CURRENT_URL = `${API_BASE}/workspaces/current`;
const WORKSPACES_URL = `${API_BASE}/workspaces`;
const WS = "c9cvnjeqq8watiii2r7p3k6g";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const DEVICE = {
  deviceId: "device-1",
  deviceSecret: "device-secret-1",
  userCode: "ABC123",
  activationUrl: "https://open-design.ai/device",
  pollIntervalSeconds: 2,
  expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
};

const APPROVED = {
  status: "approved",
  runtimeKey: "sk-amr-runtime",
  controlKey: "vela_ctrl_control",
  user: { email: "user@example.com" },
};

function stubFetch(handler) {
  const calls = [];
  const fn = vi.fn(async (url, init = {}) => {
    const entry = { url: String(url), method: init.method || "GET", init };
    calls.push(entry);
    return handler(String(url), init, entry);
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

describe("opendesign-go registry (oauth + apikey)", () => {
  it("keeps the API-key mode and adds device sign-in", () => {
    const entry = AI_PROVIDERS["opendesign-go"];
    expect(entry.authModes).toEqual(["oauth", "apikey"]);
    expect(entry.hasOAuth).toBe(true);
    expect(entry.usageCredential.fields[0].key).toBe("opendesignControlKey");
    expect(entry.usageCredential.fields[0].secret).toBe(true);
  });

  it("is wired into the generic OAuth provider registry", () => {
    expect(getProvider("opendesign-go")).toBe(opendesignProvider);
    expect(opendesignProvider.flowType).toBe("device_code");
  });

  it("keeps the model-plane transport untouched", () => {
    expect(PROVIDERS["opendesign-go"].baseUrl).toBe(
      "https://amr-link.open-design.ai/v1/chat/completions",
    );
  });
});

describe("OpenDesign device authorization", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("starts a sign-in and maps the vendor shape onto the generic contract", async () => {
    const calls = stubFetch(() => jsonResponse(DEVICE));

    const data = await opendesignProvider.requestDeviceCode({});

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(DEVICE_URL);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].init.headers["user-agent"]).toMatch(/^open-design-cli\//);
    const body = JSON.parse(calls[0].init.body);
    expect(body.profile).toBe("prod");
    expect(body.cliVersion).toBe("9router");
    expect(typeof body.host).toBe("string");

    expect(data.device_code).toBe("device-1");
    expect(data.user_code).toBe("ABC123");
    expect(data.verification_uri).toBe("https://open-design.ai/device");
    expect(data.verification_uri_complete).toBe("https://open-design.ai/device");
    expect(data.interval).toBe(2);
    expect(data.expires_in).toBeGreaterThan(0);
    expect(data._deviceSecret).toBe("device-secret-1");
  });

  it("retries a transient control-plane failure before giving up", async () => {
    let attempt = 0;
    const calls = stubFetch(() => {
      attempt += 1;
      return attempt === 1 ? jsonResponse({ error: "unavailable" }, 503) : jsonResponse(DEVICE);
    });

    const data = await opendesignProvider.requestDeviceCode({});

    expect(calls).toHaveLength(2);
    expect(data.device_code).toBe("device-1");
  });

  it("surfaces a settled failure with its status", async () => {
    stubFetch(() => jsonResponse({ message: "nope" }, 400));

    await expect(opendesignProvider.requestDeviceCode({})).rejects.toThrow(/HTTP 400/);
  });

  it("rejects a response without device credentials", async () => {
    stubFetch(() => jsonResponse({ deviceId: "only-id" }));

    await expect(opendesignProvider.requestDeviceCode({})).rejects.toThrow(/missing device credentials/);
  });
});

describe("OpenDesign token poll", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("needs the short-lived device secret", async () => {
    const result = await opendesignProvider.pollToken({}, "device-1", null, {});
    expect(result.ok).toBe(false);
    expect(result.data.error).toBe("missing_device_secret");
  });

  it("returns both keys once approved", async () => {
    const calls = stubFetch(() => jsonResponse(APPROVED));

    const result = await opendesignProvider.pollToken({}, "device-1", null, {
      _deviceSecret: "device-secret-1",
    });

    expect(calls[0].url).toBe(`${DEVICE_URL}/device-1/token`);
    expect(JSON.parse(calls[0].init.body)).toEqual({ deviceSecret: "device-secret-1" });
    expect(result.ok).toBe(true);
    expect(result.data.access_token).toBe("sk-amr-runtime");
    expect(result.data.controlKey).toBe("vela_ctrl_control");
    expect(result.data._userEmail).toBe("user@example.com");
  });

  it("accepts the key names used by other vendor clients", async () => {
    stubFetch(() => jsonResponse({ apiKey: "sk-amr-alt", controlKey: "vela_ctrl_alt" }));

    const result = await opendesignProvider.pollToken({}, "device-1", null, {
      _deviceSecret: "device-secret-1",
    });

    expect(result.data.access_token).toBe("sk-amr-alt");
    expect(result.data.controlKey).toBe("vela_ctrl_alt");
  });

  it("keeps polling while the device is pending", async () => {
    stubFetch(() => jsonResponse({ status: "pending" }));

    const result = await opendesignProvider.pollToken({}, "device-1", null, {
      _deviceSecret: "device-secret-1",
    });

    expect(result.ok).toBe(true);
    expect(result.data.error).toBe("authorization_pending");
  });

  it("keeps polling after a transient 5xx outlives its retries", async () => {
    const calls = stubFetch(() => jsonResponse({ error: "unavailable" }, 503));

    const result = await opendesignProvider.pollToken({}, "device-1", null, {
      _deviceSecret: "device-secret-1",
    });

    expect(calls.length).toBe(3);
    expect(result.data.error).toBe("authorization_pending");
  });

  it("stops on an expired or denied approval", async () => {
    stubFetch(() => jsonResponse({ status: "denied" }));

    const result = await opendesignProvider.pollToken({}, "device-1", null, {
      _deviceSecret: "device-secret-1",
    });

    expect(result.ok).toBe(false);
    expect(result.data.error).toBe("access_denied");
  });

  it("stops on a rejected device secret", async () => {
    stubFetch(() => jsonResponse({ error: "unauthorized" }, 401));

    const result = await opendesignProvider.pollToken({}, "device-1", null, {
      _deviceSecret: "wrong",
    });

    expect(result.ok).toBe(false);
    expect(result.data.error).toBe("expired_token");
  });

  it("does not save a control key without a runtime key", async () => {
    stubFetch(() => jsonResponse({ controlKey: "vela_ctrl_control" }));

    const result = await opendesignProvider.pollToken({}, "device-1", null, {
      _deviceSecret: "device-secret-1",
    });

    expect(result.ok).toBe(false);
    expect(result.fatal).toBe(true);
    expect(result.data.error).toBe("no_runtime_key");
  });
});

describe("OpenDesign workspace discovery", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads the active workspace from the control plane", async () => {
    const calls = stubFetch((url) => {
      if (url === WORKSPACES_CURRENT_URL) {
        return jsonResponse({ activeWorkspaceId: WS });
      }
      throw new Error(`unexpected ${url}`);
    });

    const extra = await opendesignProvider.postExchange({ controlKey: "vela_ctrl_control" });

    expect(calls[0].init.headers.authorization).toBe("Bearer vela_ctrl_control");
    expect(extra).toEqual({ workspaceId: WS });
  });

  it("falls back to the workspace list when /current is unavailable", async () => {
    stubFetch((url) => {
      if (url === WORKSPACES_CURRENT_URL) return jsonResponse({ error: "not found" }, 404);
      if (url === WORKSPACES_URL) return jsonResponse({ items: [{ workspaceId: WS }] });
      throw new Error(`unexpected ${url}`);
    });

    const extra = await opendesignProvider.postExchange({ controlKey: "vela_ctrl_control" });

    expect(extra).toEqual({ workspaceId: WS });
  });

  it("refuses to guess when the key sees several workspaces", async () => {
    stubFetch((url) => {
      if (url === WORKSPACES_CURRENT_URL) return jsonResponse({ error: "not found" }, 404);
      if (url === WORKSPACES_URL) {
        return jsonResponse({ items: [{ workspaceId: "ws-a" }, { workspaceId: "ws-b" }] });
      }
      throw new Error(`unexpected ${url}`);
    });

    const extra = await opendesignProvider.postExchange({ controlKey: "vela_ctrl_control" });

    expect(extra).toBeNull();
  });

  it("does not call the control plane without a control key", async () => {
    const calls = stubFetch(() => jsonResponse({}));

    const extra = await opendesignProvider.postExchange({ access_token: "sk-amr-runtime" });

    expect(calls).toHaveLength(0);
    expect(extra).toBeNull();
  });
});

describe("OpenDesign connection mapping", () => {
  it("stores the runtime key as the credential and the control key beside it", () => {
    const tokens = opendesignProvider.mapTokens(
      { access_token: "sk-amr-runtime", controlKey: "vela_ctrl_control", _userEmail: "u@e.c" },
      { workspaceId: WS },
    );

    expect(tokens.accessToken).toBe("sk-amr-runtime");
    expect(tokens.refreshToken).toBeNull();
    expect(tokens.email).toBe("u@e.c");
    expect(tokens.providerSpecificData).toEqual({
      authMethod: "oauth",
      opendesignControlKey: "vela_ctrl_control",
      opendesignWorkspaceId: WS,
    });
    expect(tokens.apiKey).toBeUndefined();
  });

  it("omits absent optional fields", () => {
    const tokens = opendesignProvider.mapTokens({ access_token: "sk-amr-runtime" }, null);

    expect(tokens.providerSpecificData).toEqual({ authMethod: "oauth" });
  });
});

describe("OpenDesign sign-in through the generic OAuth pipeline", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("turns one approval into a connection carrying both keys", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        const href = String(url);
        if (href === `${DEVICE_URL}/device-1/token`) return jsonResponse(APPROVED);
        if (href === WORKSPACES_CURRENT_URL) return jsonResponse({ activeWorkspaceId: WS });
        throw new Error(`unexpected ${href}`);
      }),
    );

    const result = await pollForToken("opendesign-go", "device-1", null, {
      _deviceSecret: "device-secret-1",
    });

    expect(result.success).toBe(true);
    expect(result.tokens.accessToken).toBe("sk-amr-runtime");
    expect(result.tokens.providerSpecificData.opendesignControlKey).toBe("vela_ctrl_control");
    expect(result.tokens.providerSpecificData.opendesignWorkspaceId).toBe(WS);
  });

  it("reports a denied approval through the generic pipeline as a stop signal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ status: "denied" })),
    );

    const result = await pollForToken("opendesign-go", "device-1", null, {
      _deviceSecret: "device-secret-1",
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe("access_denied");
  });

  it("feeds the stored control key straight into the quota reader", async () => {
    const preflight = {
      schemaVersion: 1,
      workspaceId: WS,
      balanceUsd: "1.1000",
      codingPlan: {
        eligible: true,
        tier: "go",
        windows: [
          { durationSeconds: 18000, usedCredits: "32210", limitCredits: "50000", resetsAt: "2026-12-12T06:00:00.000Z" },
          { durationSeconds: 604800, usedCredits: "74282", limitCredits: "150000", resetsAt: "2026-12-15T00:00:00.000Z" },
        ],
      },
    };
    proxyAwareFetch.mockImplementation(async (url) => {
      const href = String(url);
      if (href === `${API_BASE}/workspaces/${WS}/billing/preflight`) return jsonResponse(preflight);
      if (href === `${API_BASE}/workspaces/${WS}/wallet/balance`) {
        return jsonResponse({ balanceUsd: "1.1000", workspaceId: WS });
      }
      throw new Error(`unexpected ${href}`);
    });

    const usage = await getUsageForProvider({
      provider: "opendesign-go",
      apiKey: "sk-amr-runtime",
      providerSpecificData: {
        opendesignControlKey: "vela_ctrl_control",
        opendesignWorkspaceId: WS,
      },
    });

    expect(usage.plan).toBe("OpenDesign Go");
    expect(usage.message).toBeUndefined();
    expect(usage.quotas["Session (5h)"].remainingPercentage).toBe(35.58);
    expect(usage.quotas["Weekly (7d)"].remainingPercentage).toBe(50.48);
    expect(usage.quotas["Balance ($)"].total).toBe(1.1);

    // The control-plane reads carry the control key, never the runtime key.
    for (const [url, init] of proxyAwareFetch.mock.calls) {
      expect(String(url)).toContain("amr-api.open-design.ai");
      expect(init.headers.Authorization).toBe("Bearer vela_ctrl_control");
    }
  });
});
