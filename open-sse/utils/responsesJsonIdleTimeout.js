import { RESPONSES_JSON_IDLE_TIMEOUT_MS } from "../config/runtimeConfig.js";

export class ResponsesJsonIdleTimeoutError extends Error {
  constructor() {
    super("Upstream Responses stream stalled while preparing JSON");
    this.name = "ResponsesJsonIdleTimeoutError";
  }
}

export async function readResponsesJsonChunk(reader) {
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new ResponsesJsonIdleTimeoutError();
        reject(error);
        // Cancellation settles the pending read. Underlying cancellation may itself stall.
        reader.cancel(error).catch(() => {});
      }, RESPONSES_JSON_IDLE_TIMEOUT_MS);
    });
    return await Promise.race([reader.read(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
