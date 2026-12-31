import { unwrap } from "solid-js/store";
import { getClient } from "../services/github";
import { isGitHubApiOutage } from "../services/github-status";
import {
  MAX_WATCHED_QUEUES,
  fetchMergeQueues,
  fetchQueueDiscovery,
  fetchQueueMembership,
  type FetchOutcome,
  type GitHubClient,
} from "../services/merge-queue";
import { identityEpoch } from "../stores/auth";
import { commitMergeQueueState, mergeQueueState, setMergeQueueLoadFailed } from "../stores/merge-queue";
import { setsEqual } from "./collections";
import { dismissNotificationBySource, pushNotification } from "./errors";
import { isSecondaryRateLimited } from "./secondary-rate-limit";
import type { MergeQueue, MergeQueueMembership } from "../../shared/merge-queue";
import type { PullRequest, RepoRef } from "../../shared/types";

const MIN_INTERVAL_SEC = 30;
const MAX_BACKOFF_MULTIPLIER = 8;
const MAX_TICK_CANDIDATES = 100;
const NO_QUEUE_TTL_MS = 30 * 60_000;
const FULL_REFRESH_DEDUPE_MS = 10_000;
const ACCESS_NOTIFICATION_SOURCE = "merge-queue-access";
const MAX_REPOS_IN_WARNING = 3;

export interface MergeQueueControllerDeps {
  getPullRequests: () => readonly PullRequest[];
  getLogin: () => string;
  getRepos: () => readonly RepoRef[];
  getPinnedPrIds: () => ReadonlySet<number>;
  getIntervalSec: () => number;
  isLeader: () => boolean;
}

type MembershipResult = Awaited<ReturnType<typeof fetchQueueMembership>>;
type QueuesResult = Awaited<ReturnType<typeof fetchMergeQueues>>;

function sameLogin(a: string, login: string): boolean {
  return login !== "" && a.toLowerCase() === login.toLowerCase();
}

/** False when a fetch failed without telling us anything. */
function wasAnswered(outcome: FetchOutcome, ...parts: { size: number }[]): boolean {
  return !outcome.hadErrors || parts.some((part) => part.size > 0);
}

/** Stands in for a membership request that wasn't sent. */
function skippedMembership(): MembershipResult {
  return { members: new Map(), forbiddenPrNodeIds: new Set(), missingPrNodeIds: new Set(), hadErrors: true, rateLimited: false };
}

function accessWarning(repos: string[]): string {
  const listed = repos.slice(0, MAX_REPOS_IN_WARNING).join(", ");
  const more = repos.length - MAX_REPOS_IN_WARNING;
  return `Your token can't read merge queues in ${listed}${more > 0 ? ` and ${more} more` : ""}, so they aren't shown.`;
}

/**
 * Polls merge queues for the dashboard and commits the result to stores/merge-queue.
 * A full refresh checks every open pull request; between those, ticks re-check only the
 * ones whose base branch has a queue.
 */
