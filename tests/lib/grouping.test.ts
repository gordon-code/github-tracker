import { describe, it, expect } from "vitest";
import {
  groupByRepo,
  computePageLayout,
  slicePageGroups,
  isUserInvolved,
  ensureLockedRepoGroups,
  applyCustomOrder,
  groupKeys,
  indexGroups,
  arraysShallowEqual,
  type RepoGroup,
} from "../../src/app/lib/grouping";

interface Item {
  repoFullName: string;
  id: number;
  starCount?: number;
}

function makeItem(repo: string, id: number, starCount?: number): Item {
  const item: Item = { repoFullName: repo, id };
  if (starCount !== undefined) item.starCount = starCount;
  return item;
}

function makeGroup(repo: string, count: number): RepoGroup<Item> {
  return {
    repoFullName: repo,
    items: Array.from({ length: count }, (_, i) => makeItem(repo, i)),
  };
}

describe("groupByRepo", () => {
  it("groups items by repoFullName preserving insertion order", () => {
    const items = [
      makeItem("org/a", 1),
      makeItem("org/b", 2),
      makeItem("org/a", 3),
    ];
    const groups = groupByRepo(items);
    expect(groups).toHaveLength(2);
    expect(groups[0].repoFullName).toBe("org/a");
    expect(groups[0].items).toHaveLength(2);
    expect(groups[1].repoFullName).toBe("org/b");
    expect(groups[1].items).toHaveLength(1);
  });

  it("returns empty array for empty input", () => {
    expect(groupByRepo([])).toEqual([]);
  });

  it("returns single group when all items share a repo", () => {
    const items = [makeItem("org/repo", 1), makeItem("org/repo", 2)];
    const groups = groupByRepo(items);
    expect(groups).toHaveLength(1);
    expect(groups[0].items).toHaveLength(2);
  });

  it("propagates starCount from first item in group", () => {
    const items = [makeItem("org/repo", 1, 42), makeItem("org/repo", 2, 42)];
    const groups = groupByRepo(items);
    expect(groups[0].starCount).toBe(42);
  });

  it("leaves starCount undefined when items have no starCount", () => {
    const items = [makeItem("org/repo", 1), makeItem("org/repo", 2)];
    const groups = groupByRepo(items);
    expect(groups[0].starCount).toBeUndefined();
  });
});

describe("isUserInvolved", () => {
  const base = { repoFullName: "org/repo", userLogin: "author", assigneeLogins: [] as string[] };
  const monitored = new Set(["org/monitored"]);

  it("returns true when surfacedBy is non-empty (main user)", () => {
    expect(isUserInvolved({ ...base, surfacedBy: ["me"] }, "me", monitored)).toBe(true);
  });

  it("returns true when surfacedBy contains only a tracked user (not the main user)", () => {
    expect(isUserInvolved({ ...base, surfacedBy: ["tracked-bot[bot]"] }, "me", monitored)).toBe(true);
  });

  it("returns true when surfacedBy contains multiple tracked users but not the main user", () => {
    expect(isUserInvolved({ ...base, surfacedBy: ["bot1[bot]", "bot2"] }, "me", monitored)).toBe(true);
  });

  it("returns true for monitored repo item with surfacedBy (tier 1 before tier 2)", () => {
    expect(isUserInvolved({ ...base, repoFullName: "org/monitored", surfacedBy: ["tracked-bot[bot]"] }, "me", monitored)).toBe(true);
  });

  it("returns true for non-monitored item with no surfacedBy (fetched via involves:{user})", () => {
    expect(isUserInvolved(base, "me", monitored)).toBe(true);
  });

  it("returns true for monitored repo item when user is author", () => {
    expect(isUserInvolved({ ...base, repoFullName: "org/monitored", userLogin: "me" }, "me", monitored)).toBe(true);
  });

  it("returns true for monitored repo item when user is assignee", () => {
    expect(isUserInvolved({ ...base, repoFullName: "org/monitored", assigneeLogins: ["me"] }, "me", monitored)).toBe(true);
  });

  it("returns false for monitored repo item when user is not author/assignee", () => {
    expect(isUserInvolved({ ...base, repoFullName: "org/monitored" }, "me", monitored)).toBe(false);
  });

  it("returns true for monitored repo item when user is in reviewerLogins", () => {
    expect(isUserInvolved({ ...base, repoFullName: "org/monitored" }, "me", monitored, ["me"])).toBe(true);
  });

  it("does not check reviewerLogins when not provided", () => {
    expect(isUserInvolved({ ...base, repoFullName: "org/monitored" }, "me", monitored)).toBe(false);
  });
});

