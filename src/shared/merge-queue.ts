export const MERGE_QUEUE_ENTRY_STATES = ["QUEUED", "AWAITING_CHECKS", "MERGEABLE", "UNMERGEABLE", "LOCKED"] as const;
export type MergeQueueEntryState = (typeof MERGE_QUEUE_ENTRY_STATES)[number];

export interface MergeQueueChecks {
  total: number;
  finished: number;
  failed: number;
  rollup: string | null;
}

export interface MergeQueueEntry {
  id: string;
  prId: number;
  prNodeId: string;
  number: number;
  title: string;
  url: string;
  authorLogin: string;
  authorAvatarUrl: string;
  position: number;
  state: MergeQueueEntryState;
  jump: boolean;
  enqueuedAt: string;
  headSha: string | null;
  baseSha: string | null;
  checks: MergeQueueChecks | null;
}

export interface MergeQueue {
  id: string;
  repoFullName: string;
  baseRef: string;
  url: string;
  totalCount: number;
  entries: MergeQueueEntry[];
}

export interface MergeQueueMembership {
  prId: number;
  prNodeId: string;
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  repoFullName: string;
  baseRef: string;
  authorLogin: string;
  queueEnabled: boolean;
  inQueue: boolean;
  queueId: string | null;
  position: number | null;
  entryState: MergeQueueEntryState | null;
  enqueuedAt: string | null;
  enqueuerLogin: string;
}

export type EntryTrouble = "conflict" | "checks_failed" | "unmergeable";

/** Why an entry can't merge, or null when nothing is wrong with it. */
export function getEntryTrouble(state: MergeQueueEntryState, entry: MergeQueueEntry | null): EntryTrouble | null {
  if (state !== "UNMERGEABLE") return null;
  if (!entry) return "unmergeable";
  // GitHub can't build a merge commit for a conflicting entry, so it has no head.
  if (entry.headSha === null) return "conflict";
  const rollup = entry.checks?.rollup;
  return rollup === "FAILURE" || rollup === "ERROR" ? "checks_failed" : "unmergeable";
}

// ── Queries ──────────────────────────────────────────────────────────────────
// Two fields on these types must stay unselected: the queue's settings object needs
// admin access, and the head commit's commit date is not when the entry was built.

export const MERGE_QUEUE_MEMBERSHIP_QUERY = `
  query($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on PullRequest {
        id
        databaseId
        number
        title
        url
        state
        baseRefName
        author { login }
        repository { nameWithOwner }
        isMergeQueueEnabled
        isInMergeQueue
        mergeQueue { id }
        mergeQueueEntry {
          position
          state
          enqueuedAt
          enqueuer { login }
        }
      }
    }
    rateLimit { cost limit remaining resetAt }
  }
`;

export const MERGE_QUEUES_QUERY = `
  query($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on MergeQueue {
        id
        url
        repository { nameWithOwner }
        entries(first: 100) {
          totalCount
          nodes {
            id
            position
            state
            jump
            enqueuedAt
            baseCommit { oid }
            headCommit {
              oid
              statusCheckRollup {
                state
                contexts {
                  checkRunCountsByState { state count }
                  statusContextCountsByState { state count }
                }
              }
            }
            pullRequest {
              id
              databaseId
              number
              title
              url
              author { login avatarUrl }
            }
          }
        }
      }
    }
    rateLimit { cost limit remaining resetAt }
  }
`;

// ── Raw GraphQL shapes ───────────────────────────────────────────────────────

export interface RawStateCount {
  state: string;
  count: number;
}

export interface RawMergeQueueEntry {
  id: string;
  position: number;
  state: string;
  jump: boolean;
  enqueuedAt: string;
  baseCommit: { oid: string } | null;
  headCommit: {
    oid: string;
    statusCheckRollup: {
      state: string;
      contexts: {
        checkRunCountsByState: RawStateCount[] | null;
        statusContextCountsByState: RawStateCount[] | null;
      };
    } | null;
  } | null;
  pullRequest: {
    id: string;
    databaseId: number;
    number: number;
    title: string;
    url: string;
    author: { login: string; avatarUrl: string } | null;
  } | null;
}

export interface RawMergeQueue {
  id: string;
  url: string;
  repository: { nameWithOwner: string };
  entries: { totalCount: number; nodes: (RawMergeQueueEntry | null)[] | null };
}

export interface RawMergeQueueMembership {
  id: string;
  databaseId: number;
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  baseRefName: string;
  author: { login: string } | null;
  repository: { nameWithOwner: string };
  isMergeQueueEnabled: boolean;
  isInMergeQueue: boolean;
  mergeQueue: { id: string } | null;
  mergeQueueEntry: {
    position: number;
    state: string;
    enqueuedAt: string;
    enqueuer: { login: string } | null;
  } | null;
}

// ── Mappers ──────────────────────────────────────────────────────────────────

