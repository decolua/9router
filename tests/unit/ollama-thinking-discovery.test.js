import { expect, it } from "vitest";
import { toOllamaShow } from "../../open-sse/services/ollamaModelInfo.js";
import { ollamaChatToOpenAi, ollamaGenerateToOpenAi } from "../../open-sse/services/ollamaServer.js";

const entry = { id: "team", capabilities: { reasoning: true } };

it("round-trips each advertised level through both request shapes", () => {
  const { thinking } = toOllamaShow({ ...entry,
    reasoning_efforts: ["none", "low", "low", "high", { value: "max", default: true }] });
  expect(thinking).toEqual({ values: [false, "low", "high", "max"], default: "max" });
  for (const think of thinking.values) {
    for (const convert of [ollamaChatToOpenAi, ollamaGenerateToOpenAi]) {
      const request = convert({ model: "team", messages: [], prompt: "test", think });
      expect(request.reasoning_effort).toBe(think === false ? "none" : think);
    }
  }
});

it("keeps toggle-only, unknown, pinned and mandatory controls distinct", () => {
  const show = caps => toOllamaShow({ id: "m", capabilities: { reasoning: true, ...caps } }).thinking;
  expect(show({ thinkingCanDisable: true })).toEqual({ values: [false, true], default: true });
  expect(show({})).toBeUndefined();
  expect(show({ thinkingLevels: [], thinkingCanDisable: false })).toBeUndefined();
  expect(show({ thinkingLevels: ["none", "low", "high"], thinkingCanDisable: false }))
    .toEqual({ values: ["low", "high"], default: "low" });
  expect(show({ reasoning: false, thinkingLevels: ["high"] })).toBeUndefined();
});

it("does not inject an effort when the client leaves thinking unset", () => {
  for (const think of [null, undefined, "HIGH", 2]) {
    expect(ollamaChatToOpenAi({ model: "m", messages: [], think })).not.toHaveProperty("reasoning_effort");
  }
});

it("preserves boolean controls and explicit defaults without inventing a toggle", () => {
  const show = thinking_levels => toOllamaShow({ ...entry, thinking_levels }).thinking;
  expect(show([false])).toEqual({ values: [false], default: false });
  expect(show([true])).toEqual({ values: [true], default: true });
  expect(show([{ value: false, default: true }, true])).toEqual({ values: [false, true], default: false });
  expect(show([null, "unknown"])).toBeUndefined();
  expect(toOllamaShow({ ...entry, kind: "embedding", thinking_levels: ["high"] }).thinking).toBeUndefined();
});
