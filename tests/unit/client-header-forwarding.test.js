import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  extractForwardableClientHeaders,
  applyProviderHeaderOverrides,
} from "open-sse/utils/clientHeaderForwarding.js";
import { DefaultExecutor } from "open-sse/executors/default.js";
import { BaseExecutor } from "open-sse/executors/base.js";

describe("extractForwardableClientHeaders()", () => {
  it("strips hop-by-hop, framing, auth, proxy, and internal 9router headers", () => {
    const raw = {
      host: "localhost:20128",
      connection: "keep-alive, x-custom-hop",
      "keep-alive": "timeout=5",
      "proxy-connection": "keep-alive",
      "transfer-encoding": "chunked",
      upgrade: "websocket",
      "content-length": "1234",
      "content-type": "application/json",
      "accept-encoding": "gzip, deflate, br",
      authorization: "Bearer local-client-token",
      "x-api-key": "sk-local-client",
      "x-goog-api-key": "goog-local",
      cookie: "session=abc",
      forwarded: "for=127.0.0.1",
      "x-forwarded-for": "127.0.0.1",
      "x-forwarded-host": "localhost",
      "x-forwarded-proto": "http",
      "x-forwarded-port": "20128",
      "x-9router-token-saver": "off",
      "x-relay-target": "https://api.example.com",
      "x-custom-hop": "should-be-stripped",
      "user-agent": "claude-cli/2.1.335 (external, cli)",
      "x-app": "cli",
      "anthropic-beta": "claude-code-20250219,context-management-2025-06-27",
      "anthropic-dangerous-direct-browser-access": "true",
      "x-claude-code-session-id": "sess-123",
      "x-stainless-lang": "js",
      "x-stainless-package-version": "0.74.0",
      "x-stainless-os": "Linux",
      accept: "application/json",
      "x-bad-crlf": "bad\r\nInjected: 1",
      "x-empty": "",
    };

    const result = extractForwardableClientHeaders(raw);

    expect(result).toEqual({
      "user-agent": "claude-cli/2.1.335 (external, cli)",
      "x-app": "cli",
      "anthropic-beta": "claude-code-20250219,context-management-2025-06-27",
      "anthropic-dangerous-direct-browser-access": "true",
      "x-claude-code-session-id": "sess-123",
      "x-stainless-lang": "js",
      "x-stainless-package-version": "0.74.0",
      "x-stainless-os": "Linux",
      accept: "application/json",
    });
  });

  it("handles null/non-object inputs safely", () => {
    expect(extractForwardableClientHeaders(null)).toEqual({});
    expect(extractForwardableClientHeaders(undefined)).toEqual({});
    expect(extractForwardableClientHeaders([])).toEqual({});
  });
});

describe("applyProviderHeaderOverrides()", () => {
  const claudeCodeRawHeaders = {
    host: "localhost:20128",
    authorization: "Bearer local-9router-key",
    "x-api-key": "sk-9router-local",
    "user-agent": "claude-cli/2.1.335 (external, cli)",
    "x-app": "cli",
    "anthropic-beta": "claude-code-20250219,interleaved-thinking-2025-05-14",
    "anthropic-dangerous-direct-browser-access": "true",
    "x-claude-code-session-id": "sess-xyz",
    "x-stainless-lang": "js",
    "x-stainless-runtime-version": "v25.9.0",
    "x-9router-token-saver": "off",
  };

  it("forwards full Claude Code headers on anthropic-compatible-* non-Anthropic host when forwardClientHeaders is true", () => {
    const executor = new DefaultExecutor("anthropic-compatible-xkiro");
    const credentials = {
      apiKey: "sk-upstream-xkiro",
      providerSpecificData: { baseUrl: "https://api.xkiro.com/v1" },
      rawHeaders: claudeCodeRawHeaders,
    };

    const headers = executor.buildHeaders(credentials, true, undefined, "anthropic/claude-haiku-4.5");
    applyProviderHeaderOverrides(headers, credentials.rawHeaders, { forwardClientHeaders: true });

    expect(headers["x-api-key"]).toBe("sk-upstream-xkiro");
    expect(headers["Authorization"]).toBe("Bearer sk-upstream-xkiro");
    expect(headers["user-agent"]).toBe("claude-cli/2.1.335 (external, cli)");
    expect(headers["x-app"]).toBe("cli");
    expect(headers["anthropic-beta"]).toBe("claude-code-20250219,interleaved-thinking-2025-05-14");
    expect(headers["anthropic-dangerous-direct-browser-access"]).toBe("true");
    expect(headers["x-claude-code-session-id"]).toBe("sess-xyz");
    expect(headers["x-stainless-lang"]).toBe("js");
    expect(headers["x-stainless-runtime-version"]).toBe("v25.9.0");
    expect(headers["x-9router-token-saver"]).toBeUndefined();

    // Ensure no duplicate case-insensitive keys exist (e.g. Anthropic-Beta + anthropic-beta)
    const betaKeys = Object.keys(headers).filter((k) => k.toLowerCase() === "anthropic-beta");
    expect(betaKeys).toHaveLength(1);
  });

  it("applies static providerOverrides.headers on top of forwarded client headers case-insensitively", () => {
    const headers = {
      "Content-Type": "application/json",
      "x-api-key": "sk-upstream",
      "User-Agent": "default-agent",
    };

    applyProviderHeaderOverrides(headers, claudeCodeRawHeaders, {
      forwardClientHeaders: true,
      headers: {
        "X-App": "custom-override",
        "X-Extra": "1",
      },
    });

    expect(headers["user-agent"]).toBe("claude-cli/2.1.335 (external, cli)");
    expect(headers["User-Agent"]).toBeUndefined();
    expect(headers["X-App"]).toBe("custom-override");
    expect(headers["x-app"]).toBeUndefined();
    expect(headers["X-Extra"]).toBe("1");
  });

  it("keeps existing stripping behavior when forwardClientHeaders is false or omitted", () => {
    const executor = new DefaultExecutor("anthropic-compatible-xkiro");
    const credentials = {
      apiKey: "sk-upstream-xkiro",
      providerSpecificData: { baseUrl: "https://api.xkiro.com/v1" },
      rawHeaders: claudeCodeRawHeaders,
    };

    const headers = executor.buildHeaders(credentials, true, undefined, "anthropic/claude-haiku-4.5");
    applyProviderHeaderOverrides(headers, credentials.rawHeaders, null);

    expect(headers["user-agent"]).toBeUndefined();
    expect(headers["x-app"]).toBeUndefined();
    expect(headers["x-stainless-lang"]).toBeUndefined();
    expect(headers["anthropic-beta"]).toBeUndefined();
  });
});