describe("computePageLayout", () => {
  it("returns single page for empty groups", () => {
    const result = computePageLayout([], 10);
    expect(result).toEqual({ boundaries: [0], pageCount: 1 });
  });

  it("keeps all groups on one page when total items <= pageSize", () => {
    const groups = [makeGroup("org/a", 3), makeGroup("org/b", 4)];
    const result = computePageLayout(groups, 10);
    expect(result).toEqual({ boundaries: [0], pageCount: 1 });
  });

  it("splits groups across pages when total exceeds pageSize", () => {
    const groups = [makeGroup("org/a", 6), makeGroup("org/b", 6)];
    const result = computePageLayout(groups, 10);
    expect(result).toEqual({ boundaries: [0, 1], pageCount: 2 });
  });

  it("does not split a single oversized group", () => {
    const groups = [makeGroup("org/big", 20)];
    const result = computePageLayout(groups, 10);
    expect(result).toEqual({ boundaries: [0], pageCount: 1 });
  });

  it("keeps groups exactly at pageSize on one page", () => {
    const groups = [makeGroup("org/a", 5), makeGroup("org/b", 5)];
    const result = computePageLayout(groups, 10);
    expect(result).toEqual({ boundaries: [0], pageCount: 1 });
  });

  it("splits when adding next group exceeds pageSize", () => {
    const groups = [makeGroup("org/a", 5), makeGroup("org/b", 6)];
    const result = computePageLayout(groups, 10);
    expect(result).toEqual({ boundaries: [0, 1], pageCount: 2 });
  });

  it("handles three pages", () => {
    const groups = [
      makeGroup("org/a", 6),
      makeGroup("org/b", 6),
      makeGroup("org/c", 6),
    ];
    const result = computePageLayout(groups, 10);
    expect(result).toEqual({ boundaries: [0, 1, 2], pageCount: 3 });
  });

  it("packs multiple small groups onto one page", () => {
    const groups = [
      makeGroup("org/a", 2),
      makeGroup("org/b", 3),
      makeGroup("org/c", 4),
    ];
    const result = computePageLayout(groups, 10);
    expect(result).toEqual({ boundaries: [0], pageCount: 1 });
  });

  it("splits when small groups accumulate past pageSize", () => {
    const groups = [
      makeGroup("org/a", 4),
      makeGroup("org/b", 4),
      makeGroup("org/c", 4),
    ];
    const result = computePageLayout(groups, 10);
    expect(result).toEqual({ boundaries: [0, 2], pageCount: 2 });
  });
});

describe("slicePageGroups", () => {
  const groups = [
    makeGroup("org/a", 6),
    makeGroup("org/b", 6),
    makeGroup("org/c", 6),
  ];
  const boundaries = [0, 1, 2];
  const pageCount = 3;

  it("returns first page groups", () => {
    const result = slicePageGroups(groups, boundaries, pageCount, 0);
    expect(result).toHaveLength(1);
    expect(result[0].repoFullName).toBe("org/a");
  });

  it("returns middle page groups", () => {
    const result = slicePageGroups(groups, boundaries, pageCount, 1);
    expect(result).toHaveLength(1);
    expect(result[0].repoFullName).toBe("org/b");
  });

  it("returns last page groups", () => {
    const result = slicePageGroups(groups, boundaries, pageCount, 2);
    expect(result).toHaveLength(1);
    expect(result[0].repoFullName).toBe("org/c");
  });

  it("clamps page below zero", () => {
    const result = slicePageGroups(groups, boundaries, pageCount, -1);
    expect(result).toHaveLength(1);
    expect(result[0].repoFullName).toBe("org/a");
  });

  it("clamps page above max", () => {
    const result = slicePageGroups(groups, boundaries, pageCount, 99);
    expect(result).toHaveLength(1);
    expect(result[0].repoFullName).toBe("org/c");
  });

  it("returns all groups when single page", () => {
    const singleBoundaries = [0];
    const result = slicePageGroups(groups, singleBoundaries, 1, 0);
    expect(result).toHaveLength(3);
  });

  it("returns multiple groups packed on one page", () => {
    // boundaries [0, 2] means page 0 has groups 0-1, page 1 has group 2
    const result = slicePageGroups(groups, [0, 2], 2, 0);
    expect(result).toHaveLength(2);
    expect(result[0].repoFullName).toBe("org/a");
    expect(result[1].repoFullName).toBe("org/b");
  });
});

