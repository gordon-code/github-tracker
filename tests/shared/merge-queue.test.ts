import { describe, it, expect } from "vitest";
import {
  MERGE_QUEUES_QUERY,
  MERGE_QUEUE_ENTRY_STATES,
  MERGE_QUEUE_MEMBERSHIP_QUERY,
  describeRemovalReason,
  getEntryTrouble,
  mapMembership,
  mapMergeQueue,
  type MergeQueueEntry,
} from "../../src/shared/merge-queue";
import {
  QUEUE_ID,
  conflictInQueue,
  failingAhead,
  healthyQueue,
  jumpedQueue,
  noQueueMembership,
  optionalFailure,
  prDbId,
  prNodeId,
  rawEntry,
  rawHead,
  rawMembership,
  rawQueue,
  rebuiltAfterRemoval,
  sha,
  stackedFirst,
} from "../fixtures/merge-queue";

function entryOf(raw: Parameters<typeof rawEntry>[2]): MergeQueueEntry {
  return mapMergeQueue(rawQueue([rawEntry(101, 1, raw)]))!.entries[0];
}

describe("mapMergeQueue", () => {
  it("maps a queue and its entries", () => {
    const queue = mapMergeQueue(healthyQueue)!;
    expect(queue).toMatchObject({
      id: QUEUE_ID,
      repoFullName: "acme/widgets",
      baseRef: "main",
      url: "https://github.com/acme/widgets/queue/main",
      totalCount: 5,
    });
    expect(queue.entries[0]).toEqual({
      id: "MQE_101",
      prId: prDbId(101),
      prNodeId: prNodeId(101),
      number: 101,
      title: "Widget change 101",
      url: "https://github.com/acme/widgets/pull/101",
      authorLogin: "octocat",
      authorAvatarUrl: "https://avatars.githubusercontent.com/u/1",
      position: 1,
      state: "AWAITING_CHECKS",
      jump: false,
      enqueuedAt: "2026-01-10T08:00:00Z",
      headSha: sha(2),
      baseSha: sha(1),
      checks: { total: 17, finished: 15, failed: 0, rollup: "PENDING" },
    });
  });

  it("sorts entries by position", () => {
    const queue = mapMergeQueue(jumpedQueue)!;
    expect(queue.entries.map((e) => [e.number, e.position, e.jump])).toEqual([
      [106, 1, true],
      [101, 2, false],
      [102, 3, false],
    ]);
  });

  it("drops null nodes and entries without a pull request but keeps the total", () => {
    const queue = mapMergeQueue(rawQueue([null, rawEntry(101, 2, { pullRequest: null }), rawEntry(102, 3)]))!;
    expect(queue.entries.map((e) => e.number)).toEqual([102]);
    expect(queue.totalCount).toBe(3);
  });

  it("returns null for an empty queue", () => {
    expect(mapMergeQueue(rawQueue([]))).toBeNull();
  });

  it("maps a deleted author to empty strings", () => {
    const entry = entryOf({ pullRequest: { ...rawEntry(101, 1).pullRequest!, author: null } });
    expect(entry).toMatchObject({ authorLogin: "", authorAvatarUrl: "" });
  });

  it.each([
    ["https://github.com/acme/widgets/queue/release%2F1.2", "acme/widgets", "release/1.2"],
    ["https://github.com/acme/widgets/queue/release/1.2", "acme/widgets", "release/1.2"],
    ["https://github.com/acme/queue/queue/main", "acme/queue", "main"],
    ["https://github.com/acme/widgets/queue/fix/queue/order", "acme/widgets", "fix/queue/order"],
    ["https://github.com/acme/widgets/queue/50%", "acme/widgets", "50%"],
  ])("reads the base branch from %s", (url, nameWithOwner, expected) => {
    const queue = mapMergeQueue(rawQueue([rawEntry(101, 1)], { url, repository: { nameWithOwner } }))!;
    expect(queue.baseRef).toBe(expected);
  });

  it.each(["IN_PROGRESS", "QUEUED", "WAITING", "PENDING", "EXPECTED", "ACTION_REQUIRED"])("counts %s as unfinished", (state) => {
    expect(entryOf({ headCommit: rawHead(2, "PENDING", [{ state, count: 3 }]) }).checks)
      .toMatchObject({ total: 3, finished: 0, failed: 0 });
  });

  it.each(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "CANCELLED", "ERROR"])("counts %s as failed", (state) => {
    expect(entryOf({ headCommit: rawHead(2, "FAILURE", [{ state, count: 3 }]) }).checks)
      .toMatchObject({ total: 3, finished: 3, failed: 3 });
  });

  it.each(["SUCCESS", "SKIPPED", "NEUTRAL", "STALE"])("counts %s as finished without failing", (state) => {
    expect(entryOf({ headCommit: rawHead(2, "SUCCESS", [{ state, count: 3 }]) }).checks)
      .toMatchObject({ total: 3, finished: 3, failed: 0 });
  });

  it("adds check runs and commit statuses together", () => {
    const headCommit = rawHead(2, "FAILURE", [{ state: "SUCCESS", count: 4 }], [{ state: "ERROR", count: 1 }, { state: "EXPECTED", count: 2 }]);
    expect(entryOf({ headCommit }).checks).toEqual({ total: 7, finished: 5, failed: 1, rollup: "FAILURE" });
  });

  it("handles a missing head commit and a missing rollup", () => {
    expect(entryOf({ headCommit: null })).toMatchObject({ headSha: null, checks: null });
    expect(entryOf({ headCommit: { oid: sha(7), statusCheckRollup: null } })).toMatchObject({ headSha: sha(7), checks: null });
  });

  it("maps every known entry state to itself and an unknown one to QUEUED", () => {
    for (const state of MERGE_QUEUE_ENTRY_STATES) expect(entryOf({ state }).state).toBe(state);
    expect(entryOf({ state: "BRAND_NEW" }).state).toBe("QUEUED");
  });

  it("maps rebuilt and stacked entries", () => {
    expect(mapMergeQueue(rebuiltAfterRemoval)!.entries.map((e) => [e.position, e.checks?.finished])).toEqual([[1, 0], [2, 0]]);
    const [first, second] = mapMergeQueue(stackedFirst)!.entries;
    expect(second.baseSha).toBe(first.headSha);
  });
});

