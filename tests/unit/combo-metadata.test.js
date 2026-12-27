import { afterAll, expect, it, vi } from "vitest";
import { chatComboMetadata } from "@/lib/db/repos/comboMetadata.js";
import { makeKv } from "@/lib/db/helpers/kvStore.js";

const sandbox = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = fs.mkdtempSync(join(tmpdir(), "combo-metadata-"));
  vi.stubEnv("DATA_DIR", dir);
  return { cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
});
afterAll(() => {
  vi.unstubAllEnvs();
  sandbox.cleanup();
});

it("reuses persisted chat metadata across reloads and invalidates on nested member or capability changes", async () => {
  const combos = [{ name: "outer", models: ["inner"] }, { name: "inner", models: ["p/a"] }];
  let limit = 100;
  const caps = () => ({ contextWindow: limit });
  const build = vi.fn(() => [{ id: "outer", owned_by: "combo", context_length: limit }]);
  const first = await chatComboMetadata(combos, caps, build);
  expect((await makeKv("comboMetadata").get("chat")).models).toEqual(first);
  vi.resetModules();
  const { chatComboMetadata: read } = await import("@/lib/db/repos/comboMetadata.js");
  expect(await read(combos, caps, build)).toEqual(first);
  expect(build).toHaveBeenCalledTimes(1);
  combos[1].models = ["p/b"];
  await read(combos, caps, build);
  expect(build).toHaveBeenCalledTimes(2);
  limit = 42;
  expect((await read(combos, caps, build))[0].context_length).toBe(42);
  expect(build).toHaveBeenCalledTimes(3);
  expect(await read([], caps, () => [])).toEqual([]);
});