// ── Generic group shapes (custom countItems) ─────────────────────────────────

interface WorkflowLikeGroup {
  repoFullName: string;
  workflows: { workflowId: number }[];
}

function makeWorkflowGroup(repo: string, workflowCount: number): WorkflowLikeGroup {
  return {
    repoFullName: repo,
    workflows: Array.from({ length: workflowCount }, (_, i) => ({ workflowId: i })),
  };
}

const countWorkflows = (g: WorkflowLikeGroup) => g.workflows.length;

describe("computePageLayout — custom countItems", () => {
  it("returns a single page for empty groups", () => {
    expect(computePageLayout<WorkflowLikeGroup>([], 10, countWorkflows)).toEqual({
      boundaries: [0],
      pageCount: 1,
    });
  });

  it("keeps all groups on one page when the custom total fits", () => {
    const groups = [makeWorkflowGroup("org/a", 3), makeWorkflowGroup("org/b", 4)];
    expect(computePageLayout(groups, 10, countWorkflows)).toEqual({ boundaries: [0], pageCount: 1 });
  });

  it("splits on the custom count, not on items.length", () => {
    const groups = [makeWorkflowGroup("org/a", 6), makeWorkflowGroup("org/b", 6)];
    expect(computePageLayout(groups, 10, countWorkflows)).toEqual({ boundaries: [0, 1], pageCount: 2 });
  });

  it("packs groups per page until the next group would exceed the page size", () => {
    // 2 workflows per group, page size 5 → 2 groups (4) fit, a 3rd (6) does not
    const groups = Array.from({ length: 5 }, (_, i) => makeWorkflowGroup(`org/r${i}`, 2));
    expect(computePageLayout(groups, 5, countWorkflows)).toEqual({ boundaries: [0, 2, 4], pageCount: 3 });
  });

  it("never splits a group larger than the page size", () => {
    const groups = [makeWorkflowGroup("org/huge", 50), makeWorkflowGroup("org/small", 1)];
    expect(computePageLayout(groups, 10, countWorkflows)).toEqual({ boundaries: [0, 1], pageCount: 2 });
  });

  it("lets a custom countItems override items.length on RepoGroup inputs", () => {
    const groups = [makeGroup("org/a", 6), makeGroup("org/b", 6)];
    // Counting every group as 1 makes both fit on one page, unlike the default (6 + 6 > 10)
    expect(computePageLayout(groups, 10, () => 1)).toEqual({ boundaries: [0], pageCount: 1 });
    expect(computePageLayout(groups, 10)).toEqual({ boundaries: [0, 1], pageCount: 2 });
  });

  it("calls countItems once per group", () => {
    const groups = [makeWorkflowGroup("org/a", 1), makeWorkflowGroup("org/b", 1), makeWorkflowGroup("org/c", 1)];
    const seen: string[] = [];
    computePageLayout(groups, 10, (g) => {
      seen.push(g.repoFullName);
      return g.workflows.length;
    });
    expect(seen).toEqual(["org/a", "org/b", "org/c"]);
  });
});

describe("computePageLayout — default accessor unchanged for RepoGroup", () => {
  it("matches the explicit items.length accessor", () => {
    const groups = [makeGroup("org/a", 7), makeGroup("org/b", 5), makeGroup("org/c", 9), makeGroup("org/d", 2)];
    expect(computePageLayout(groups, 10)).toEqual(
      computePageLayout(groups, 10, (g) => g.items.length)
    );
  });
});

