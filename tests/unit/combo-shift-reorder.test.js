import { describe, it, expect } from "vitest";

// Reorder logic matches ComboFormModal handleMoveUp / handleMoveDown
function reorderMoveUp(models, index, shiftKey = false) {
  if (index === 0) return [...models];
  const next = [...models];
  if (shiftKey) {
    const [item] = next.splice(index, 1);
    next.unshift(item);
  } else {
    [next[index - 1], next[index]] = [next[index], next[index - 1]];
  }
  return next;
}

function reorderMoveDown(models, index, shiftKey = false) {
  if (index === models.length - 1) return [...models];
  const next = [...models];
  if (shiftKey) {
    const [item] = next.splice(index, 1);
    next.push(item);
  } else {
    [next[index], next[index + 1]] = [next[index + 1], next[index]];
  }
  return next;
}

describe("combo model shift-arrow reordering (T-121)", () => {
  const initial = ["model-a", "model-b", "model-c", "model-d", "model-e"];

  it("moves one step up without shift", () => {
    const res = reorderMoveUp(initial, 2, false);
    expect(res).toEqual(["model-a", "model-c", "model-b", "model-d", "model-e"]);
  });

  it("moves one step down without shift", () => {
    const res = reorderMoveDown(initial, 2, false);
    expect(res).toEqual(["model-a", "model-b", "model-d", "model-c", "model-e"]);
  });

  it("moves to top with Shift+Up", () => {
    const res = reorderMoveUp(initial, 3, true);
    expect(res).toEqual(["model-d", "model-a", "model-b", "model-c", "model-e"]);
  });

  it("moves last item to top with Shift+Up", () => {
    const res = reorderMoveUp(initial, 4, true);
    expect(res).toEqual(["model-e", "model-a", "model-b", "model-c", "model-d"]);
  });

  it("moves to bottom with Shift+Down", () => {
    const res = reorderMoveDown(initial, 1, true);
    expect(res).toEqual(["model-a", "model-c", "model-d", "model-e", "model-b"]);
  });

  it("moves first item to bottom with Shift+Down", () => {
    const res = reorderMoveDown(initial, 0, true);
    expect(res).toEqual(["model-b", "model-c", "model-d", "model-e", "model-a"]);
  });

  it("is no-op when moving up on first item", () => {
    expect(reorderMoveUp(initial, 0, false)).toEqual(initial);
    expect(reorderMoveUp(initial, 0, true)).toEqual(initial);
  });

  it("is no-op when moving down on last item", () => {
    expect(reorderMoveDown(initial, 4, false)).toEqual(initial);
    expect(reorderMoveDown(initial, 4, true)).toEqual(initial);
  });
});