describe("mapMembership", () => {
  it("maps a queued pull request", () => {
    expect(mapMembership(rawMembership(103, 3))).toEqual({
      prId: prDbId(103),
      prNodeId: prNodeId(103),
      number: 103,
      title: "Widget change 103",
      url: "https://github.com/acme/widgets/pull/103",
      state: "OPEN",
      repoFullName: "acme/widgets",
      baseRef: "main",
      authorLogin: "octocat",
      queueEnabled: true,
      inQueue: true,
      queueId: QUEUE_ID,
      position: 3,
      entryState: "AWAITING_CHECKS",
      enqueuedAt: "2026-01-10T08:00:00Z",
      enqueuerLogin: "octocat",
    });
  });

  it("maps a pull request without a queue", () => {
    expect(mapMembership(noQueueMembership)).toMatchObject({
      queueEnabled: false, inQueue: false, queueId: null, position: null, entryState: null, enqueuedAt: null, enqueuerLogin: "",
    });
  });

  it("maps a null author, a null enqueuer and an unknown state", () => {
    const raw = rawMembership(101, 1, {
      author: null,
      mergeQueueEntry: { position: 1, state: "BRAND_NEW", enqueuedAt: "2026-01-10T08:00:00Z", enqueuer: null },
    });
    expect(mapMembership(raw)).toMatchObject({ authorLogin: "", enqueuerLogin: "", entryState: "QUEUED" });
  });
});

describe("getEntryTrouble", () => {
  const troubles = (raw: Parameters<typeof mapMergeQueue>[0]) =>
    mapMergeQueue(raw)!.entries.map((e) => getEntryTrouble(e.state, e));

  it("reports a conflict when an unmergeable entry has no head", () => {
    expect(troubles(conflictInQueue)).toEqual([null, "conflict", null]);
  });

  it("reports failed checks for a FAILURE or ERROR rollup", () => {
    expect(troubles(failingAhead)).toEqual(["checks_failed", null, null]);
    const errored = entryOf({ state: "UNMERGEABLE", headCommit: rawHead(2, "ERROR", []) });
    expect(getEntryTrouble("UNMERGEABLE", errored)).toBe("checks_failed");
  });

  it("falls back to unmergeable for other rollups and unknown entries", () => {
    expect(getEntryTrouble("UNMERGEABLE", entryOf({ state: "UNMERGEABLE" }))).toBe("unmergeable");
    const noRollup = entryOf({ state: "UNMERGEABLE", headCommit: { oid: sha(2), statusCheckRollup: null } });
    expect(getEntryTrouble("UNMERGEABLE", noRollup)).toBe("unmergeable");
    expect(getEntryTrouble("UNMERGEABLE", null)).toBe("unmergeable");
  });

  it("reports nothing for other states, even with a FAILURE rollup", () => {
    expect(troubles(optionalFailure)[0]).toBeNull();
    const failed = mapMergeQueue(failingAhead)!.entries[0];
    for (const state of MERGE_QUEUE_ENTRY_STATES.filter((s) => s !== "UNMERGEABLE")) {
      expect(getEntryTrouble(state, failed)).toBeNull();
    }
  });
});

describe("describeRemovalReason", () => {
  it.each([
    ["merged", "octocat", "Merged"],
    ["already_merged", "octocat", "Merged"],
    ["failed_checks", "octocat", "Removed: a required check failed"],
    ["merge_conflict", "octocat", "Removed: conflicts with the base branch or a PR ahead of it"],
    ["checks_timed_out", "octocat", "Removed: checks took longer than the queue allows"],
    ["invalid_merge_commit", "octocat", "Removed: GitHub couldn't build a valid merge commit"],
    ["stack_invalidated", "octocat", "Removed: another PR in its stack left the queue"],
    ["branch_protection_failure", "octocat", "Removed: a branch rule isn't met"],
    ["manual", "octocat", "Removed by octocat"],
    ["manual", "github-merge-queue", "Removed by GitHub"],
    ["manual", "", "Removed by someone"],
    ["closed", "octocat", "Left the queue: the pull request was closed"],
    [null, "octocat", "Removed from the queue. GitHub gave no reason"],
    ["some_new_reason", "octocat", "Removed from the queue: some new reason"],
  ])("describes %s by %j", (reason, actor, expected) => {
    expect(describeRemovalReason(reason, actor)).toBe(expected);
  });
});

describe("queries", () => {
  it.each([MERGE_QUEUE_MEMBERSHIP_QUERY, MERGE_QUEUES_QUERY])("selects only fields that are safe to read", (query) => {
    expect(query).not.toContain("configuration");
    expect(query).not.toContain("committedDate");
    expect(query).toContain("query($ids: [ID!]!)");
    expect(query).toMatch(/rateLimit \{ cost limit remaining resetAt \}\s*\}\s*$/);
  });
});
