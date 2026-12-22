import { describe, it, expect } from "vitest";
import { CLAUDE_CLI_CHILD_ENV } from "../../open-sse/config/claudeCli.js";
import { __testables } from "../../open-sse/executors/claude-cli.js";

const { buildChildEnv, withLoopbackNoProxy, proxyEnvNames } = __testables;

/**
 * The environment the CLI child runs in is a security boundary, not just tuning:
 * `claude -p` reads any file a request names with `@/absolute/path` into the
 * prompt on its own. `--tools ""` does not stop that — it is not a tool call — so
 * a caller with an API key for this provider could read the server's own files
 * (its environment, mounted secrets) out of the answer. CLAUDE_CODE_DISABLE_FILE_MENTIONS
 * switches it off; Hermes closed the same hole in 0.4.2.
 */
describe("the claude-cli child environment", () => {
  it("switches off @file mentions", () => {
    expect(CLAUDE_CLI_CHILD_ENV.CLAUDE_CODE_DISABLE_FILE_MENTIONS).toBe("1");
    expect(buildChildEnv({ PATH: "/usr/bin" }).CLAUDE_CODE_DISABLE_FILE_MENTIONS).toBe("1");
  });

  it("cannot be switched back on from the server's own environment", () => {
    for (const hostValue of ["0", "", "false"]) {
      const env = buildChildEnv({ PATH: "/usr/bin", CLAUDE_CODE_DISABLE_FILE_MENTIONS: hostValue });
      expect(env.CLAUDE_CODE_DISABLE_FILE_MENTIONS, JSON.stringify(hostValue)).toBe("1");
    }
  });

  it("keeps it when an account is pinned by directory or by token", () => {
    expect(buildChildEnv({ PATH: "/usr/bin" }, { configDir: "/home/u/.claude-work" }).CLAUDE_CODE_DISABLE_FILE_MENTIONS).toBe("1");
    expect(buildChildEnv({ PATH: "/usr/bin" }, { oauthToken: "sk-ant-oat01-x" }).CLAUDE_CODE_DISABLE_FILE_MENTIONS).toBe("1");
  });

  it("still carries the rest of the pinned settings", () => {
    const env = buildChildEnv({ PATH: "/usr/bin" });
    expect(env).toMatchObject({
      CLAUDE_CODE_MAX_RETRIES: "0",
      DISABLE_AUTO_COMPACT: "1",
      CLAUDE_CODE_TOTAL_TOKENS_REMINDER: "off",
    });
  });
});

/**
 * With the cache relay (or a test stand-in for the API) the child talks to
 * 127.0.0.1. A proxy in the server's environment is passed to the child on
 * purpose — it is how the child reaches the API — but a proxy is never the way to
 * reach loopback, and the relay's own address must not be sent through one.
 */
describe("a child that talks to a loopback relay", () => {
  it("is told to bypass any proxy for loopback", () => {
    const env = withLoopbackNoProxy({ PATH: "/usr/bin", HTTPS_PROXY: "http://proxy.corp:3128" });
    expect(env.NO_PROXY).toBe("127.0.0.1,localhost,::1");
    expect(env.no_proxy).toBe("127.0.0.1,localhost,::1");
    expect(env.HTTPS_PROXY).toBe("http://proxy.corp:3128");          // the proxy itself is untouched
  });

  it("keeps the hosts the operator already excluded", () => {
    expect(withLoopbackNoProxy({ NO_PROXY: "corp.local,10.0.0.0/8" }).NO_PROXY).toBe("corp.local,10.0.0.0/8,127.0.0.1,localhost,::1");
    expect(withLoopbackNoProxy({ no_proxy: "corp.local" }).NO_PROXY).toBe("corp.local,127.0.0.1,localhost,::1");
  });

  it("does not repeat what is already there, or change anything on a second pass", () => {
    const once = withLoopbackNoProxy({ NO_PROXY: "localhost,corp.local" });
    expect(once.NO_PROXY).toBe("localhost,corp.local,127.0.0.1,::1");
    expect(withLoopbackNoProxy(once)).toEqual(once);
  });

  it("does not modify the object it was given", () => {
    const given = { PATH: "/usr/bin", NO_PROXY: "a" };
    withLoopbackNoProxy(given);
    expect(given).toEqual({ PATH: "/usr/bin", NO_PROXY: "a" });
  });
});

describe("proxy settings in the server's environment", () => {
  it("are named when set, so the relay can say it does not use them", () => {
    expect(proxyEnvNames({ PATH: "/usr/bin" })).toEqual([]);
    expect(proxyEnvNames({ HTTPS_PROXY: "http://p:1", http_proxy: "http://p:1", NO_PROXY: "x" })).toEqual(["HTTPS_PROXY", "http_proxy"]);
    expect(proxyEnvNames({ HTTPS_PROXY: "" })).toEqual([]);
  });
});