const UNFINISHED_STATES = new Set(["IN_PROGRESS", "QUEUED", "WAITING", "PENDING", "EXPECTED", "ACTION_REQUIRED"]);
const FAILED_STATES = new Set(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "CANCELLED", "ERROR"]);

function mapEntryState(state: string): MergeQueueEntryState {
  return MERGE_QUEUE_ENTRY_STATES.find((known) => known === state) ?? "QUEUED";
}

function mapChecks(head: RawMergeQueueEntry["headCommit"]): MergeQueueChecks | null {
  const rollup = head?.statusCheckRollup;
  if (!rollup) return null;
  const checks: MergeQueueChecks = { total: 0, finished: 0, failed: 0, rollup: rollup.state };
  const counts = [
    ...(rollup.contexts.checkRunCountsByState ?? []),
    ...(rollup.contexts.statusContextCountsByState ?? []),
  ];
  for (const { state, count } of counts) {
    checks.total += count;
    if (!UNFINISHED_STATES.has(state)) checks.finished += count;
    if (FAILED_STATES.has(state)) checks.failed += count;
  }
  return checks;
}

/** Reads the branch from `https://github.com/{owner}/{repo}/queue/{branch}`. */
function baseRefFromQueueUrl(url: string, repoFullName: string): string {
  // Anchored on the repo path: the repo or the branch can itself contain "queue/".
  const marker = `/${repoFullName}/queue/`.toLowerCase();
  const start = url.toLowerCase().indexOf(marker);
  if (start === -1) return "";
  const encoded = url.slice(start + marker.length);
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

/** Returns null for an empty queue. Entries whose pull request the viewer can't see are dropped. */
export function mapMergeQueue(raw: RawMergeQueue): MergeQueue | null {
  const { totalCount } = raw.entries;
  if (totalCount === 0) return null;
  const entries: MergeQueueEntry[] = [];
  for (const node of raw.entries.nodes ?? []) {
    const pr = node?.pullRequest;
    if (!node || !pr) continue;
    entries.push({
      id: node.id,
      prId: pr.databaseId,
      prNodeId: pr.id,
      number: pr.number,
      title: pr.title,
      url: pr.url,
      authorLogin: pr.author?.login ?? "",
      authorAvatarUrl: pr.author?.avatarUrl ?? "",
      position: node.position,
      state: mapEntryState(node.state),
      jump: node.jump,
      enqueuedAt: node.enqueuedAt,
      headSha: node.headCommit?.oid ?? null,
      baseSha: node.baseCommit?.oid ?? null,
      checks: mapChecks(node.headCommit),
    });
  }
  entries.sort((a, b) => a.position - b.position);
  const repoFullName = raw.repository.nameWithOwner;
  return {
    id: raw.id,
    repoFullName,
    baseRef: baseRefFromQueueUrl(raw.url, repoFullName),
    url: raw.url,
    totalCount,
    entries,
  };
}

export function mapMembership(raw: RawMergeQueueMembership): MergeQueueMembership {
  const entry = raw.mergeQueueEntry;
  return {
    prId: raw.databaseId,
    prNodeId: raw.id,
    number: raw.number,
    title: raw.title,
    url: raw.url,
    state: raw.state,
    repoFullName: raw.repository.nameWithOwner,
    baseRef: raw.baseRefName,
    authorLogin: raw.author?.login ?? "",
    queueEnabled: raw.isMergeQueueEnabled,
    inQueue: raw.isInMergeQueue,
    queueId: raw.mergeQueue?.id ?? null,
    position: entry?.position ?? null,
    entryState: entry ? mapEntryState(entry.state) : null,
    enqueuedAt: entry?.enqueuedAt ?? null,
    enqueuerLogin: entry?.enqueuer?.login ?? "",
  };
}

/** Plain-language text for the `reason` GitHub gives when a pull request leaves the queue. */
export function describeRemovalReason(reason: string | null, actorLogin: string): string {
  switch (reason) {
    case null:
      return "Removed from the queue. GitHub gave no reason";
    case "merged":
    case "already_merged":
      return "Merged";
    case "failed_checks":
      return "Removed: a required check failed";
    case "merge_conflict":
      return "Removed: conflicts with the base branch or a PR ahead of it";
    case "checks_timed_out":
      return "Removed: checks took longer than the queue allows";
    case "invalid_merge_commit":
      return "Removed: GitHub couldn't build a valid merge commit";
    case "stack_invalidated":
      return "Removed: another PR in its stack left the queue";
    case "branch_protection_failure":
      return "Removed: a branch rule isn't met";
    case "manual":
      if (!actorLogin) return "Removed by someone";
      return `Removed by ${actorLogin === "github-merge-queue" ? "GitHub" : actorLogin}`;
    case "closed":
      return "Left the queue: the pull request was closed";
    default:
      return `Removed from the queue: ${reason.replaceAll("_", " ")}`;
  }
}