describe("slicePageGroups — generic group shapes", () => {
  const groups = [
    makeWorkflowGroup("org/a", 2),
    makeWorkflowGroup("org/b", 2),
    makeWorkflowGroup("org/c", 2),
    makeWorkflowGroup("org/d", 2),
    makeWorkflowGroup("org/e", 2),
  ];
  const { boundaries, pageCount } = computePageLayout(groups, 5, countWorkflows);

  it("slices a non-RepoGroup shape by computed boundaries and preserves identity", () => {
    expect(pageCount).toBe(3);
    const page0 = slicePageGroups(groups, boundaries, pageCount, 0);
    const page1 = slicePageGroups(groups, boundaries, pageCount, 1);
    const page2 = slicePageGroups(groups, boundaries, pageCount, 2);
    expect(page0.map((g) => g.repoFullName)).toEqual(["org/a", "org/b"]);
    expect(page1.map((g) => g.repoFullName)).toEqual(["org/c", "org/d"]);
    expect(page2.map((g) => g.repoFullName)).toEqual(["org/e"]);
    expect(page0[0]).toBe(groups[0]);
    // Result keeps the workflows field (type-level: generic overload returns G[])
    expect(page2[0].workflows).toHaveLength(2);
  });

  it("clamps out-of-range pages for a generic shape", () => {
    expect(slicePageGroups(groups, boundaries, pageCount, -3).map((g) => g.repoFullName)).toEqual(["org/a", "org/b"]);
    expect(slicePageGroups(groups, boundaries, pageCount, 99).map((g) => g.repoFullName)).toEqual(["org/e"]);
  });

  it("returns every group when there is a single page", () => {
    expect(slicePageGroups(groups, [0], 1, 0)).toHaveLength(5);
  });
});

describe("slicePageGroups — RepoGroup call sites unchanged", () => {
  it("keeps the RepoGroup result type, including starCount", () => {
    const groups: RepoGroup<Item>[] = [
      { ...makeGroup("org/a", 2), starCount: 5 },
      makeGroup("org/b", 2),
    ];
    const result = slicePageGroups(groups, [0, 1], 2, 0);
    expect(result[0].starCount).toBe(5);
    expect(result[0].items).toHaveLength(2);
  });
});

describe("ensureLockedRepoGroups", () => {
  const emptyFactory = (name: string): RepoGroup<Item> => ({
    repoFullName: name,
    items: [],
  });

  it("returns groups unchanged when all locked repos are present", () => {
    const groups = [makeGroup("org/a", 3), makeGroup("org/b", 2)];
    const result = ensureLockedRepoGroups(groups, ["org/a", "org/b"], emptyFactory);
    expect(result).toBe(groups); // same reference — no copy
  });

  it("injects empty stubs for missing locked repos", () => {
    const groups = [makeGroup("org/a", 3)];
    const result = ensureLockedRepoGroups(groups, ["org/a", "org/b", "org/c"], emptyFactory);
    expect(result).toHaveLength(3);
    expect(result[0].repoFullName).toBe("org/a");
    expect(result[0].items).toHaveLength(3);
    expect(result[1].repoFullName).toBe("org/b");
    expect(result[1].items).toHaveLength(0);
    expect(result[2].repoFullName).toBe("org/c");
    expect(result[2].items).toHaveLength(0);
  });

  it("preserves existing groups in original order with stubs appended", () => {
    const groups = [makeGroup("org/x", 1), makeGroup("org/y", 2)];
    const result = ensureLockedRepoGroups(groups, ["org/missing"], emptyFactory);
    expect(result).toHaveLength(3);
    expect(result[0].repoFullName).toBe("org/x");
    expect(result[1].repoFullName).toBe("org/y");
    expect(result[2].repoFullName).toBe("org/missing");
  });

  it("no-op when lockedOrder is empty", () => {
    const groups = [makeGroup("org/a", 3)];
    const result = ensureLockedRepoGroups(groups, [], emptyFactory);
    expect(result).toBe(groups);
  });

  it("no-op when groups is empty and lockedOrder is empty", () => {
    const result = ensureLockedRepoGroups([], [], emptyFactory);
    expect(result).toEqual([]);
  });

  it("injects all locked repos when groups is empty", () => {
    const result = ensureLockedRepoGroups([], ["org/a", "org/b"], emptyFactory);
    expect(result).toHaveLength(2);
    expect(result[0].repoFullName).toBe("org/a");
    expect(result[0].items).toHaveLength(0);
    expect(result[1].repoFullName).toBe("org/b");
    expect(result[1].items).toHaveLength(0);
  });

  it("works with custom factory for different group shapes", () => {
    interface WfGroup { repoFullName: string; workflows: string[] }
    const wfFactory = (name: string): WfGroup => ({ repoFullName: name, workflows: [] });
    const groups: WfGroup[] = [{ repoFullName: "org/a", workflows: ["ci"] }];
    const result = ensureLockedRepoGroups(groups, ["org/a", "org/b"], wfFactory);
    expect(result).toHaveLength(2);
    expect(result[1].workflows).toEqual([]);
  });
});

