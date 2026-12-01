import assert from "node:assert/strict";
import { test } from "vitest";

import { PROVIDER_MODELS, getModelUpstreamId, isValidModel } from "../../open-sse/config/providerModels.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

const seedAliases = {
  "deepseek-v4-flash": "person-deepseek-v4-1-flash-261017",
  "deepseek-v4-pro": "person-deepseek-v4-pro-ga-260813",
  "doubao-2.1-lite": "seed-lite-7b",
  "doubao-2.1-pro": "5",
  "kimi-k3": "person-kimi-k3-261111",
  "kimi-k3.1-pro": "person-kimi-k3-1-pro-261111",
  "kimi-k3.1-pro-fast": "person-kimi-k3-1-pro-highspeed-261111",
  auto: "9",
};

test("dbw has eight ordered convenience aliases with raw model keys", () => {
  assert.deepEqual(PROVIDER_MODELS.dbw?.map((model) => model.id), Object.keys(seedAliases));
  for (const [id, upstreamModelId] of Object.entries(seedAliases)) {
    assert.equal(getModelUpstreamId("dbw", id), upstreamModelId);
  }
});

test("dbw accepts arbitrary raw model_item_key through passthrough", () => {
  const dashboardValidator = new Set(["dbw"]);
  assert.equal(isValidModel("dbw", "person-new-model-261201", dashboardValidator), true);
  assert.equal(getModelUpstreamId("dbw", "person-new-model-261201"), "person-new-model-261201");
});

test("dbw capabilities are text-only with reasoning and no tools", () => {
  for (const provider of ["dbw", "doubao-work"]) {
    for (const model of ["dbw/auto", "auto", "dbw/person-new-model-261201"]) {
      const caps = getCapabilitiesForModel(provider, model);
      assert.equal(caps.reasoning, true);
      assert.equal(caps.thinkingFormat, "openai");
      assert.equal(caps.thinkingCanDisable, false);
      assert.equal(caps.tools, false);
      assert.equal(caps.vision, false);
      assert.equal(caps.pdf, false);
      assert.equal(caps.audioInput, false);
      assert.equal(caps.videoInput, false);
      assert.equal(caps.imageOutput, false);
      assert.equal(caps.audioOutput, false);
    }
  }
  assert.equal(getCapabilitiesForModel("dbw", "deepseek-v4-flash").contextWindow, 300000);
  assert.equal(getCapabilitiesForModel("dbw", "person-new-model-261201").contextWindow, 256000);
  assert.equal(getCapabilitiesForModel("dbw", "deepseek-v4-flash").vision, false);
});
