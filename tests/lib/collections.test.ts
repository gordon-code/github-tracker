import { describe, it, expect } from "vitest";
import { setsEqual, mergeById } from "../../src/app/lib/collections";

describe("setsEqual", () => {
  it("returns true for identical sets", () => {
    expect(setsEqual(new Set([1, 2, 3]), new Set([1, 2, 3]))).toBe(true);
  });

  it("returns true for two empty sets", () => {
    expect(setsEqual(new Set(), new Set())).toBe(true);
  });

  it("returns false for different sizes", () => {
    expect(setsEqual(new Set([1, 2]), new Set([1]))).toBe(false);
  });

  it("returns false for same size but different elements", () => {
    expect(setsEqual(new Set([1, 2]), new Set([2, 3]))).toBe(false);
  });

  it("works with string sets", () => {
    expect(setsEqual(new Set(["a", "b"]), new Set(["b", "a"]))).toBe(true);
    expect(setsEqual(new Set(["a"]), new Set(["b"]))).toBe(false);
  });
});

describe("mergeById", () => {
  type Item = { id: number; label: string };

  it("lets next win when both arrays contain the same id", () => {
    const previous: Item[] = [{ id: 1, label: "old-1" }, { id: 2, label: "old-2" }];
    const next: Item[] = [{ id: 2, label: "new-2" }];

    expect(mergeById(previous, next)).toEqual([
      { id: 2, label: "new-2" },
      { id: 1, label: "old-1" },
    ]);
  });

  it("appends previous-only items after every item from next, preserving order", () => {
    const previous: Item[] = [
      { id: 10, label: "p10" },
      { id: 2, label: "p2" },
      { id: 30, label: "p30" },
    ];
    const next: Item[] = [{ id: 5, label: "n5" }, { id: 2, label: "n2" }];

    expect(mergeById(previous, next).map((i) => i.id)).toEqual([5, 2, 10, 30]);
  });

  it("returns a copy of next when previous is empty", () => {
    const next: Item[] = [{ id: 1, label: "a" }, { id: 2, label: "b" }];

    const merged = mergeById<Item>([], next);

    expect(merged).toEqual(next);
    expect(merged).not.toBe(next);
  });

  it("returns only previous items when next is empty", () => {
    const previous: Item[] = [{ id: 1, label: "a" }];

    expect(mergeById(previous, [])).toEqual(previous);
  });

  it("does not mutate either input array", () => {
    const previous: Item[] = [{ id: 1, label: "old-1" }, { id: 2, label: "old-2" }];
    const next: Item[] = [{ id: 2, label: "new-2" }, { id: 3, label: "new-3" }];
    const previousSnapshot = structuredClone(previous);
    const nextSnapshot = structuredClone(next);

    const merged = mergeById(previous, next);

    expect(previous).toEqual(previousSnapshot);
    expect(next).toEqual(nextSnapshot);
    expect(merged).not.toBe(previous);
    expect(merged).not.toBe(next);
  });
});
