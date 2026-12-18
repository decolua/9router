import { describe, expect, it, vi } from "vitest";
import { pollDeviceAuthorization } from "@/lib/oauth/devicePolling.js";
import {
  createConfirmationRequestId,
  isStaleConfirmation,
  terminalFromPollOutcome,
  isConfirmationTerminal,
  CONFIRMATION_TERMINAL_STATES,
} from "@/lib/oauth/confirmationLifecycle.js";

function fakeNow(start = 0) {
  let value = start;
  return () => value;
}

describe("confirmation lifecycle state machine", () => {
  it("creates unique opaque request ids", () => {
    const a = createConfirmationRequestId();
    const b = createConfirmationRequestId();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[0-9a-f-]{36}$|^confirm_/);
  });

  it("marks a confirmation for a different request as stale", () => {
    expect(isStaleConfirmation("req-1", { requestId: "req-2", success: true })).toBe(true);
    expect(isStaleConfirmation("req-1", { requestId: "req-1", success: true })).toBe(false);
    expect(isStaleConfirmation("req-1", { success: true })).toBe(false);
  });

  it("maps every poll outcome to exactly one terminal state", () => {
    expect(terminalFromPollOutcome({ status: "success" })).toBe("SUCCESS");
    expect(terminalFromPollOutcome({ status: "cancelled" })).toBe("CANCELLED");
    expect(terminalFromPollOutcome({ status: "timed_out" })).toBe("TIMED_OUT");
    expect(terminalFromPollOutcome({ status: "failed" })).toBe("FAILED");
    expect(terminalFromPollOutcome(null)).toBe("FAILED");
  });

  it("exposes a closed terminal set with WAITING only transient", () => {
    expect(CONFIRMATION_TERMINAL_STATES).toEqual(["SUCCESS", "FAILED", "CANCELLED", "TIMED_OUT"]);
    expect(isConfirmationTerminal("WAITING_CONFIRMATION")).toBe(false);
    expect(isConfirmationTerminal("SUCCESS")).toBe(true);
  });
});

