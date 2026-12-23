// Use the same error codes before response headers and inside an active SSE stream.
export function imageAbortError(signal) {
  return signal.reason?.name === "TimeoutError"
    ? { type: "server_error", code: "upstream_timeout", message: "Image generation timed out" }
    : { type: "invalid_request_error", code: "request_cancelled", message: "Image request cancelled" };
}
