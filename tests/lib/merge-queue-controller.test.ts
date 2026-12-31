import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { unwrap } from "solid-js/store";
import { makePullRequest } from "../helpers/factories";
import {
  QUEUE_ID,
  REPO,
  failingAhead,
  healthyQueue,
  prDbId,
  prNodeId,
  rawEntry,
  rawMembership,
  rawQueue,
} from "../fixtures/merge-queue";
import { mapMembership, mapMergeQueue, type MergeQueue, type MergeQueueMembership, type RawMergeQueueMembership } from "../../src/shared/merge-queue";
import type { PullRequest, RepoRef } from "../../src/shared/types";
import type * as MergeQueueService from "../../src/app/services/merge-queue";

const m = vi.hoisted(() => ({
  client: {} as object | null,
  outage: false,
  epoch: 0,
  limited: false,
  discovery: vi.fn(),
  membership: vi.fn(),
  queues: vi.fn(),
  push: vi.fn(),
  dismiss: vi.fn(),
}));

vi.mock("../../src/app/services/github", () => ({ getClient: () => m.client, updateGraphqlRateLimit: vi.fn() }));
vi.mock("../../src/app/services/github-status", () => ({ isGitHubApiOutage: () => m.outage }));
vi.mock("../../src/app/stores/auth", () => ({ identityEpoch: () => m.epoch }));
vi.mock("../../src/app/lib/secondary-rate-limit", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isSecondaryRateLimited: () => m.limited,
}));
vi.mock("../../src/app/lib/errors", () => ({ pushNotification: m.push, dismissNotificationBySource: m.dismiss }));
vi.mock("../../src/app/services/merge-queue", async (importOriginal) => ({
  ...(await importOriginal<typeof MergeQueueService>()),
  fetchQueueDiscovery: m.discovery,
  fetchQueueMembership: m.membership,
  fetchMergeQueues: m.queues,
}));

import { createMergeQueueController } from "../../src/app/lib/merge-queue-controller";
import {
  commitMergeQueueState,
  mergeQueueState,
  resetMergeQueueState,
  setMergeQueueLoadFailed,
} from "../../src/app/stores/merge-queue";

const ok = { hadErrors: false, rateLimited: false };
const discoveryOf = (over: object = {}) => ({
  ...ok,
  noQueueRepos: new Set<string>(),
  forbiddenRepos: new Set<string>(),
  enqueuedByViewer: new Set<string>(),
  answeredRepos: new Set<string>(),
  ...over,
});
const failedMembership = () => ({
  hadErrors: true, rateLimited: false, members: new Map(), forbiddenPrNodeIds: new Set(), missingPrNodeIds: new Set(),
});
const queuesOf = (queues: MergeQueue[], over: object = {}) => ({ ...ok, queues, forbiddenIds: new Set<string>(), ...over });

const queue = (raw: Parameters<typeof mapMergeQueue>[0]) => mapMergeQueue(raw)!;
const pr = (number: number, over: Partial<PullRequest> = {}) =>
  makePullRequest({ id: prDbId(number), nodeId: prNodeId(number), number, repoFullName: REPO, userLogin: "octocat", ...over });
const repo = (fullName: string): RepoRef => {
  const [owner, name] = fullName.split("/");
  return { owner, name, fullName };
};

/** GitHub's side: what the membership request answers for each pull request number. */
let github: Map<number, RawMergeQueueMembership>;
const answerMembership = (ids: readonly string[]) => {
  const members = new Map<number, MergeQueueMembership>();
  const missingPrNodeIds = new Set<string>();
  for (const id of ids) {
    const raw = github.get(Number(id.slice(3)));
    if (raw) members.set(raw.databaseId, mapMembership(raw));
    else missingPrNodeIds.add(id);
  }
  return { ...ok, members, forbiddenPrNodeIds: new Set<string>(), missingPrNodeIds };
};

let prs: PullRequest[];
let login: string;
let repos: RepoRef[];
let pinned: Set<number>;
let intervalSec: number;
let leader: boolean;
let hidden: boolean;
let controller: ReturnType<typeof createMergeQueueController>;
let warn: ReturnType<typeof vi.spyOn>;

