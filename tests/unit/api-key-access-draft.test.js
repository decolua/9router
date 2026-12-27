import { describe, expect, it } from "vitest";
import { accessPatch, keyEditPatch, updateSelection } from "@/app/(dashboard)/dashboard/endpoint/components/keyAccessDraft.js";

const all = { restricted: false, allow: [] };
const selected = { restricted: true, allow: ["Team", "openai/gpt-4o"] };
const none = { restricted: true, allow: [] };

describe("API key editor access draft", () => {
  it("never re-sends unchanged access alongside metadata", () => {
    for (const original of [all, selected, none]) {
      expect(accessPatch(original, { ...original, allow: [...original.allow] })).toEqual({});
    }
  });

  it("distinguishes explicitly allowing all targets from selecting none", () => {
    expect(accessPatch(all, none)).toEqual({ access: none });
    expect(accessPatch(selected, none)).toEqual({ access: none });
    expect(accessPatch(none, all)).toEqual({ access: all });
  });

  it("clears inactive targets only in the payload, not when toggling the draft", () => {
    const draft = { ...selected, restricted: false };
    expect(accessPatch(selected, draft)).toEqual({ access: all });
    expect(accessPatch(all, draft)).toEqual({});
    expect(draft.allow).toEqual(["Team", "openai/gpt-4o"]);
  });

  it("handles a whole picker batch and retains the first spelling of each target", () => {
    const models = [{ value: "team" }, { value: "openai/gpt-4o" }, { value: "Review" }];
    const allow = updateSelection(["Team"], models, true);
    expect(allow).toEqual(["Team", "openai/gpt-4o", "Review"]);
    expect(updateSelection(allow, models, false)).toEqual([]);
    expect(allow).toHaveLength(3);
  });
});

describe("API key editor payload", () => {
  const existing = {
    name: "Long".repeat(30), note: " note ", access: selected,
    limit: { type: "tokens", value: 50000, reset: "monthly" },
    expiresAt: "2032-12-01T04:30:00.000Z",
  };

  it("does not send stale limits or legacy metadata on an access-only edit", () => {
    expect(keyEditPatch(existing, { ...existing, access: none })).toEqual({ access: none });
    expect(keyEditPatch(existing, { ...existing, limit: { ...existing.limit } })).toEqual({});
  });

  it("only sends changed fields, including deliberate removals", () => {
    expect(keyEditPatch(existing, { ...existing, name: "  Team " })).toEqual({ name: "Team" });
    const changes = { limit: null, expiresAt: null, note: "", access: all };
    expect(keyEditPatch(existing, { ...existing, ...changes })).toEqual(changes);
  });
});

it("updates or clears discovery without changing the saved allowlist", () => {
  const key = { name: "test", note: "", access: selected, expiresAt: null, modelDiscovery: "all" };
  expect(keyEditPatch(key, { ...key })).toEqual({});
  expect(keyEditPatch(key, { ...key, modelDiscovery: "combos" })).toEqual({ modelDiscovery: "combos" });
  expect(keyEditPatch(key, { ...key, modelDiscovery: null })).toEqual({ modelDiscovery: null });
});
