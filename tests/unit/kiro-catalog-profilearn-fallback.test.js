import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  refreshKiroToken: vi.fn(),
}));

vi.mock("../../open-sse/services/tokenRefresh.js", () => ({
  refreshKiroToken: mocks.refreshKiroToken,
}));

import {
  resolveKiroModels,
  clearKiroModelCache,
} from "../../open-sse/services/kiroModels.js";
import { KIRO_DEFAULT_PROFILE_ARNS } from "../../open-sse/config/kiroConstants.js";

const STORED_ARN =
  "arn:aws:codewhisperer:eu-central-1:123456789012:profile/CUSTOMPROFILE";

function mockResponse(status = 200, body = { models: [{ modelId: "deepseek-3.2", modelName: "DeepSeek 3.2" }] }) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe("Kiro ListAvailableModels profileArn fallback and SSRF guards", () => {
  beforeEach(() => {
    clearKiroModelCache();
    mocks.refreshKiroToken.mockReset();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("falls back to the builder-id default profileArn when builder-id profileArn is null", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(mockResponse());
    const result = await resolveKiroModels(
      {
        accessToken: "tok-bi",
        providerSpecificData: { authMethod: "builder-id", profileArn: null, region: "us-east-1" },
      },
      { forceRefresh: true }
    );
    expect(result).not.toBeNull();
    const [url, init] = fetchMock.mock.calls[0];
    const u = new URL(url);
    expect(u.hostname).toBe("q.us-east-1.amazonaws.com");
    expect(u.searchParams.get("origin")).toBe("AI_EDITOR");
    expect(u.searchParams.get("profileArn")).toBe(KIRO_DEFAULT_PROFILE_ARNS["builder-id"]);
    expect(init.headers.TokenType).toBeUndefined();
    expect(init.redirect).toBe("error");
  });

  it("defaults missing authMethod with null profileArn to builder-id default profileArn", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(mockResponse());
    await resolveKiroModels(
      { accessToken: "tok-undef", providerSpecificData: { profileArn: null } },
      { forceRefresh: true }
    );
    const u = new URL(fetchMock.mock.calls[0][0]);
    expect(u.searchParams.get("profileArn")).toBe(KIRO_DEFAULT_PROFILE_ARNS["builder-id"]);
  });

  it.each(["google", "github"])("falls back to the social default profileArn for %s", async (authMethod) => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(mockResponse());
    await resolveKiroModels(
      { accessToken: `tok-${authMethod}`, providerSpecificData: { authMethod, profileArn: null } },
      { forceRefresh: true }
    );
    const u = new URL(fetchMock.mock.calls[0][0]);
    expect(u.searchParams.get("profileArn")).toBe(KIRO_DEFAULT_PROFILE_ARNS.social);
  });

  it("never invents a default profileArn for idc or external_idp when profileArn is missing", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(mockResponse());
    await resolveKiroModels(
      { accessToken: "tok-idc", providerSpecificData: { authMethod: "idc", profileArn: null } },
      { forceRefresh: true }
    );
    await resolveKiroModels(
      { accessToken: "tok-idp", providerSpecificData: { authMethod: "external_idp", profileArn: null } },
      { forceRefresh: true }
    );
    const [idcUrl, idcInit] = fetchMock.mock.calls[0];
    const [idpUrl, idpInit] = fetchMock.mock.calls[1];
    expect(new URL(idcUrl).searchParams.has("profileArn")).toBe(false);
    expect(idcInit.headers.TokenType).toBeUndefined();
    expect(new URL(idpUrl).searchParams.has("profileArn")).toBe(false);
    expect(idpInit.headers.TokenType).toBe("EXTERNAL_IDP");
  });

  it("keeps stored profileArn and eu-central-1 region for idc", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(mockResponse());
    await resolveKiroModels(
      {
        accessToken: "tok-idc-2",
        providerSpecificData: { authMethod: "idc", profileArn: STORED_ARN, region: "eu-central-1" },
      },
      { forceRefresh: true }
    );
    const u = new URL(fetchMock.mock.calls[0][0]);
    expect(u.hostname).toBe("q.eu-central-1.amazonaws.com");
    expect(u.searchParams.get("profileArn")).toBe(STORED_ARN);
  });

  it("honors whitelisted providerSpecificData.region when profileArn is absent", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(mockResponse());
    await resolveKiroModels(
      {
        accessToken: "tok-apikey-eu",
        providerSpecificData: { authMethod: "api_key", profileArn: null, region: "eu-central-1" },
      },
      { forceRefresh: true }
    );
    const u = new URL(fetchMock.mock.calls[0][0]);
    expect(u.hostname).toBe("q.eu-central-1.amazonaws.com");
    expect(u.searchParams.has("profileArn")).toBe(false);
  });

  it("blocks non-whitelisted profileArn regions from entering the request host (SSRF guard)", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(mockResponse());
    await resolveKiroModels(
      {
        accessToken: "tok-ssrf",
        providerSpecificData: {
          authMethod: "builder-id",
          profileArn: "arn:aws:codewhisperer:evil.example.com.attacker.tld:123456789012:profile/X",
        },
      },
      { forceRefresh: true }
    );
    const u = new URL(fetchMock.mock.calls[0][0]);
    expect(u.hostname).toBe("q.us-east-1.amazonaws.com");
  });

  it("uses an injected fetchImpl for catalog requests", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(mockResponse());
    const fetchImpl = vi.fn(async () => mockResponse());
    const result = await resolveKiroModels(
      { accessToken: "tok-custom", providerSpecificData: { authMethod: "builder-id", profileArn: null } },
      { forceRefresh: true, fetchImpl }
    );
    expect(result).not.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("preserves authMethod/providerSpecificData on 401 refresh retry and forwards proxyOptions", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(mockResponse(401, { message: "expired" }))
      .mockResolvedValueOnce(mockResponse(200));
    mocks.refreshKiroToken.mockResolvedValueOnce({
      accessToken: "tok-refreshed",
      refreshToken: "rt-2",
      expiresIn: 3600,
      providerSpecificData: { profileArn: STORED_ARN },
    });
    const proxyOptions = { connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.local:8080" };
    const onCredentialsRefreshed = vi.fn(async () => {});
    const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };

    const result = await resolveKiroModels(
      {
        accessToken: "tok-old",
        refreshToken: "rt-1",
        providerSpecificData: { authMethod: "external_idp", profileArn: null, region: "us-east-1" },
      },
      { forceRefresh: true, log, proxyOptions, onCredentialsRefreshed }
    );

    expect(result).not.toBeNull();
    expect(mocks.refreshKiroToken).toHaveBeenCalledWith("rt-1", expect.any(Object), log, proxyOptions);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [retryUrl, retryInit] = fetchMock.mock.calls[1];
    expect(new URL(retryUrl).searchParams.get("profileArn")).toBe(STORED_ARN);
    // authMethod survived providerSpecificData merge -> TokenType retained.
    expect(retryInit.headers.TokenType).toBe("EXTERNAL_IDP");
    expect(onCredentialsRefreshed).toHaveBeenCalled();
  });
});
