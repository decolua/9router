import { describe, expect, it } from "vitest";
import {
  appendCopilotPath,
  copilotEnterpriseEndpoint,
  enterpriseApiUrl,
  normalizeEnterpriseUrl,
} from "../../open-sse/services/githubEnterprise.js";

describe("GitHub Enterprise URL handling", () => {
  it("normalizes the tenant and preserves the API path prefix", () => {
    const tenant = normalizeEnterpriseUrl(" https://EXAMPLE-TENANT.ghe.com/ ");
    expect(tenant).toBe("https://example-tenant.ghe.com");
    expect(enterpriseApiUrl(tenant)).toBe("https://api.example-tenant.ghe.com");
    const endpoint = copilotEnterpriseEndpoint(tenant, "https://copilot-api.example-tenant.ghe.com/prefix/");
    expect(appendCopilotPath(endpoint, "/chat/completions"))
      .toBe("https://copilot-api.example-tenant.ghe.com/prefix/chat/completions");
  });

  it.each([
    "http://tenant.ghe.com",
    "https://tenant.ghe.com.evil.example",
    "https://user@tenant.ghe.com",
    "https://tenant.ghe.com:444",
    "https://tenant.ghe.com/path",
    "https://api.tenant.ghe.com",
    "https://tenant.ghe.com?x=1",
  ])("rejects unsafe tenant URL %s", (url) => {
    expect(() => normalizeEnterpriseUrl(url)).toThrow();
  });

  it.each([
    "http://copilot-api.tenant.ghe.com",
    "https://copilot-api.tenant.ghe.com.evil.example",
    "https://copilot-api.other.ghe.com",
    "https://pages.tenant.ghe.com",
    "https://user@copilot-api.tenant.ghe.com",
    "https://copilot-api.tenant.ghe.com:444",
    "https://copilot-api.tenant.ghe.com/?token=secret",
  ])("rejects unsafe Copilot endpoint %s", (endpoint) => {
    expect(() => copilotEnterpriseEndpoint("https://tenant.ghe.com", endpoint)).toThrow();
  });
});