const flush = () => vi.advanceTimersByTimeAsync(0);
const advance = (sec: number) => vi.advanceTimersByTimeAsync(sec * 1000);
const requestedIds = (call: number) => m.membership.mock.calls[call][1] as string[];
async function refresh() {
  controller.onFullRefresh();
  await flush();
}
function setHidden(value: boolean) {
  hidden = value;
  document.dispatchEvent(new Event("visibilitychange"));
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-10T08:00:00Z"));
  m.client = {};
  m.outage = false;
  m.limited = false;
  m.epoch = 0;
  github = new Map([[101, rawMembership(101, 1)], [103, rawMembership(103, 3)]]);
  m.discovery.mockReset().mockImplementation(async () => discoveryOf());
  m.membership.mockReset().mockImplementation(async (_client: unknown, ids: string[]) => answerMembership(ids));
  m.queues.mockReset().mockImplementation(async () => queuesOf([queue(healthyQueue)]));
  m.push.mockReset();
  m.dismiss.mockReset();
  prs = [pr(101), pr(103)];
  login = "octocat";
  repos = [repo(REPO)];
  pinned = new Set();
  intervalSec = 30;
  leader = false;
  hidden = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  resetMergeQueueState();
  controller = createMergeQueueController({
    getPullRequests: () => prs,
    getLogin: () => login,
    getRepos: () => repos,
    getPinnedPrIds: () => pinned,
    getIntervalSec: () => intervalSec,
    isLeader: () => leader,
  });
});

afterEach(() => {
  controller.destroy();
  Reflect.deleteProperty(document, "hidden");
  warn.mockRestore();
  vi.useRealTimers();
});

describe("merge queue store", () => {
  const member = (number: number, position: number) => mapMembership(rawMembership(number, position));

  it("deletes keys and entries that are gone from the next state", () => {
    commitMergeQueueState({
      queues: [queue(healthyQueue), { ...queue(healthyQueue), id: "MQ_2" }],
      members: { 1: member(101, 1), 2: member(102, 2) },
      watchedPrIds: { 1: true, 2: true },
      unreadableQueueIds: { MQ_3: true },
      updatedAt: 1,
      loadFailed: true,
    });
    commitMergeQueueState({
      queues: [queue(failingAhead)],
      members: { 2: member(102, 1) },
      watchedPrIds: { 2: true },
      unreadableQueueIds: {},
      updatedAt: 2,
      loadFailed: false,
    });
    expect(unwrap(mergeQueueState)).toEqual({
      queues: [queue(failingAhead)],
      members: { 2: member(102, 1) },
      watchedPrIds: { 2: true },
      unreadableQueueIds: {},
      updatedAt: 2,
      loadFailed: false,
    });
  });

  it("records a failed load only before the first commit, and resets to a fresh state every time", () => {
    setMergeQueueLoadFailed();
    expect(mergeQueueState.loadFailed).toBe(true);
    for (const updatedAt of [1, 2]) {
      commitMergeQueueState({ ...structuredClone(unwrap(mergeQueueState)), members: { 1: member(101, 1) }, updatedAt, loadFailed: false });
      setMergeQueueLoadFailed();
      expect(mergeQueueState.loadFailed).toBe(false);
      resetMergeQueueState();
      expect(unwrap(mergeQueueState)).toEqual({
        queues: [], members: {}, watchedPrIds: {}, unreadableQueueIds: {}, updatedAt: null, loadFailed: false,
      });
    }
  });
});