describe("applyCustomOrder", () => {
  const keyFn = (item: Item) => String(item.id);

  it("returns items in the exact order when order fully matches", () => {
    const items = [makeItem("org/a", 1), makeItem("org/a", 2), makeItem("org/a", 3)];
    const result = applyCustomOrder(items, ["3", "1", "2"], keyFn);
    expect(result.map((i) => i.id)).toEqual([3, 1, 2]);
  });

  it("appends unlisted items at the end in original relative order", () => {
    const items = [makeItem("org/a", 1), makeItem("org/a", 2), makeItem("org/a", 3), makeItem("org/a", 4)];
    const result = applyCustomOrder(items, ["3", "1"], keyFn);
    expect(result.map((i) => i.id)).toEqual([3, 1, 2, 4]);
  });

  it("returns items unchanged by reference when order is empty", () => {
    const items = [makeItem("org/a", 1), makeItem("org/a", 2)];
    const result = applyCustomOrder(items, [], keyFn);
    expect(result).toBe(items); // same reference — no copy
  });

  it("silently ignores order keys not present in items", () => {
    const items = [makeItem("org/a", 1), makeItem("org/a", 2)];
    const result = applyCustomOrder(items, ["1", "99"], keyFn);
    expect(result.map((i) => i.id)).toEqual([1, 2]);
    expect(result).toHaveLength(2); // no phantom entry for the unmatched "99" key
  });

  it("keeps only the later item when two items share the same key", () => {
    const first = makeItem("org/a", 1);
    const second = makeItem("org/b", 1); // same keyFn() result ("1") as `first`
    // Route both through the "unreferenced" append path so the assertion
    // exercises dedup at map-build time, independent of the `order` walk.
    const result = applyCustomOrder([first, second], ["nonexistent"], keyFn);
    expect(result).toHaveLength(1);
    expect(result[0].repoFullName).toBe("org/b");
  });

  it("documents duplicate-entry behavior when a key appears twice in order", () => {
    // applyCustomOrder does not deduplicate `order` itself — a repeated key
    // pulls the same item into the result once per occurrence, per the
    // function's own doc comment ("order is walked as-is and is not itself
    // deduplicated"). This test pins that behavior rather than leaving it
    // unspecified.
    const item = makeItem("org/a", 1);
    const result = applyCustomOrder([item], ["1", "1"], keyFn);
    expect(result).toHaveLength(2);
    expect(result[0]).toBe(item);
    expect(result[1]).toBe(item);
  });
});

describe("groupKeys", () => {
  it("returns empty array for empty groups", () => {
    expect(groupKeys([])).toEqual([]);
  });

  it("extracts repoFullName in group order", () => {
    const groups = [makeGroup("org/alpha", 2), makeGroup("org/beta", 1), makeGroup("org/gamma", 3)];
    expect(groupKeys(groups)).toEqual(["org/alpha", "org/beta", "org/gamma"]);
  });
});

describe("indexGroups", () => {
  it("returns empty Map for empty groups", () => {
    const map = indexGroups([]);
    expect(map.size).toBe(0);
  });

  it("indexes groups by repoFullName preserving group references", () => {
    const g1 = makeGroup("org/alpha", 2);
    const g2 = makeGroup("org/beta", 1);
    const map = indexGroups([g1, g2]);
    expect(map.size).toBe(2);
    expect(map.get("org/alpha")).toBe(g1);
    expect(map.get("org/beta")).toBe(g2);
    expect(map.get("org/missing")).toBeUndefined();
  });
});

describe("arraysShallowEqual", () => {
  it("returns true for the same array reference", () => {
    const arr = ["org/a", "org/b"];
    expect(arraysShallowEqual(arr, arr)).toBe(true);
  });

  it("returns true for two empty arrays", () => {
    expect(arraysShallowEqual([], [])).toBe(true);
  });

  it("returns true for distinct arrays with identical elements in order", () => {
    expect(arraysShallowEqual(["org/a", "org/b"], ["org/a", "org/b"])).toBe(true);
  });

  it("returns false when lengths differ", () => {
    expect(arraysShallowEqual(["org/a"], ["org/a", "org/b"])).toBe(false);
    expect(arraysShallowEqual(["org/a", "org/b"], ["org/a"])).toBe(false);
  });

  it("returns false when elements differ or are in different order", () => {
    expect(arraysShallowEqual(["org/a", "org/b"], ["org/a", "org/c"])).toBe(false);
    expect(arraysShallowEqual(["org/a", "org/b"], ["org/b", "org/a"])).toBe(false);
  });
});