export function createMergeQueueController(deps: MergeQueueControllerDeps): { onFullRefresh(): void; destroy(): void } {
  let destroyed = false;
  let running = false;
  let runAbort: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  let lastRunAt = 0;
  let lastFull: { at: number; login: string; nodeIds: ReadonlySet<string>; repoKeys: ReadonlySet<string> } | null = null;

  /** onFullRefresh() was called while a run was in flight. */
  let refreshPending = false;
  /** onFullRefresh() was skipped because this tab is hidden and doesn't lead. */
  let deferredWhileHidden = false;
  /** A full refresh couldn't read anything, so the next run has to be a full one. */
  let fullOwed = false;

  /** Node IDs of pull requests worth re-checking on each tick. */
  let candidates = new Set<string>();
  const noQueueSince = new Map<string, number>();

  let discoveryForbidden = new Set<string>();
  const membershipForbidden = new Map<string, string>();
  let shownWarning: string | null | undefined;

  function delayMs(): number {
    return Math.max(MIN_INTERVAL_SEC, deps.getIntervalSec()) * 1000 * Math.min(2 ** failures, MAX_BACKOFF_MULTIPLIER);
  }

  function clearTimer(): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  function schedule(): void {
    clearTimer();
    if (destroyed || document.hidden || (candidates.size === 0 && !fullOwed)) return;
    timer = setTimeout(() => {
      timer = null;
      if (!document.hidden) void run(fullOwed);
    }, delayMs());
  }

  function openPullRequests(): (PullRequest & { nodeId: string })[] {
    return deps.getPullRequests().filter((pr): pr is PullRequest & { nodeId: string } => pr.state === "OPEN" && Boolean(pr.nodeId));
  }

  function isMine(member: MergeQueueMembership): boolean {
    const login = deps.getLogin();
    return sameLogin(member.authorLogin, login) || sameLogin(member.enqueuerLogin, login);
  }

  function updateAccessWarning(queueForbidden: Iterable<string>): void {
    const byKey = new Map<string, string>();
    for (const repo of [...discoveryForbidden, ...membershipForbidden.values(), ...queueForbidden]) {
      byKey.set(repo.toLowerCase(), repo);
    }
    const next = byKey.size > 0 ? accessWarning([...byKey.values()].toSorted((a, b) => a.localeCompare(b))) : null;
    // Pushing only on a change keeps a dismissed warning dismissed.
    if (next === shownWarning) return;
    shownWarning = next;
    if (next === null) dismissNotificationBySource(ACCESS_NOTIFICATION_SOURCE);
    else pushNotification(ACCESS_NOTIFICATION_SOURCE, next, "warning", false, undefined, { silentToast: true });
  }

  /** Up to MAX_TICK_CANDIDATES node IDs: queued first, then pinned, then mine, then the rest. */
  function pickCandidates(previous: ReadonlyMap<string, MergeQueueMembership>): string[] {
    const pinned = deps.getPinnedPrIds();
    const login = deps.getLogin();
    const prs = new Map(openPullRequests().map((pr) => [pr.nodeId, pr]));
    const rank = (nodeId: string): number => {
      const member = previous.get(nodeId);
      const pr = prs.get(nodeId);
      if (member?.inQueue) return 0;
      if (pinned.has(member?.prId ?? pr?.id ?? -1)) return 1;
      if (member ? isMine(member) : sameLogin(pr?.userLogin ?? "", login)) return 2;
      return 3;
    };
    return [...candidates]
      .map((nodeId) => ({ nodeId, rank: rank(nodeId) }))
      .toSorted((a, b) => a.rank - b.rank)
      .slice(0, MAX_TICK_CANDIDATES)
      .map(({ nodeId }) => nodeId);
  }

  /**
   * Applies a membership answer to `members` and `nextCandidates`. Requested pull requests
   * that weren't answered keep their earlier value and stay candidates.
   */
  function applyMembership(
    requested: readonly string[],
    result: MembershipResult,
    previous: ReadonlyMap<string, MergeQueueMembership>,
    members: Map<number, MergeQueueMembership>,
    nextCandidates: Set<string>,
  ): Set<number> {
    const updatedPrIds = new Set<number>();
    const answered = new Map([...result.members.values()].map((member) => [member.prNodeId, member]));
    const prRepos = new Map(openPullRequests().map((pr) => [pr.nodeId, pr.repoFullName]));
    for (const nodeId of requested) {
      const before = previous.get(nodeId);
      const member = answered.get(nodeId);
      if (!member && !result.missingPrNodeIds.has(nodeId) && !result.forbiddenPrNodeIds.has(nodeId)) {
        if (before) members.set(before.prId, before);
        nextCandidates.add(nodeId);
        continue;
      }
      if (before) {
        members.delete(before.prId);
        updatedPrIds.add(before.prId);
      }
      nextCandidates.delete(nodeId);
      if (member?.state === "OPEN" && (member.queueEnabled || member.inQueue)) {
        members.set(member.prId, member);
        updatedPrIds.add(member.prId);
        nextCandidates.add(nodeId);
      }
    }
    for (const member of answered.values()) membershipForbidden.delete(member.repoFullName.toLowerCase());
    for (const nodeId of result.forbiddenPrNodeIds) {
      const repo = prRepos.get(nodeId) ?? previous.get(nodeId)?.repoFullName;
      if (repo) membershipForbidden.set(repo.toLowerCase(), repo);
    }
    return updatedPrIds;
  }

  /** Loads the watched queues, then commits everything. Returns true when the queue fetch had errors. */
  async function fetchQueuesAndCommit(
    client: GitHubClient,
    isStale: () => boolean,
    signal: AbortSignal,
    allowWhenHidden: boolean,
    skipQueues: boolean,
    previousMembers: Readonly<Record<number, MergeQueueMembership>>,
    members: Map<number, MergeQueueMembership>,
    updatedPrIds: ReadonlySet<number>,
    nextCandidates: Set<string>,
  ): Promise<boolean> {
    const pinned = deps.getPinnedPrIds();
    const watchedPrIds: Record<number, true> = {};
    const queued: (MergeQueueMembership & { queueId: string })[] = [];
    for (const member of members.values()) {
      if (!isMine(member) && !pinned.has(member.prId)) continue;
      watchedPrIds[member.prId] = true;
      const { queueId } = member;
      if (member.inQueue && queueId !== null) queued.push({ ...member, queueId });
    }
    const queueRepos = new Map(
      queued.toSorted((a, b) => Number(isMine(b)) - Number(isMine(a))).map((member) => [member.queueId, member.repoFullName]),
    );
    const queueIds = [...queueRepos.keys()].slice(0, MAX_WATCHED_QUEUES);
    const hiddenSkip = !allowWhenHidden && document.hidden;
    let result: QueuesResult = { queues: [], forbiddenIds: new Set(), hadErrors: queueIds.length > 0 && !hiddenSkip, rateLimited: false };
    if (queueIds.length > 0 && !hiddenSkip && !skipQueues && !isGitHubApiOutage()) {
      try {
        result = await fetchMergeQueues(client, queueIds, isStale, signal);
      } catch (err) {
        // A 401. The membership was read, so commit it anyway.
        if (!isStale()) console.warn("[merge-queue] Loading queues failed:", err);
      }
      if (isStale()) return false;
    }

    const previous = unwrap(mergeQueueState);
    const fetched = new Map(result.queues.map((queue) => [queue.id, queue]));
    const queues: MergeQueue[] = [];
    const unreadableQueueIds: Record<string, true> = {};
    const queueSkippedOrErrored = result.hadErrors || hiddenSkip;
    for (const id of queueIds) {
      const queue = fetched.get(id);
      if (result.forbiddenIds.has(id) || (!queue && queueSkippedOrErrored && previous.unreadableQueueIds[id])) {
        unreadableQueueIds[id] = true;
        continue;
      }
      if (queue) {
        queues.push(queue);
        continue;
      }
      // A queue that failed to load, was skipped while hidden, or came back empty while a
      // pull request says it is in it, keeps its earlier value until the next tick settles it.
      // When the queue fetch errored or was skipped, drop any cached entry whose fresh
      // membership already moved or changed state so stale details never hide newer status.
      const prevQueue = previous.queues.find((q) => q.id === id);
      if (prevQueue) {
        if (queueSkippedOrErrored) {
          const freshEntries = prevQueue.entries.filter((entry) => {
            if (!updatedPrIds.has(entry.prId)) return true;
            const member = members.get(entry.prId);
            if (!member || !member.inQueue || member.queueId !== id) return false;
            if (member.position !== null && member.position !== entry.position) return false;
            if (member.entryState !== null && member.entryState !== entry.state) return false;
            return true;
          });
          let maxPosition = 0;
          for (const member of members.values()) {
            if (member.inQueue && member.queueId === id && member.position !== null && member.position > maxPosition) {
              maxPosition = member.position;
            }
          }
          const totalCount = maxPosition > prevQueue.totalCount ? 0 : prevQueue.totalCount;
          queues.push(
            freshEntries.length === prevQueue.entries.length && totalCount === prevQueue.totalCount
              ? prevQueue
              : { ...prevQueue, totalCount, entries: freshEntries },
          );
        } else {
          queues.push(prevQueue);
        }
      }
    }

    // A pull request can leave the queue between the two requests. Keep its earlier
    // membership (and the previous queue only when the fresh queue came back empty)
    // without splicing stale positions into a fresh queue snapshot; the next tick decides.
    for (const { prId, queueId } of queued) {
      if (!queueIds.includes(queueId) || result.forbiddenIds.has(queueId) || hiddenSkip) continue;
      const queue = fetched.get(queueId);
      const left = queue
        ? queue.totalCount <= queue.entries.length && !queue.entries.some((entry) => entry.prId === prId)
        : !result.hadErrors;
      if (!left) continue;
      const before = previousMembers[prId];
      if (before) members.set(prId, before);
      else members.delete(prId);
      const queueBefore = previous.queues.find((q) => q.id === queueId);
      const entryBefore = queueBefore?.entries.find((entry) => entry.prId === prId);
      if (queueBefore && entryBefore && !queues.some((q) => q.id === queueId)) {
        queues.push(queueBefore);
      }
    }

    candidates = nextCandidates;
    // The store takes ownership of what it is given and edits it in place, so hand it a copy.
    commitMergeQueueState(structuredClone({
      queues,
      members: Object.fromEntries(members),
      watchedPrIds,
      unreadableQueueIds,
      updatedAt: Date.now(),
      loadFailed: false,
    }));
    updateAccessWarning(Object.keys(unreadableQueueIds).flatMap((id) => queueRepos.get(id) ?? []));
    return result.hadErrors;
  }

  /** Both kinds of run return true when something failed and the next one should back off. */
  async function fullRefresh(client: GitHubClient, isStale: () => boolean, signal: AbortSignal): Promise<boolean> {
    const login = deps.getLogin();
    const previousMembers = structuredClone(unwrap(mergeQueueState.members));
    const previous = new Map(Object.values(previousMembers).map((member) => [member.prNodeId, member]));
    const nodeIds = new Set(openPullRequests().map((pr) => pr.nodeId));
    const allRepos = deps.getRepos();
    const repoKeys = new Set(allRepos.map((repo) => repo.fullName.toLowerCase()));
    const activeRepoKeys = new Set([...repoKeys, ...openPullRequests().map((pr) => pr.repoFullName.toLowerCase())]);
    discoveryForbidden = new Set([...discoveryForbidden].filter((r) => repoKeys.has(r.toLowerCase())));
    for (const key of membershipForbidden.keys()) {
      if (!activeRepoKeys.has(key)) membershipForbidden.delete(key);
    }
    lastFull = { at: Date.now(), login, nodeIds: new Set(nodeIds), repoKeys };
    fullOwed = false;

    let discoveryFailed = false;
    let discoveryRateLimited = false;
    let read = false;
    const repos = allRepos.filter((repo) => Date.now() - (noQueueSince.get(repo.fullName.toLowerCase()) ?? -Infinity) >= NO_QUEUE_TTL_MS);
    const discover = login !== "" && repos.length > 0;
    if (discover) {
      const found = await fetchQueueDiscovery(client, repos, login, isStale, signal);
      if (isStale()) return false;
      discoveryFailed = found.hadErrors;
      discoveryRateLimited = found.rateLimited;
      read = wasAnswered(found, found.noQueueRepos, found.forbiddenRepos, found.enqueuedByViewer);
      for (const repo of found.noQueueRepos) noQueueSince.set(repo.toLowerCase(), Date.now());
      if (found.hadErrors) {
        const answeredLower = new Set([...found.answeredRepos].map((r) => r.toLowerCase()));
        discoveryForbidden = new Set([
          ...[...discoveryForbidden].filter((r) => !answeredLower.has(r.toLowerCase())),
          ...found.forbiddenRepos,
        ]);
      } else {
        discoveryForbidden = new Set(found.forbiddenRepos);
      }
      for (const nodeId of found.enqueuedByViewer) nodeIds.add(nodeId);
      if (found.hadErrors) {
        // The failed repos may hold pull requests that only discovery can find.
        for (const member of previous.values()) {
          if (member.inQueue && sameLogin(member.enqueuerLogin, login) && repoKeys.has(member.repoFullName.toLowerCase())) {
            nodeIds.add(member.prNodeId);
          }
        }
      }
    }

    const requested = [...nodeIds];
    const membership = isGitHubApiOutage() || discoveryRateLimited
      ? skippedMembership()
      : await fetchQueueMembership(client, requested, isStale, signal);
    if (isStale()) return false;
    if (requested.length > 0 || !discover) {
      read ||= wasAnswered(membership, membership.members, membership.forbiddenPrNodeIds, membership.missingPrNodeIds);
    }
    if (!read) {
      fullOwed = true;
      setMergeQueueLoadFailed();
      return true;
    }
    if (!membership.hadErrors) membershipForbidden.clear();
    const members = new Map<number, MergeQueueMembership>();
    const nextCandidates = new Set<string>();
    const updatedPrIds = applyMembership(requested, membership, previous, members, nextCandidates);
    const skipQueues = discoveryRateLimited || membership.rateLimited;
    const queuesFailed = await fetchQueuesAndCommit(
      client,
      isStale,
      signal,
      deps.isLeader(),
      skipQueues,
      previousMembers,
      members,
      updatedPrIds,
      nextCandidates,
    );
    return discoveryFailed || membership.hadErrors || queuesFailed;
  }

  async function tick(client: GitHubClient, isStale: () => boolean, signal: AbortSignal): Promise<boolean> {
    const previousMembers = structuredClone(unwrap(mergeQueueState.members));
    const previous = new Map(Object.values(previousMembers).map((member) => [member.prNodeId, member]));
    const requested = pickCandidates(previous);
    if (requested.length === 0) return false;
    const membership = await fetchQueueMembership(client, requested, isStale, signal);
    if (isStale()) return false;
    if (!wasAnswered(membership, membership.members, membership.forbiddenPrNodeIds, membership.missingPrNodeIds)) return true;
    const members = new Map(Object.values(previousMembers).map((member) => [member.prId, member]));
    const nextCandidates = new Set(candidates);
    const updatedPrIds = applyMembership(requested, membership, previous, members, nextCandidates);
    const queuesFailed = await fetchQueuesAndCommit(
      client,
      isStale,
      signal,
      false,
      membership.rateLimited,
      previousMembers,
      members,
      updatedPrIds,
      nextCandidates,
    );
    return membership.hadErrors || queuesFailed;
  }

  async function run(full: boolean): Promise<void> {
    if (destroyed || running) return;
    clearTimer();
    let client: GitHubClient | null = null;
    try {
      client = getClient();
    } catch {
      // getClient() can throw while the signed-in user is changing.
    }
    if (!client || isGitHubApiOutage() || isSecondaryRateLimited("graphql")) {
      if (full) {
        fullOwed = true;
        setMergeQueueLoadFailed();
      }
      schedule();
      return;
    }
    running = true;
    lastRunAt = Date.now();
    const abort = new AbortController();
    runAbort = abort;
    const epoch = identityEpoch();
    const isCurrentClient = (): boolean => {
      try {
        return getClient() === client;
      } catch {
        return false;
      }
    };
    const isStale = (): boolean => destroyed || epoch !== identityEpoch() || !isCurrentClient();
    let failed = false;
    try {
      failed = await (full ? fullRefresh(client, isStale, abort.signal) : tick(client, isStale, abort.signal));
    } catch (err) {
      if (!isStale()) {
        // Includes a 401: the main poll decides whether the session has ended.
        console.warn("[merge-queue] Refresh failed:", err);
        failed = true;
        if (full) {
          fullOwed = true;
          setMergeQueueLoadFailed();
        }
      }
    } finally {
      if (runAbort === abort) runAbort = null;
      running = false;
    }
    if (destroyed) return;
    if (epoch !== identityEpoch()) {
      // Signed in as someone else: nothing learned so far applies.
      candidates = new Set();
      noQueueSince.clear();
      discoveryForbidden = new Set();
      membershipForbidden.clear();
      shownWarning = undefined;
      dismissNotificationBySource(ACCESS_NOTIFICATION_SOURCE);
      lastFull = null;
      fullOwed = false;
    } else if (!isCurrentClient()) {
      lastFull = null;
      if (full) fullOwed = true;
    }
    failures = failed ? failures + 1 : 0;
    schedule();
    if (refreshPending) {
      refreshPending = false;
      onFullRefresh();
    }
  }

  function onFullRefresh(): void {
    if (destroyed) return;
    if (document.hidden && !deps.isLeader()) {
      deferredWhileHidden = true;
      return;
    }
    if (running) {
      refreshPending = true;
      return;
    }
    deferredWhileHidden = false;
    const currentNodeIds = new Set(openPullRequests().map((pr) => pr.nodeId));
    const currentRepoKeys = new Set(deps.getRepos().map((repo) => repo.fullName.toLowerCase()));
    // One dashboard refresh reports twice (first the search results, then the details).
    if (
      lastFull &&
      Date.now() - lastFull.at < FULL_REFRESH_DEDUPE_MS &&
      lastFull.login === deps.getLogin() &&
      setsEqual(currentNodeIds, lastFull.nodeIds) &&
      setsEqual(currentRepoKeys, lastFull.repoKeys)
    ) {
      return;
    }
    void run(true);
  }

  function onVisibilityChange(): void {
    if (document.hidden) {
      clearTimer();
      return;
    }
    if (deferredWhileHidden) onFullRefresh();
    if (!running && (fullOwed || candidates.size > 0)) {
      if (Date.now() - lastRunAt > delayMs()) void run(fullOwed);
      else schedule();
    }
  }

  document.addEventListener("visibilitychange", onVisibilityChange);

  return {
    onFullRefresh,
    destroy() {
      destroyed = true;
      runAbort?.abort();
      runAbort = null;
      clearTimer();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    },
  };
}