describe("full refresh", () => {
  it("checks repos and open pull requests, loads watched queues and commits", async () => {
    prs.push(pr(104, { state: "CLOSED" }), pr(105, { nodeId: undefined }));
    m.discovery.mockResolvedValue(discoveryOf({ enqueuedByViewer: new Set([prNodeId(102)]) }));
    github.set(102, rawMembership(102, 2, { author: { login: "hubot" } }));
    await refresh();
    expect(m.discovery).toHaveBeenCalledWith(m.client, repos, "octocat", expect.any(Function), expect.any(AbortSignal));
    expect(requestedIds(0)).toEqual([prNodeId(101), prNodeId(103), prNodeId(102)]);
    expect(m.queues).toHaveBeenCalledWith(m.client, [QUEUE_ID], expect.any(Function), expect.any(AbortSignal));
    expect(mergeQueueState.queues[0].totalCount).toBe(5);
    expect(Object.keys(mergeQueueState.members).map(Number)).toEqual([prDbId(101), prDbId(102), prDbId(103)]);
    expect(Object.keys(mergeQueueState.watchedPrIds)).toHaveLength(3);
    expect(mergeQueueState).toMatchObject({ updatedAt: Date.now(), loadFailed: false });
  });

  it("skips discovery without a login and never watches pull requests with an unknown author", async () => {
    login = "";
    github.set(101, rawMembership(101, 1, { author: null }));
    prs = [pr(101)];
    await refresh();
    expect(m.discovery).not.toHaveBeenCalled();
    expect(m.queues).not.toHaveBeenCalled();
    expect(mergeQueueState.watchedPrIds).toEqual({});
    expect(mergeQueueState.updatedAt).not.toBeNull();
  });

  it("leaves repos without a queue out of discovery for 30 minutes, without backing off", async () => {
    repos = [repo(REPO), repo("acme/no-queue")];
    m.discovery.mockResolvedValue(discoveryOf({ noQueueRepos: new Set(["acme/no-queue"]) }));
    await refresh();
    await advance(30);
    expect(m.membership).toHaveBeenCalledTimes(2);
    await refresh();
    expect(m.discovery.mock.calls[1][1]).toEqual([repo(REPO)]);
    await advance(30 * 60);
    await refresh();
    expect(m.discovery.mock.calls.at(-1)![1]).toHaveLength(2);
  });

  it("commits an empty state when there is nothing to check, and starts no timer", async () => {
    prs = [];
    repos = [];
    await refresh();
    expect(mergeQueueState.updatedAt).not.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops the timer when no pull request has a merge queue", async () => {
    github = new Map([101, 103].map((n) => [n, rawMembership(n, null, { isMergeQueueEnabled: false, mergeQueue: null })]));
    await refresh();
    expect(mergeQueueState.members).toEqual({});
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports a failed load when nothing could be read, then retries in full with backoff", async () => {
    m.discovery.mockResolvedValue(discoveryOf({ hadErrors: true }));
    m.membership.mockResolvedValue(failedMembership());
    await refresh();
    expect(mergeQueueState).toMatchObject({ updatedAt: null, loadFailed: true });
    await advance(59);
    expect(m.discovery).toHaveBeenCalledTimes(1);
    m.membership.mockImplementation(async (_c: unknown, ids: string[]) => answerMembership(ids));
    m.discovery.mockResolvedValue(discoveryOf());
    await advance(1);
    expect(m.discovery).toHaveBeenCalledTimes(2);
    expect(mergeQueueState.loadFailed).toBe(false);
    expect(mergeQueueState.updatedAt).not.toBeNull();
  });

  it("commits the membership when the queue request gets a 401, then backs off", async () => {
    m.queues.mockRejectedValueOnce(Object.assign(new Error("Bad credentials"), { status: 401 }));
    await refresh();
    expect(mergeQueueState).toMatchObject({ updatedAt: Date.now(), loadFailed: false, queues: [] });
    expect(mergeQueueState.members[prDbId(101)].position).toBe(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("[merge-queue]"), expect.objectContaining({ status: 401 }));
    await advance(59);
    expect(m.membership).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(m.membership).toHaveBeenCalledTimes(2);
    expect(mergeQueueState.queues).toHaveLength(1);
  });

  it("keeps the pull requests the viewer queued when discovery fails", async () => {
    m.discovery.mockResolvedValueOnce(discoveryOf({ enqueuedByViewer: new Set([prNodeId(102)]) }));
    github.set(102, rawMembership(102, 2, { author: { login: "hubot" } }));
    await refresh();
    await advance(11);
    m.discovery.mockResolvedValueOnce(discoveryOf({ hadErrors: true }));
    await refresh();
    expect(requestedIds(1)).toContain(prNodeId(102));
    expect(mergeQueueState.members[prDbId(102)]).toBeDefined();
  });
});