describe("device authorization polling", () => {
  it("handles pending, slow_down, and success without busy-looping", async () => {
    const poll = vi.fn()
      .mockResolvedValueOnce({ success: false, error: "authorization_pending", pending: true })
      .mockResolvedValueOnce({ success: false, error: "slow_down", pending: true })
      .mockResolvedValueOnce({ success: true, connection: { id: "connection-1" } });
    const sleep = vi.fn().mockResolvedValue(undefined);

    const result = await pollDeviceAuthorization({
      poll,
      intervalSeconds: 2,
      expiresInMs: 60_000,
      sleep,
      now: (() => { let value = 0; return () => value += 100; })(),
    });

    expect(result.status).toBe("success");
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([2000, 2000, 7000]);
    expect(poll).toHaveBeenCalledTimes(3);
  });

  it("stops cleanly when cancelled", async () => {
    const poll = vi.fn();
    const result = await pollDeviceAuthorization({
      poll,
      intervalSeconds: 1,
      expiresInMs: 10_000,
      isCancelled: () => true,
      sleep: vi.fn(),
    });
    expect(result).toEqual({ status: "cancelled" });
    expect(poll).not.toHaveBeenCalled();
  });

  it("ignores a response when cancellation happens during an in-flight poll", async () => {
    let cancelled = false;
    const result = await pollDeviceAuthorization({
      poll: vi.fn().mockImplementation(async () => {
        cancelled = true;
        return { success: true, connection: { id: "must-not-be-used" } };
      }),
      intervalSeconds: 1,
      expiresInMs: 10_000,
      isCancelled: () => cancelled,
      sleep: vi.fn(),
    });

    expect(result.status).toBe("cancelled");
  });

  it("times out at the device-code deadline and returns TIMED_OUT, not a throw", async () => {
    let now = 0;
    const result = await pollDeviceAuthorization({
      poll: vi.fn().mockResolvedValue({ success: false, error: "authorization_pending", pending: true }),
      intervalSeconds: 1,
      expiresInMs: 1_500,
      sleep: vi.fn().mockImplementation(async () => { now += 1_000; }),
      now: () => now,
    });
    expect(result.status).toBe("timed_out");
    expect(result.error.message).toMatch(/authorization timeout/i);
  });

  it("terminal provider errors return FAILED with the provider message", async () => {
    for (const error of ["expired_token", "access_denied", "server_error"]) {
      const result = await pollDeviceAuthorization({
        poll: vi.fn().mockResolvedValue({ success: false, error, errorDescription: `Cline ${error}` }),
        intervalSeconds: 1,
        expiresInMs: 10_000,
        sleep: vi.fn(),
      });
      expect(result.status).toBe("failed");
      expect(result.error.message).toBe(`Cline ${error}`);
    }
  });

  it("a poll that throws returns FAILED instead of hanging the modal", async () => {
    const result = await pollDeviceAuthorization({
      poll: vi.fn().mockRejectedValue(new Error("network reset")),
      intervalSeconds: 1,
      expiresInMs: 10_000,
      sleep: vi.fn(),
    });
    expect(result.status).toBe("failed");
    expect(result.error.message).toBe("network reset");
  });

  it("binds every poll to its immutable request id", async () => {
    const poll = vi.fn().mockResolvedValue({ success: false, pending: true, error: "authorization_pending" });
    await pollDeviceAuthorization({
      poll,
      intervalSeconds: 1,
      expiresInMs: 100,
      sleep: vi.fn().mockResolvedValue(undefined),
      now: (() => { let v = 0; return () => (v += 50); })(),
      requestId: "req-A",
    });
    for (const [arg] of poll.mock.calls) {
      expect(arg).toEqual({ requestId: "req-A" });
    }
  });

  it("a success acknowledgement carrying a different request id is stale and never completes this request", async () => {
    const poll = vi.fn()
      .mockResolvedValueOnce({ success: true, requestId: "req-B" }) // stale: belongs to another request
      .mockResolvedValueOnce({ success: true, requestId: "req-A" }); // the real one
    const result = await pollDeviceAuthorization({
      poll,
      intervalSeconds: 1,
      expiresInMs: 10_000,
      sleep: vi.fn(),
      requestId: "req-A",
    });
    expect(result.status).toBe("success");
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it("a failure acknowledgement carrying a different request id does not fail this request", async () => {
    const poll = vi.fn()
      .mockResolvedValueOnce({ success: false, error: "access_denied", requestId: "req-B" })
      .mockResolvedValueOnce({ success: true, requestId: "req-A" });
    const result = await pollDeviceAuthorization({
      poll,
      intervalSeconds: 1,
      expiresInMs: 10_000,
      sleep: vi.fn(),
      requestId: "req-A",
    });
    expect(result.status).toBe("success");
  });

  it("two independent requests never cross-complete: each resolves on its own acknowledgement", async () => {
    const makePoll = (id) => vi.fn()
      .mockResolvedValueOnce({ success: false, pending: true, error: "authorization_pending" })
      .mockResolvedValueOnce({ success: true, requestId: id });

    const [resultA, resultB] = await Promise.all([
      pollDeviceAuthorization({ poll: makePoll("req-A"), intervalSeconds: 1, expiresInMs: 10_000, sleep: vi.fn(), requestId: "req-A" }),
      pollDeviceAuthorization({ poll: makePoll("req-B"), intervalSeconds: 1, expiresInMs: 10_000, sleep: vi.fn(), requestId: "req-B" }),
    ]);

    expect(resultA.status).toBe("success");
    expect(resultA.data.requestId).toBe("req-A");
    expect(resultB.status).toBe("success");
    expect(resultB.data.requestId).toBe("req-B");
    expect(resultA.data.requestId).not.toBe(resultB.data.requestId);
  });
});
