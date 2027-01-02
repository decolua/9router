import { describe, expect, it } from "vitest";

import {
  EDGEONE_GATEWAY_HOST,
  EDGEONE_PROBE_MODEL,
  createEdgeOneChatProbe,
  isEdgeOneGatewayHost,
  isEdgeOneProbeAccepted,
} from "../../open-sse/services/edgeone.js";

describe("isEdgeOneGatewayHost", () => {
  it("matches the EdgeOne AI Gateway host in any base URL position", () => {
    expect(isEdgeOneGatewayHost("https://ai-gateway.edgeone.link/v1")).toBe(true);
    expect(isEdgeOneGatewayHost("https://ai-gateway.edgeone.link")).toBe(true);
    expect(isEdgeOneGatewayHost("https://ai-gateway.edgeone.link/v1/")).toBe(true);
  });

  it("rejects other hosts and malformed URLs", () => {
    expect(isEdgeOneGatewayHost("https://api.openai.com/v1")).toBe(false);
    expect(isEdgeOneGatewayHost("https://edgeone.link.evil.example.com/v1")).toBe(false);
    expect(isEdgeOneGatewayHost("")).toBe(false);
    expect(isEdgeOneGatewayHost(null)).toBe(false);
    expect(isEdgeOneGatewayHost("not a url")).toBe(false);
  });
});

describe("createEdgeOneChatProbe", () => {
  it("builds a one-token chat completion against the /chat/completions route", () => {
    const { url, options } = createEdgeOneChatProbe("https://ai-gateway.edgeone.link/v1/", "ek-test");
    expect(url).toBe("https://ai-gateway.edgeone.link/v1/chat/completions");
    expect(options.method).toBe("POST");
    expect(options.headers.Authorization).toBe("Bearer ek-test");
    expect(options.headers["Content-Type"]).toBe("application/json");
    const body = JSON.parse(options.body);
    expect(body.model).toBe(EDGEONE_PROBE_MODEL);
    expect(body.max_tokens).toBe(1);
    expect(body.messages).toEqual([{ role: "user", content: "ping" }]);
  });
});

describe("isEdgeOneProbeAccepted", () => {
  it("only rejects definitive auth failures", () => {
    expect(isEdgeOneProbeAccepted(200)).toBe(true);
    expect(isEdgeOneProbeAccepted(400)).toBe(true);
    expect(isEdgeOneProbeAccepted(429)).toBe(true);
    expect(isEdgeOneProbeAccepted(401)).toBe(false);
    expect(isEdgeOneProbeAccepted(403)).toBe(false);
  });
});

describe("constants", () => {
  it("targets the documented gateway host", () => {
    expect(EDGEONE_GATEWAY_HOST).toBe("ai-gateway.edgeone.link");
    expect(typeof EDGEONE_PROBE_MODEL).toBe("string");
    expect(EDGEONE_PROBE_MODEL.length).toBeGreaterThan(0);
  });
});