describe("ticks", () => {
  it("re-checks at most 100 candidates: queued, pinned, mine, then the rest", async () => {
    const numbers = Array.from({ length: 120 }, (_, i) => 201 + i);
    prs = numbers.map((n) => pr(n, { userLogin: "hubot" }));
    const other = { author: { login: "hubot" } };
    github = new Map(numbers.map((n) => [n, rawMembership(n, null, other)]));
    m.queues.mockResolvedValue(queuesOf([queue(rawQueue([rawEntry(320, 1)]))]));
    github.set(320, rawMembership(320, 1, other));
    pinned = new Set([prDbId(319)]);
    github.set(318, rawMembership(318, null));
    await refresh();
    await advance(30);
    const ids = requestedIds(1);
    expect(ids).toHaveLength(100);
    expect(ids.slice(0, 4)).toEqual([320, 319, 318, 201].map(prNodeId));
    expect(m.discovery).toHaveBeenCalledTimes(1);
    expect(Object.keys(mergeQueueState.members)).toHaveLength(120);
  });

  it("asks for queues holding the viewer's own pull requests first, at most 20", async () => {
    const numbers = Array.from({ length: 25 }, (_, i) => 201 + i);
    prs = numbers.map((n) => pr(n));
    pinned = new Set(numbers.map(prDbId));
    github = new Map(numbers.map((n) => [
      n,
      rawMembership(n, 1, { mergeQueue: { id: `MQ_${n}` }, author: { login: n === 225 ? "OctoCat" : "hubot" }, mergeQueueEntry: { position: 1, state: "QUEUED", enqueuedAt: "", enqueuer: null } }),
    ]));
    await refresh();
    const ids = m.queues.mock.calls[0][1] as string[];
    expect(ids).toHaveLength(20);
    expect(ids[0]).toBe("MQ_225");
  });

  it("ignores queues that hold no watched pull request until one is pinned", async () => {
    const other = rawMembership(101, 1, { author: { login: "hubot" }, mergeQueueEntry: { position: 1, state: "QUEUED", enqueuedAt: "", enqueuer: { login: "hubot" } } });
    github = new Map([[101, other]]);
    prs = [pr(101, { userLogin: "hubot" })];
    await refresh();
    expect(m.queues).not.toHaveBeenCalled();
    expect(mergeQueueState.members[prDbId(101)]).toBeDefined();
    pinned = new Set([prDbId(101)]);
    await advance(30);
    expect(m.queues).toHaveBeenCalledTimes(1);
    expect(mergeQueueState.watchedPrIds).toEqual({ [prDbId(101)]: true });
  });

  it("removes merged pull requests and stops once none are left", async () => {
    await refresh();
    github.set(101, rawMembership(101, null, { state: "MERGED" }));
    github.delete(103);
    await advance(30);
    expect(mergeQueueState.members).toEqual({});
    expect(mergeQueueState.queues).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([[10, 30], [45, 45]])("with a %i s setting polls every %i s", async (setting, expected) => {
    intervalSec = setting;
    await refresh();
    await advance(expected - 1);
    expect(m.membership).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(m.membership).toHaveBeenCalledTimes(2);
  });

  it("backs off 2x, 4x and 8x on failures, keeps the data, and recovers", async () => {
    await refresh();
    const before = structuredClone(unwrap(mergeQueueState));
    m.membership.mockResolvedValue(failedMembership());
    await advance(30);
    let calls = 2;
    for (const wait of [60, 120, 240, 240]) {
      await advance(wait - 1);
      expect(m.membership).toHaveBeenCalledTimes(calls);
      await advance(1);
      expect(m.membership).toHaveBeenCalledTimes(++calls);
    }
    expect(unwrap(mergeQueueState)).toEqual(before);
    m.membership.mockImplementation(async (_c: unknown, ids: string[]) => answerMembership(ids));
    await advance(240);
    await advance(30);
    expect(m.membership).toHaveBeenCalledTimes(calls + 2);
  });

  it("treats a 401 like any other failure and only warns", async () => {
    await refresh();
    m.membership.mockRejectedValue(Object.assign(new Error("Bad credentials"), { status: 401 }));
    await advance(30);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("[merge-queue]"), expect.objectContaining({ status: 401 }));
    expect(m.push).not.toHaveBeenCalled();
    expect(mergeQueueState.queues).toHaveLength(1);
    await advance(59);
    expect(m.membership).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(m.membership).toHaveBeenCalledTimes(3);
  });

  it("commits a partial answer, keeps earlier values for the rest and backs off", async () => {
    await refresh();
    github.set(101, rawMembership(101, 2));
    m.membership.mockImplementationOnce(async () => ({ ...answerMembership([prNodeId(101)]), hadErrors: true }));
    m.queues.mockResolvedValueOnce(queuesOf([], { hadErrors: true }));
    await advance(30);
    expect(mergeQueueState.members[prDbId(101)].position).toBe(2);
    expect(mergeQueueState.members[prDbId(103)].position).toBe(3);
    expect(mergeQueueState.queues[0].totalCount).toBe(5);
    expect(mergeQueueState.updatedAt).toBe(Date.now());
    await advance(59);
    expect(m.membership).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(requestedIds(2)).toHaveLength(2);
  });

  it("drops stale cached queue entries when membership advances to UNMERGEABLE and queue details fail", async () => {
    await refresh();
    expect(mergeQueueState.queues[0].entries.find((e) => e.prId === prDbId(103))?.position).toBe(3);
    github.set(103, rawMembership(103, 1, {
      mergeQueueEntry: { position: 1, state: "UNMERGEABLE", enqueuedAt: "2026-01-10T08:00:00Z", enqueuer: { login: "octocat" } },
    }));
    m.queues.mockResolvedValueOnce(queuesOf([], { hadErrors: true }));
    await advance(30);
    expect(mergeQueueState.members[prDbId(103)].position).toBe(1);
    expect(mergeQueueState.members[prDbId(103)].entryState).toBe("UNMERGEABLE");
    expect(mergeQueueState.queues[0].entries.find((e) => e.prId === prDbId(103))).toBeUndefined();
  });

  it("keeps a newer UNMERGEABLE queue entry when membership was carried over and queue details fail", async () => {
    // Tick 1: membership reports AWAITING_CHECKS, then queue details report newer UNMERGEABLE.
    github.set(101, rawMembership(101, 1, {
      mergeQueueEntry: { position: 1, state: "AWAITING_CHECKS", enqueuedAt: "2026-01-10T08:00:00Z", enqueuer: { login: "octocat" } },
    }));
    m.queues.mockResolvedValueOnce(queuesOf([queue(rawQueue([rawEntry(101, 1, { state: "UNMERGEABLE" }), rawEntry(103, 3)]))]));
    await refresh();
    expect(mergeQueueState.queues[0].entries.find((e) => e.prId === prDbId(101))?.state).toBe("UNMERGEABLE");

    // Tick 2: PR 101 is not answered by membership (e.g. nested NOT_FOUND) so AWAITING_CHECKS is carried over,
    // while PR 103 is answered and queue details fail.
    m.membership.mockResolvedValueOnce({ ...answerMembership([prNodeId(103)]), hadErrors: true });
    m.queues.mockResolvedValueOnce(queuesOf([], { hadErrors: true }));
    await advance(30);
    expect(mergeQueueState.queues[0].entries.find((e) => e.prId === prDbId(101))?.state).toBe("UNMERGEABLE");
  });

  it("invalidates a cached queue totalCount when fresh membership shows a higher position", async () => {
    prs = [pr(101), pr(103)];
    github.set(101, rawMembership(101, 1));
    github.set(103, rawMembership(103, 2));
    m.queues.mockResolvedValueOnce(queuesOf([queue(rawQueue([rawEntry(101, 1), rawEntry(103, 2)]))]));
    await refresh();
    expect(mergeQueueState.queues[0].totalCount).toBe(2);

    // Next tick: PR 103 moved to position 3 while queue details fail.
    // Cached totalCount (2) is contradicted by position 3, so it must be invalidated (0).
    github.set(103, rawMembership(103, 3));
    m.queues.mockResolvedValueOnce(queuesOf([], { hadErrors: true }));
    await advance(30);
    expect(mergeQueueState.members[prDbId(103)].position).toBe(3);
    expect(mergeQueueState.queues[0].totalCount).toBe(0);
  });
});

describe("a pull request that leaves between the two requests", () => {
  it("keeps its earlier state when the queue no longer lists it without duplicating positions or hiding fresh updates", async () => {
    await refresh();
    github.set(101, rawMembership(101, 2));
    m.queues.mockResolvedValue(queuesOf([queue(rawQueue([rawEntry(103, 1, { state: "UNMERGEABLE" })]))]));
    await advance(30);
    expect(mergeQueueState.members[prDbId(101)].position).toBe(1);
    expect(mergeQueueState.queues[0].entries.find((e) => e.prId === prDbId(103))?.state).toBe("UNMERGEABLE");
    const positions = mergeQueueState.queues[0].entries.map((e) => e.position);
    expect(new Set(positions).size).toBe(positions.length);
    github.set(101, rawMembership(101, null));
    await advance(30);
    expect(mergeQueueState.members[prDbId(101)].inQueue).toBe(false);
    expect(mergeQueueState.queues[0].entries.map((entry) => entry.prId)).toEqual([prDbId(103)]);
  });

  it("keeps earlier membership without duplicating positions when two pull requests left the queue", async () => {
    await refresh();
    m.queues.mockResolvedValue(queuesOf([queue(rawQueue([rawEntry(102, 1)]))]));
    await advance(30);
    expect(Object.keys(unwrap(mergeQueueState.queues))).toEqual(["0"]);
    expect(mergeQueueState.members[prDbId(101)].position).toBe(1);
    expect(mergeQueueState.members[prDbId(103)].position).toBe(3);
    const positions = mergeQueueState.queues[0].entries.map((e) => e.position);
    expect(new Set(positions).size).toBe(positions.length);
  });

  it("keeps its earlier state when the queue came back empty", async () => {
    await refresh();
    const before = structuredClone(unwrap(mergeQueueState));
    github.set(101, rawMembership(101, 2));
    m.queues.mockResolvedValue(queuesOf([]));
    await advance(30);
    expect(unwrap(mergeQueueState)).toEqual({ ...before, updatedAt: Date.now() });
  });

  it("shows nothing for one that has no earlier state, and checks it again", async () => {
    prs = [pr(101)];
    m.queues.mockResolvedValueOnce(queuesOf([]));
    await refresh();
    expect(mergeQueueState.members).toEqual({});
    await advance(30);
    expect(mergeQueueState.members[prDbId(101)].position).toBe(1);
  });

  it("does not assume it left when the queue has more entries than were returned", async () => {
    await refresh();
    github.set(101, rawMembership(101, 120));
    m.queues.mockResolvedValue(queuesOf([{ ...queue(rawQueue([rawEntry(103, 1)])), totalCount: 130 }]));
    await advance(30);
    expect(mergeQueueState.members[prDbId(101)].position).toBe(120);
  });
});

describe("access warning", () => {
  const warning = (text: string) =>
    ["merge-queue-access", `Your token can't read merge queues in ${text}, so they aren't shown.`, "warning", false, undefined, { silentToast: true }];

  it("warns once about an unreadable queue and clears the warning when it can be read", async () => {
    m.queues.mockResolvedValue(queuesOf([], { forbiddenIds: new Set([QUEUE_ID]) }));
    await refresh();
    await advance(30);
    expect(m.push.mock.calls).toEqual([warning(REPO)]);
    expect(mergeQueueState.unreadableQueueIds).toEqual({ [QUEUE_ID]: true });
    expect(mergeQueueState.members[prDbId(101)].position).toBe(1);
    m.queues.mockResolvedValue(queuesOf([queue(healthyQueue)]));
    m.dismiss.mockClear();
    await advance(30);
    expect(m.dismiss).toHaveBeenCalledWith("merge-queue-access");
    expect(mergeQueueState.unreadableQueueIds).toEqual({});
  });

  it("covers repos from discovery and membership, naming at most three", async () => {
    m.discovery.mockResolvedValueOnce(discoveryOf({ forbiddenRepos: new Set(["acme/a", "acme/b", "acme/c", "acme/d"]) }));
    m.membership.mockImplementationOnce(async () => ({
      ...answerMembership([prNodeId(101)]), forbiddenPrNodeIds: new Set([prNodeId(103)]),
    }));
    prs = [pr(101), pr(103, { repoFullName: "acme/e" })];
    await refresh();
    expect(m.push.mock.calls).toEqual([warning("acme/a, acme/b, acme/c and 2 more")]);
    expect(mergeQueueState.members[prDbId(103)]).toBeUndefined();
    await advance(31);
    await refresh();
    expect(m.dismiss).toHaveBeenLastCalledWith("merge-queue-access");
  });
});

describe("visibility", () => {
  it("makes no request from a timer while hidden, then runs one tick when visible again", async () => {
    await refresh();
    setHidden(true);
    await advance(95);
    expect(m.membership).toHaveBeenCalledTimes(1);
    setHidden(false);
    await flush();
    expect(m.membership).toHaveBeenCalledTimes(2);
    setHidden(true);
    setHidden(false);
    await flush();
    expect(m.membership).toHaveBeenCalledTimes(2);
    await advance(30);
    expect(m.membership).toHaveBeenCalledTimes(3);
  });

  it("drops stale cached entries when the tab hides mid-tick while membership advances to UNMERGEABLE", async () => {
    await refresh();
    github.set(103, rawMembership(103, 1, {
      mergeQueueEntry: { position: 1, state: "UNMERGEABLE", enqueuedAt: "2026-01-10T08:00:00Z", enqueuer: { login: "octocat" } },
    }));
    m.membership.mockImplementationOnce(async (_c: unknown, ids: string[]) => {
      setHidden(true);
      return answerMembership(ids);
    });
    await advance(30);
    expect(m.queues).toHaveBeenCalledTimes(1);
    expect(mergeQueueState.members[prDbId(103)].entryState).toBe("UNMERGEABLE");
    expect(mergeQueueState.queues[0].entries.find((e) => e.prId === prDbId(103))).toBeUndefined();
  });

  it("runs full refreshes while hidden only in the leading tab", async () => {
    setHidden(true);
    await refresh();
    expect(m.membership).not.toHaveBeenCalled();
    leader = true;
    await refresh();
    expect(m.membership).toHaveBeenCalledTimes(1);
  });

  it("remembers a skipped full refresh and runs it when visible again", async () => {
    setHidden(true);
    await refresh();
    setHidden(false);
    await flush();
    expect(m.discovery).toHaveBeenCalledTimes(1);
    expect(mergeQueueState.updatedAt).not.toBeNull();
  });
});

describe("repeated full refreshes", () => {
  it("runs once for the same pull requests within 10 s, again for a new one", async () => {
    await refresh();
    await refresh();
    expect(m.membership).toHaveBeenCalledTimes(1);
    prs = [...prs, pr(102)];
    await refresh();
    expect(m.membership).toHaveBeenCalledTimes(2);
    await advance(10);
    await refresh();
    expect(m.membership).toHaveBeenCalledTimes(3);
  });

  it("runs once after an active tick instead of at the same time", async () => {
    await refresh();
    const pending = deferred<ReturnType<typeof answerMembership>>();
    m.membership.mockReturnValueOnce(pending.promise);
    await advance(30);
    controller.onFullRefresh();
    controller.onFullRefresh();
    await flush();
    expect(m.membership).toHaveBeenCalledTimes(2);
    expect(m.discovery).toHaveBeenCalledTimes(1);
    pending.resolve(answerMembership([prNodeId(101), prNodeId(103)]));
    await flush();
    expect(m.discovery).toHaveBeenCalledTimes(2);
    expect(m.membership).toHaveBeenCalledTimes(3);
  });

  it("runs the pending follow-up refresh when a repo and its PRs are removed during discovery", async () => {
    prs = [pr(101), pr(102, { repoFullName: "acme/other" })];
    repos = [repo(REPO), repo("acme/other")];
    github.set(102, rawMembership(102, 1, { repository: { nameWithOwner: "acme/other" } }));
    const pending = deferred<ReturnType<typeof discoveryOf>>();
    m.discovery.mockReturnValueOnce(pending.promise);
    await refresh();
    // User removes acme/other while discovery is still in flight.
    prs = [pr(101)];
    repos = [repo(REPO)];
    controller.onFullRefresh();
    pending.resolve(discoveryOf());
    await flush();
    expect(m.discovery).toHaveBeenCalledTimes(2);
    expect(requestedIds(1)).toEqual([prNodeId(101)]);
    expect(mergeQueueState.members[prDbId(102)]).toBeUndefined();
  });
});

describe("outages, cooldowns and sign-out", () => {
  it.each(["outage", "limited"] as const)("makes no request during %s but keeps the timer", async (flag) => {
    await refresh();
    m[flag] = true;
    await advance(65);
    expect(m.membership).toHaveBeenCalledTimes(1);
    m[flag] = false;
    await advance(30);
    expect(m.membership).toHaveBeenCalledTimes(2);
  });

  it("runs a full refresh that an outage prevented once it ends", async () => {
    m.outage = true;
    await refresh();
    expect(mergeQueueState.loadFailed).toBe(true);
    m.outage = false;
    await advance(30);
    expect(m.discovery).toHaveBeenCalledTimes(1);
    expect(mergeQueueState.loadFailed).toBe(false);
  });

  it("starts no membership request when an outage begins during discovery", async () => {
    m.discovery.mockImplementationOnce(async () => {
      m.outage = true;
      return discoveryOf();
    });
    await refresh();
    expect(m.membership).not.toHaveBeenCalled();
    expect(m.queues).not.toHaveBeenCalled();
    m.outage = false;
    await advance(60);
    expect(mergeQueueState.members[prDbId(101)].position).toBe(1);
  });

  it("starts no queue request when an outage begins during membership, and keeps the loaded queue", async () => {
    await refresh();
    m.membership.mockImplementationOnce(async (_c: unknown, ids: string[]) => {
      m.outage = true;
      return answerMembership(ids);
    });
    await advance(30);
    expect(m.queues).toHaveBeenCalledTimes(1);
    expect(mergeQueueState.queues).toHaveLength(1);
    expect(mergeQueueState.updatedAt).toBe(Date.now());
  });

  const stages = ["discovery", "membership", "queues"] as const;
  const results = {
    discovery: () => discoveryOf(),
    membership: () => answerMembership([prNodeId(101)]),
    queues: () => queuesOf([queue(healthyQueue)]),
  };

  it.each(stages)("drops the results when the user changes during %s", async (stage) => {
    const pending = deferred<object>();
    m[stage].mockReturnValueOnce(pending.promise);
    await refresh();
    m.epoch++;
    pending.resolve(results[stage]());
    await flush();
    expect(mergeQueueState.updatedAt).toBeNull();
    for (const later of stages.slice(stages.indexOf(stage) + 1)) expect(m[later]).not.toHaveBeenCalled();
  });

  it.each(stages)("drops the results when destroyed during %s", async (stage) => {
    const pending = deferred<object>();
    m[stage].mockReturnValueOnce(pending.promise);
    await refresh();
    controller.destroy();
    pending.resolve(results[stage]());
    await flush();
    expect(mergeQueueState.updatedAt).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does nothing after destroy()", async () => {
    await refresh();
    controller.destroy();
    await refresh();
    setHidden(true);
    setHidden(false);
    await advance(300);
    expect(m.membership).toHaveBeenCalledTimes(1);
  });

  it("aborts in-flight requests on destroy()", async () => {
    let seenSignal: AbortSignal | undefined;
    const pending = deferred<ReturnType<typeof discoveryOf>>();
    m.discovery.mockImplementationOnce((_c: unknown, _r: unknown, _l: unknown, _s: unknown, signal?: AbortSignal) => {
      seenSignal = signal;
      return pending.promise;
    });
    await refresh();
    expect(seenSignal?.aborted).toBe(false);
    controller.destroy();
    expect(seenSignal?.aborted).toBe(true);
    pending.resolve(discoveryOf());
    await flush();
  });

  it("clears membershipForbidden case-insensitively during partial errors", async () => {
    prs = [pr(101, { repoFullName: "Acme/Widgets" }), pr(103)];
    m.membership.mockResolvedValueOnce({ ...answerMembership([]), forbiddenPrNodeIds: new Set([prNodeId(101)]) });
    await refresh();
    expect(m.push).toHaveBeenCalledTimes(1);
    m.dismiss.mockClear();
    // Next tick answers 101 with lowercase repo name while 103 has an error (so membership.hadErrors is true).
    m.membership.mockResolvedValueOnce({ ...answerMembership([prNodeId(101)]), hadErrors: true });
    await advance(30);
    expect(m.dismiss).toHaveBeenCalledWith("merge-queue-access");
  });

  it("clears forbidden repo warnings when identity epoch changes mid-request", async () => {
    m.discovery.mockResolvedValueOnce(discoveryOf({ forbiddenRepos: new Set(["acme/private-a"]) }));
    await refresh();
    expect(m.push).toHaveBeenCalledTimes(1);
    const pending = deferred<ReturnType<typeof discoveryOf>>();
    m.discovery.mockReturnValueOnce(pending.promise);
    await advance(11);
    controller.onFullRefresh();
    await flush();
    m.epoch++;
    pending.resolve(discoveryOf());
    await flush();
    // Subsequent refresh for the new identity has no forbidden repos and must not keep private-a.
    expect(m.dismiss).toHaveBeenCalledWith("merge-queue-access");
    m.push.mockClear();
    m.discovery.mockResolvedValueOnce(discoveryOf({ hadErrors: true }));
    await refresh();
    expect(m.push).not.toHaveBeenCalled();
  });

  it("skips membership and queue fetches when discovery hits a primary rate limit", async () => {
    m.discovery.mockResolvedValueOnce(discoveryOf({ hadErrors: true, rateLimited: true }));
    await refresh();
    expect(m.membership).not.toHaveBeenCalled();
    expect(m.queues).not.toHaveBeenCalled();
    expect(mergeQueueState.loadFailed).toBe(true);
  });

  it("treats the in-flight run as stale when the client changes for the same user (token rotation)", async () => {
    let stopCheck: (() => boolean) | undefined;
    const pending = deferred<ReturnType<typeof discoveryOf>>();
    m.discovery.mockImplementationOnce((_c: unknown, _r: unknown, _l: unknown, shouldStop?: () => boolean) => {
      stopCheck = shouldStop;
      return pending.promise;
    });
    await refresh();
    expect(stopCheck?.()).toBe(false);
    // Same user rotates token in another tab: identityEpoch stays the same, but getClient() returns a new client.
    m.client = {};
    expect(stopCheck?.()).toBe(true);
    pending.resolve(discoveryOf());
    await flush();
    expect(m.membership).not.toHaveBeenCalled();
    expect(mergeQueueState.updatedAt).toBeNull();
    // An immediate refresh with the new client is not swallowed by lastFull dedupe.
    await refresh();
    expect(m.discovery).toHaveBeenCalledTimes(2);
    expect(m.membership).toHaveBeenCalledTimes(1);
    expect(mergeQueueState.updatedAt).not.toBeNull();
  });

  it("does not re-poll viewer-enqueued PRs from a removed repo after a discovery error", async () => {
    repos = [repo(REPO), repo("acme/removed")];
    m.discovery.mockResolvedValueOnce(discoveryOf({ enqueuedByViewer: new Set([prNodeId(102)]) }));
    github.set(102, rawMembership(102, 2, {
      author: { login: "hubot" },
      repository: { nameWithOwner: "acme/removed" },
    }));
    await refresh();
    expect(mergeQueueState.members[prDbId(102)]).toBeDefined();

    // User removes acme/removed, then discovery errors on the remaining repo.
    repos = [repo(REPO)];
    await advance(11);
    m.discovery.mockResolvedValueOnce(discoveryOf({ hadErrors: true }));
    await refresh();
    expect(requestedIds(1)).not.toContain(prNodeId(102));
  });

  it("clears the access warning when the only forbidden repo is removed and no repos remain eligible", async () => {
    repos = [repo("acme/forbidden")];
    prs = [];
    m.discovery.mockResolvedValueOnce(discoveryOf({ forbiddenRepos: new Set(["acme/forbidden"]) }));
    await refresh();
    expect(m.push).toHaveBeenCalledTimes(1);
    m.dismiss.mockClear();

    // User removes acme/forbidden so no repos remain eligible for discovery.
    repos = [];
    await refresh();
    expect(m.dismiss).toHaveBeenCalledWith("merge-queue-access");
  });
});
