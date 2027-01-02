import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  resolveKiroModels,
  clearKiroModelCache,
} from "../../open-sse/services/kiroModels.js";

/**
 * Regression tests for #6000: Kiro API-key connections fail catalog refresh
 * with `ListAvailableModels 400: Invalid profileArn`.
 *
 * API-key credentials carry `providerSpecificData.authMethod === "api_key"`
 * and a null profileArn by design (see kiro-profile-arn.test.js). Every other
 * Kiro call site (executor, CreateResponse, usage, validateApiKey) identifies
 * such credentials with a `TokenType: API_KEY` header; the catalog fetch in
 * kiroModels.js did not, so upstream treated the request as an OAuth request
 * missing its profileArn and answered 400.
 */

const PROFILE_ARN =
  "arn:aws:codewhisperer:us-east-1:123456789012:profile/TESTPROFILE1";

function mockCatalogOk() {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({
      models: [
        {
          modelId: "claude-opus-5",
          modelName: "Claude Opus 5",
          rateMultiplier: 2.2,
          tokenLimits: { maxInputTokens: 200000 },
        },
      ],
    }),
    text: async () => "",
  });
}

describe("kiro catalog fetch TokenType (#6000)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearKiroModelCache();
  });
  afterEach(() => vi.restoreAllMocks());

  it("sends TokenType: API_KEY and omits profileArn for api_key credentials", async () => {
    const fetchMock = mockCatalogOk();

    const result = await resolveKiroModels(
      {
        accessToken: "api-key-token-6000-a",
        providerSpecificData: { authMethod: "api_key", profileArn: null },
      },
      { forceRefresh: true }
    );

    expect(result).not.toBeNull();
    expect(result.rawModels).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      "https://q.us-east-1.amazonaws.com/ListAvailableModels?origin=AI_EDITOR"
    );
    expect(url).not.toContain("profileArn");
    expect(init.method).toBe("GET");
    expect(init.headers.Authorization).toBe("Bearer api-key-token-6000-a");
    expect(init.headers.TokenType).toBe("API_KEY");
  });

  it("omits profileArn for api_key credentials even if one is stored", async () => {
    const fetchMock = mockCatalogOk();

    const result = await resolveKiroModels(
      {
        accessToken: "api-key-token-6000-b",
        providerSpecificData: { authMethod: "api_key", profileArn: PROFILE_ARN },
      },
      { forceRefresh: true }
    );

    expect(result).not.toBeNull();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).not.toContain("profileArn");
    expect(init.headers.TokenType).toBe("API_KEY");
  });

  it("keeps OAuth behaviour: profileArn param and no TokenType header", async () => {
    const fetchMock = mockCatalogOk();

    const result = await resolveKiroModels(
      {
        accessToken: "oauth-token-6000",
        refreshToken: "oauth-refresh-6000",
        providerSpecificData: { authMethod: "builder-id", profileArn: PROFILE_ARN },
      },
      { forceRefresh: true }
    );

    expect(result).not.toBeNull();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain(`profileArn=${encodeURIComponent(PROFILE_ARN)}`);
    expect(init.headers.Authorization).toBe("Bearer oauth-token-6000");
    expect(init.headers.TokenType).toBeUndefined();
  });

  it("sends TokenType: EXTERNAL_IDP for external_idp credentials, keeping profileArn", async () => {
    const fetchMock = mockCatalogOk();

    const result = await resolveKiroModels(
      {
        accessToken: "idp-token-6000",
        refreshToken: "idp-refresh-6000",
        providerSpecificData: { authMethod: "external_idp", profileArn: PROFILE_ARN },
      },
      { forceRefresh: true }
    );

    expect(result).not.toBeNull();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain(`profileArn=${encodeURIComponent(PROFILE_ARN)}`);
    expect(init.headers.TokenType).toBe("EXTERNAL_IDP");
    expect(init.headers["User-Agent"]).toContain("KiroIDE-");
  });

  it("omits KiroIDE identity headers for Builder ID credentials without profileArn", async () => {
    const fetchMock = mockCatalogOk();

    const result = await resolveKiroModels(
      {
        accessToken: "builder-id-token-no-profile",
        refreshToken: "builder-id-refresh-no-profile",
        providerSpecificData: { authMethod: "builder-id" },
      },
      { forceRefresh: true }
    );

    expect(result).not.toBeNull();
    expect(result.rawModels).toHaveLength(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      "https://q.us-east-1.amazonaws.com/ListAvailableModels?origin=AI_EDITOR"
    );
    expect(url).not.toContain("profileArn");
    expect(init.headers.Authorization).toBe("Bearer builder-id-token-no-profile");
    expect(init.headers.TokenType).toBeUndefined();
    expect(init.headers["User-Agent"]).toBeUndefined();
    expect(init.headers["x-amz-user-agent"]).toBeUndefined();
    expect(init.headers["x-amzn-kiro-agent-mode"]).toBe("vibe");
    expect(init.headers["x-amzn-codewhisperer-optout"]).toBe("true");
    expect(init.headers["amz-sdk-request"]).toBe("attempt=1; max=1");
    expect(init.headers["amz-sdk-invocation-id"]).toBeTruthy();
    expect(init.headers.Accept).toBe("application/json");
  });
});