describe("BaseExecutor.execute() with forwardClientHeaders", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("preserves exact client User-Agent without rewriting claude-cli version and strips internal preserveClientHeaders option", async () => {
    const undiciFetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: "msg_ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    vi.doMock("undici", () => ({ fetch: undiciFetchMock, Agent: class {}, ProxyAgent: class {} }));

    const { BaseExecutor: FreshBaseExecutor } = await import("open-sse/executors/base.js");
    const { DefaultExecutor: FreshDefaultExecutor } = await import("open-sse/executors/default.js");
    expect(FreshBaseExecutor).toBeDefined();

    const executor = new FreshDefaultExecutor("anthropic-compatible-xkiro");
    const result = await executor.execute({
      model: "anthropic/claude-haiku-4.5",
      body: { model: "anthropic/claude-haiku-4.5", messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: {
        apiKey: "sk-upstream-xkiro",
        providerSpecificData: { baseUrl: "https://api.xkiro.com/v1" },
        rawHeaders: {
          "user-agent": "claude-cli/2.1.335 (external, cli)",
          "x-app": "cli",
          "anthropic-beta": "claude-code-20250219",
          "x-stainless-lang": "js",
        },
      },
      providerOverrides: { forwardClientHeaders: true },
    });

    expect(result.response.status).toBe(200);
    expect(undiciFetchMock).toHaveBeenCalledOnce();
    const [, fetchOpts] = undiciFetchMock.mock.calls[0];
    expect(fetchOpts.preserveClientHeaders).toBeUndefined();
    expect(fetchOpts.headers["user-agent"]).toBe("claude-cli/2.1.335 (external, cli)");
    expect(fetchOpts.headers["x-app"]).toBe("cli");
    expect(fetchOpts.headers["anthropic-beta"]).toBe("claude-code-20250219");
    expect(fetchOpts.headers["x-stainless-lang"]).toBe("js");
    expect(fetchOpts.headers["x-api-key"]).toBe("sk-upstream-xkiro");
  });
});

describe("/api/providers/[id]/overrides route", () => {
  let settingsStore;

  beforeEach(() => {
    vi.resetModules();
    settingsStore = {};
    vi.doMock("@/lib/localDb", () => ({
      getSettings: vi.fn(async () => ({ ...settingsStore })),
      updateSettings: vi.fn(async (patch) => {
        settingsStore = { ...settingsStore, ...patch };
        return settingsStore;
      }),
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("persists forwardClientHeaders, returns it in GET, validates type, and cleans up empty overrides", async () => {
    const { GET, PUT } = await import("@/app/api/providers/[id]/overrides/route.js");
    const params = Promise.resolve({ id: "anthropic-compatible-xkiro" });

    // Initial GET
    const getRes0 = await GET(new Request("http://localhost/api/providers/anthropic-compatible-xkiro/overrides"), { params });
    expect(getRes0.status).toBe(200);
    expect(await getRes0.json()).toEqual({
      headers: {},
      forwardClientHeaders: false,
      builtinHeaders: {},
    });

    // Reject non-boolean forwardClientHeaders
    const badRes = await PUT(
      new Request("http://localhost/api/providers/anthropic-compatible-xkiro/overrides", {
        method: "PUT",
        body: JSON.stringify({ headers: {}, forwardClientHeaders: "yes" }),
      }),
      { params }
    );
    expect(badRes.status).toBe(400);

    // Enable forwardClientHeaders
    const putRes1 = await PUT(
      new Request("http://localhost/api/providers/anthropic-compatible-xkiro/overrides", {
        method: "PUT",
        body: JSON.stringify({ headers: {}, forwardClientHeaders: true }),
      }),
      { params }
    );
    expect(putRes1.status).toBe(200);
    expect(await putRes1.json()).toEqual({
      headers: {},
      forwardClientHeaders: true,
    });
    expect(settingsStore.providerOverrides["anthropic-compatible-xkiro"]).toEqual({
      forwardClientHeaders: true,
    });

    // GET reflects persisted forwardClientHeaders
    const getRes1 = await GET(new Request("http://localhost/api/providers/anthropic-compatible-xkiro/overrides"), { params });
    expect(await getRes1.json()).toEqual({
      headers: {},
      forwardClientHeaders: true,
      builtinHeaders: {},
    });

    // Disable forwardClientHeaders with empty headers deletes override entry
    const putRes2 = await PUT(
      new Request("http://localhost/api/providers/anthropic-compatible-xkiro/overrides", {
        method: "PUT",
        body: JSON.stringify({ headers: {}, forwardClientHeaders: false }),
      }),
      { params }
    );
    expect(putRes2.status).toBe(200);
    expect(settingsStore.providerOverrides["anthropic-compatible-xkiro"]).toBeUndefined();
  });
});
