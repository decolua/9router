import { test, expect } from "vitest";
import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import cases from "./cases.json";
import streams from "./sse.json";

// One fresh, externally isolated worker per case; never load app code before setup.
const item = [...cases, ...streams].find(({ id }) => id === process.env.PARITY_CASE);
if (!item || process.env.PARITY_ISOLATED !== "1") throw new Error("Isolated case required");
const home = realpathSync(process.env.HOME);
if (home !== realpathSync(homedir()) || process.env.DATA_DIR !== join(home, "parity-db")) {
  throw new Error("Expected a disposable home and database");
}
mkdirSync(join(home, ".9router"), { mode: 0o700 });
mkdirSync(process.env.DATA_DIR, { mode: 0o700 });

test(item.id, async () => {
  if (streams.includes(item)) {
    const { parseSSEToOpenAIResponse } = await import("open-sse/handlers/chatCore/sseToJsonHandler.js");
    expect(parseSSEToOpenAIResponse(item.raw, item.model)).toStrictEqual(item.response);
    return;
  }
  const { method, path, body, status, methods, response } = item;
  const route = method === "POST"
    ? await import("@/app/api/v1/chat/completions/route.js")
    : await import("@/app/api/health/route.js");
  if (item.id === "chat-missing-model") {
    const { updateSettings } = await import("@/lib/db/index.js");
    await updateSettings({ requireApiKey: false });
  }
  const request = new Request(`http://127.0.0.1${path}`, {
    method, body, headers: body === undefined ? {} : { "content-type": "application/json" },
  });
  const result = await route[method](request);
  expect(result.status).toBe(status);
  expect(result.headers.get("content-type")).toBe(response === null ? null : "application/json");
  expect(result.headers.get("access-control-allow-origin")).toBe("*");
  expect(result.headers.get("access-control-allow-methods")).toBe(methods ?? null);
  expect(result.headers.get("access-control-allow-headers")).toBe(methods ? "*" : null);
  expect(result.headers.has("set-cookie")).toBe(false);
  const bytes = new Uint8Array(await result.arrayBuffer());
  expect(bytes).toEqual(new TextEncoder().encode(response === null ? "" : JSON.stringify(response)));
});
