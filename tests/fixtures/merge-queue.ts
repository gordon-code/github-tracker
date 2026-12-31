import type {
  RawMergeQueue,
  RawMergeQueueEntry,
  RawMergeQueueMembership,
  RawStateCount,
} from "../../src/shared/merge-queue.js";

// Raw GraphQL nodes for the made-up repo acme/widgets, branch main, PRs 101-106.

export const REPO = "acme/widgets";
export const QUEUE_ID = "MQ_acme_widgets_main";
export const QUEUE_URL = `https://github.com/${REPO}/queue/main`;

/** A 40-character hex SHA that is unique per `n`. */
export function sha(n: number): string {
  return n.toString(16).padStart(40, "0");
}

export function prNodeId(number: number): string {
  return `PR_${number}`;
}

/** Database IDs differ from PR numbers so tests catch code that mixes the two up. */
export function prDbId(number: number): number {
  return number + 9000;
}

export function rawHead(n: number, state: string, checkRuns: RawStateCount[], statuses: RawStateCount[] = []): RawMergeQueueEntry["headCommit"] {
  return {
    oid: sha(n),
    statusCheckRollup: {
      state,
      contexts: { checkRunCountsByState: checkRuns, statusContextCountsByState: statuses },
    },
  };
}

export function rawEntry(number: number, position: number, overrides: Partial<RawMergeQueueEntry> = {}): RawMergeQueueEntry {
  return {
    id: `MQE_${number}`,
    position,
    state: "AWAITING_CHECKS",
    jump: false,
    enqueuedAt: "2026-01-10T08:00:00Z",
    baseCommit: { oid: sha(position) },
    headCommit: rawHead(position + 1, "PENDING", [
      { state: "SUCCESS", count: 15 },
      { state: "IN_PROGRESS", count: 2 },
    ]),
    pullRequest: {
      id: prNodeId(number),
      databaseId: prDbId(number),
      number,
      title: `Widget change ${number}`,
      url: `https://github.com/${REPO}/pull/${number}`,
      author: { login: "octocat", avatarUrl: "https://avatars.githubusercontent.com/u/1" },
    },
    ...overrides,
  };
}

export function rawQueue(entries: (RawMergeQueueEntry | null)[], overrides: Partial<RawMergeQueue> = {}): RawMergeQueue {
  return {
    id: QUEUE_ID,
    url: QUEUE_URL,
    repository: { nameWithOwner: REPO },
    entries: { totalCount: entries.length, nodes: entries },
    ...overrides,
  };
}

export function rawMembership(number: number, position: number | null, overrides: Partial<RawMergeQueueMembership> = {}): RawMergeQueueMembership {
  return {
    id: prNodeId(number),
    databaseId: prDbId(number),
    number,
    title: `Widget change ${number}`,
    url: `https://github.com/${REPO}/pull/${number}`,
    state: "OPEN",
    baseRefName: "main",
    author: { login: "octocat" },
    repository: { nameWithOwner: REPO },
    isMergeQueueEnabled: true,
    isInMergeQueue: position !== null,
    mergeQueue: { id: QUEUE_ID },
    mergeQueueEntry:
      position === null
        ? null
        : { position, state: "AWAITING_CHECKS", enqueuedAt: "2026-01-10T08:00:00Z", enqueuer: { login: "octocat" } },
    ...overrides,
  };
}

/** Five entries, all building. */
export const healthyQueue = rawQueue([101, 102, 103, 104, 105].map((number, i) => rawEntry(number, i + 1)));

/** The first entry's required check failed; the ones behind it are still building. */
export const failingAhead = rawQueue([
  rawEntry(101, 1, {
    state: "UNMERGEABLE",
    headCommit: rawHead(2, "FAILURE", [{ state: "SUCCESS", count: 16 }, { state: "FAILURE", count: 1 }]),
  }),
  rawEntry(102, 2),
  rawEntry(103, 3),
]);

/** The second entry conflicts, so GitHub built no head commit for it. */
export const conflictInQueue = rawQueue([
  rawEntry(101, 1),
  rawEntry(102, 2, { state: "UNMERGEABLE", headCommit: null }),
  rawEntry(103, 3),
]);

/** An optional check failed, but the first entry can still merge. */
export const optionalFailure = rawQueue([
  rawEntry(101, 1, {
    state: "MERGEABLE",
    headCommit: rawHead(2, "FAILURE", [{ state: "SUCCESS", count: 16 }, { state: "FAILURE", count: 1 }]),
  }),
  ...[102, 103, 104, 105].map((number, i) => rawEntry(number, i + 2)),
]);

/** 101 was removed, so 102 and 103 moved up and got new head commits with no finished checks. */
export const rebuiltAfterRemoval = rawQueue(
  [102, 103].map((number, i) =>
    rawEntry(number, i + 1, { headCommit: rawHead(50 + i, "PENDING", [{ state: "QUEUED", count: 17 }]) }),
  ),
);

/** 106 jumped ahead of entries queued before it; GitHub returned it last. */
export const jumpedQueue = rawQueue([
  rawEntry(101, 2),
  rawEntry(102, 3),
  rawEntry(106, 1, { jump: true, enqueuedAt: "2026-01-10T09:00:00Z" }),
]);

/** 101 and 102 are stacked: 102 is built on top of 101's head commit. */
export const stackedFirst = rawQueue([
  rawEntry(101, 1),
  rawEntry(102, 2, { baseCommit: { oid: sha(2) } }),
]);

/** A pull request whose base branch has no merge queue. */
export const noQueueMembership = rawMembership(106, null, { isMergeQueueEnabled: false, mergeQueue: null });
