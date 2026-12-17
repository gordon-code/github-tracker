import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, createSignal } from "solid-js";
import { makePullRequest, makeWorkflowRun, makeSecondaryRateLimitError, waitUntilRateLimited } from "../helpers/index";
import { recordSecondaryRateLimit, resetSecondaryRateLimit, isSecondaryRateLimited } from "../../src/app/lib/secondary-rate-limit";

// ── Mocks ─────────────────────────────────────────────────────────────────────

const mockLocationReplace = vi.fn();
// createHotPollCoordinator hard-redirects to /login on 401, mirroring the
// full-poll and cross-tab-sync auth paths. Stub window.location so we can
// assert on the redirect without actually navigating.
Object.defineProperty(window, "location", {
  configurable: true,
  writable: true,
  value: { replace: mockLocationReplace, href: "" },
});

// Mock github module so getClient returns our fake octokit
const mockGetClient = vi.fn();
const defaultCachedRequestImpl = async (
  octokit: { request: (route: string, params?: Record<string, unknown>) => Promise<{ data: unknown }> },
  _key: string,
  route: string,
  params?: Record<string, unknown>,
  options?: { project?: (data: never) => unknown },
) => {
  const response = await octokit.request(route, params);
  const data = options?.project ? options.project(response.data as never) : response.data;
  return { data, fromCache: false };
};
const mockCachedRequest = vi.fn(defaultCachedRequestImpl);
vi.mock("../../src/app/services/github", () => ({
  getClient: () => mockGetClient(),
  cachedRequest: (...args: Parameters<typeof defaultCachedRequestImpl>) => mockCachedRequest(...args),
  updateGraphqlRateLimit: vi.fn(),
  updateRateLimitFromHeaders: vi.fn(),
  onApiRequest: vi.fn(),
}));

const mockDeleteCacheEntry = vi.fn().mockResolvedValue(undefined);
vi.mock("../../src/app/stores/cache", () => ({
  deleteCacheEntry: (...args: unknown[]) => mockDeleteCacheEntry(...args),
}));

// Mock errors/notifications so poll.ts module doesn't crash
vi.mock("../../src/app/lib/errors", () => ({
  pushError: vi.fn(),
  clearErrors: vi.fn(),
  getErrors: vi.fn(() => []),
  getNotifications: vi.fn(() => []),
  dismissNotificationBySource: vi.fn(),
  startCycleTracking: vi.fn(),
  endCycleTracking: vi.fn(() => new Set<string>()),
  pushNotification: vi.fn(),
  clearNotifications: vi.fn(),
  resetNotificationState: vi.fn(),
  addMutedSource: vi.fn(),
  removeMutedSource: vi.fn(),
  isMuted: vi.fn(() => false),
  clearMutedSources: vi.fn(),
  onNotificationDismissed: vi.fn(() => vi.fn()),
}));

vi.mock("../../src/app/lib/notifications", () => ({
  detectNewItems: vi.fn(() => []),
  dispatchNotifications: vi.fn(),
  _resetNotificationState: vi.fn(),
}));

vi.mock("../../src/app/lib/sentry-facade", () => ({
  captureException: vi.fn(),
  reportBoundaryError: vi.fn(),
  installEarlyErrorCapture: vi.fn(),
  startSentryLoad: vi.fn(),
}));

vi.mock("../../src/app/stores/config", () => ({
  config: {
    selectedRepos: [],
    maxWorkflowsPerRepo: 5,
    maxRunsPerWorkflow: 3,
    hotPollInterval: 30,
  },
}));

const mockIdentityEpoch = vi.fn(() => 0);
vi.mock("../../src/app/stores/auth", () => ({
  user: vi.fn(() => null),
  onAuthCleared: vi.fn(),
  expireToken: vi.fn(),
  identityEpoch: () => mockIdentityEpoch(),
}));

const mockIsGitHubApiOutage = vi.fn().mockReturnValue(false);
vi.mock("../../src/app/services/github-status", () => ({
  fetchGitHubStatus: vi.fn().mockResolvedValue(undefined),
  isGitHubApiOutage: () => mockIsGitHubApiOutage(),
  getGitHubStatus: vi.fn().mockReturnValue(null),
}));

// Import AFTER mocks are set up
import {
  resetPollState,
  rebuildHotSets,
  seedHotSetsFromTargeted,
  clearHotSets,
  fetchHotData,
  createHotPollCoordinator,
  getHotPollGeneration,
  HOT_PR_PENDING_GRACE_MS,
  type DashboardData,
} from "../../src/app/services/poll";

import {
  fetchHotPRStatus,
  fetchWorkflowRunById,
  projectSingleRun,
  isUnauthorizedError,
} from "../../src/app/services/api";

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeOctokit(
  requestImpl?: (...args: unknown[]) => unknown,
  graphqlImpl?: (...args: unknown[]) => unknown,
) {
  return {
    request: vi.fn(requestImpl ?? (() => Promise.resolve({ data: {}, headers: {} }))),
    graphql: vi.fn(graphqlImpl ?? (() => Promise.resolve({ nodes: [], rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" } }))),
    hook: { before: vi.fn() },
  };
}

const emptyData: DashboardData = {
  issues: [],
  pullRequests: [],
  workflowRuns: [],
  errors: [],
};

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("isUnauthorizedError", () => {
  it("returns true for a top-level status 401", () => {
    expect(isUnauthorizedError({ status: 401 })).toBe(true);
  });

  it("returns true for a nested response.status 401", () => {
    expect(isUnauthorizedError({ response: { status: 401 } })).toBe(true);
  });

  it("returns false for other status codes", () => {
    expect(isUnauthorizedError({ status: 500 })).toBe(false);
    expect(isUnauthorizedError({ response: { status: 403 } })).toBe(false);
  });

  it("returns false for non-object and null values", () => {
    expect(isUnauthorizedError(null)).toBe(false);
    expect(isUnauthorizedError(undefined)).toBe(false);
    expect(isUnauthorizedError("Bad credentials")).toBe(false);
    expect(isUnauthorizedError(new Error("network failure"))).toBe(false);
  });
});

describe("fetchHotPRStatus", () => {
  it("returns empty map for empty nodeIds", async () => {
    const octokit = makeOctokit();
    const { results, hadErrors } = await fetchHotPRStatus(octokit as never, []);
    expect(results.size).toBe(0);
    expect(hadErrors).toBe(false);
    expect(octokit.graphql).not.toHaveBeenCalled();
  });

  it("maps databaseId to HotPRStatusUpdate correctly", async () => {
    const octokit = makeOctokit(undefined, () => Promise.resolve({
      nodes: [{
        databaseId: 42,
        state: "OPEN",
        mergeStateStatus: "CLEAN",
        reviewDecision: "APPROVED",
        statusCheckRollup: { state: "SUCCESS" },
      }],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));

    const { results } = await fetchHotPRStatus(octokit as never, ["PR_node1"]);
    expect(results.size).toBe(1);
    const update = results.get(42)!;
    expect(update.state).toBe("OPEN");
    expect(update.checkStatus).toBe("success");
    expect(update.mergeStateStatus).toBe("CLEAN");
    expect(update.reviewDecision).toBe("APPROVED");
  });

  it("applies mergeStateStatus overrides: DIRTY -> conflict", async () => {
    const octokit = makeOctokit(undefined, () => Promise.resolve({
      nodes: [{
        databaseId: 43,
        state: "OPEN",
        mergeStateStatus: "DIRTY",
        reviewDecision: null,
        statusCheckRollup: { state: "SUCCESS" },
      }],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));

    const { results } = await fetchHotPRStatus(octokit as never, ["PR_node2"]);
    expect(results.get(43)!.checkStatus).toBe("conflict");
  });

  it("applies mergeStateStatus overrides: UNSTABLE overrides SUCCESS rollup to failure", async () => {
    const octokit = makeOctokit(undefined, () => Promise.resolve({
      nodes: [{
        databaseId: 44,
        state: "OPEN",
        mergeStateStatus: "UNSTABLE",
        reviewDecision: null,
        statusCheckRollup: { state: "SUCCESS" },
      }],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));

    const { results } = await fetchHotPRStatus(octokit as never, ["PR_node3"]);
    expect(results.get(44)!.checkStatus).toBe("failure");
  });

  it("preserves pending when mergeStateStatus is UNSTABLE but rollup is PENDING", async () => {
    const octokit = makeOctokit(undefined, () => Promise.resolve({
      nodes: [{
        databaseId: 45,
        state: "OPEN",
        mergeStateStatus: "UNSTABLE",
        reviewDecision: null,
        statusCheckRollup: { state: "PENDING" },
      }],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));

    const { results } = await fetchHotPRStatus(octokit as never, ["PR_node4"]);
    expect(results.get(45)!.checkStatus).toBe("pending");
  });

  it("classifies non-terminal statusCheckRollup into running, waiting, and pending and preserves all three when mergeStateStatus is UNSTABLE", async () => {
    const octokit = makeOctokit(undefined, () => Promise.resolve({
      nodes: [
        {
          databaseId: 451,
          state: "OPEN",
          mergeStateStatus: "CLEAN",
          reviewDecision: null,
          statusCheckRollup: {
            state: "PENDING",
            contexts: { checkRunCountsByState: [{ state: "IN_PROGRESS", count: 1 }] },
          },
        },
        {
          databaseId: 452,
          state: "OPEN",
          mergeStateStatus: "CLEAN",
          reviewDecision: null,
          statusCheckRollup: {
            state: "PENDING",
            contexts: { checkRunCountsByState: [{ state: "WAITING", count: 1 }] },
          },
        },
        {
          databaseId: 453,
          state: "OPEN",
          mergeStateStatus: "CLEAN",
          reviewDecision: null,
          statusCheckRollup: {
            state: "PENDING",
            contexts: { checkRunCountsByState: [{ state: "QUEUED", count: 1 }] },
          },
        },
        {
          databaseId: 454,
          state: "OPEN",
          mergeStateStatus: "UNSTABLE",
          reviewDecision: null,
          statusCheckRollup: {
            state: "PENDING",
            contexts: { checkRunCountsByState: [{ state: "IN_PROGRESS", count: 1 }] },
          },
        },
        {
          databaseId: 455,
          state: "OPEN",
          mergeStateStatus: "UNSTABLE",
          reviewDecision: null,
          statusCheckRollup: {
            state: "PENDING",
            contexts: { checkRunCountsByState: [{ state: "WAITING", count: 1 }] },
          },
        },
        {
          databaseId: 456,
          state: "OPEN",
          mergeStateStatus: "UNSTABLE",
          reviewDecision: null,
          statusCheckRollup: {
            state: "PENDING",
            contexts: { checkRunCountsByState: [{ state: "QUEUED", count: 1 }] },
          },
        },
      ],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));

    const { results } = await fetchHotPRStatus(octokit as never, [
      "PR_451",
      "PR_452",
      "PR_453",
      "PR_454",
      "PR_455",
      "PR_456",
    ]);
    expect(results.get(451)!.checkStatus).toBe("running");
    expect(results.get(452)!.checkStatus).toBe("waiting");
    expect(results.get(453)!.checkStatus).toBe("pending");
    expect(results.get(454)!.checkStatus).toBe("running");
    expect(results.get(455)!.checkStatus).toBe("waiting");
    expect(results.get(456)!.checkStatus).toBe("pending");
  });

  it("maps headRefOid (headSha), autoMergeMethod, viewerLatestReviewState, and viewerReviewRequested", async () => {
    const validSha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
    const octokit = makeOctokit(undefined, () => Promise.resolve({
      nodes: [
        {
          databaseId: 46,
          state: "OPEN",
          mergeStateStatus: "CLEAN",
          reviewDecision: "REVIEW_REQUIRED",
          headRefOid: validSha,
          autoMergeRequest: { mergeMethod: "REBASE" },
          viewerLatestReview: { state: "APPROVED" },
          viewerLatestReviewRequest: { id: "RR_kwDOtest46" },
          statusCheckRollup: { state: "SUCCESS" },
        },
        {
          databaseId: 47,
          state: "OPEN",
          mergeStateStatus: "CLEAN",
          reviewDecision: null,
          autoMergeRequest: null,
          viewerLatestReview: null,
          viewerLatestReviewRequest: null,
          statusCheckRollup: null,
        },
      ],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));

    const { results } = await fetchHotPRStatus(octokit as never, ["PR_node5", "PR_node6"]);
    const u46 = results.get(46)!;
    expect(u46.headSha).toBe(validSha);
    expect(u46.autoMergeMethod).toBe("REBASE");
    expect(u46.viewerLatestReviewState).toBe("APPROVED");
    expect(u46.viewerReviewRequested).toBe(true);

    const u47 = results.get(47)!;
    expect(u47.headSha).toBeUndefined();
    expect(u47.autoMergeMethod).toBeNull();
    expect(u47.viewerLatestReviewState).toBeNull();
    expect(u47.viewerReviewRequested).toBe(false);
  });

  it("requests isDraft in HOT_PR_STATUS_QUERY and maps isDraft to draft on HotPRStatusUpdate", async () => {
    const octokit = makeOctokit(undefined, () => Promise.resolve({
      nodes: [
        {
          databaseId: 48,
          state: "OPEN",
          isDraft: false,
          mergeStateStatus: "CLEAN",
          reviewDecision: "REVIEW_REQUIRED",
          statusCheckRollup: { state: "SUCCESS" },
        },
        {
          databaseId: 49,
          state: "OPEN",
          isDraft: true,
          mergeStateStatus: "CLEAN",
          reviewDecision: null,
          statusCheckRollup: null,
        },
        {
          databaseId: 50,
          state: "OPEN",
          mergeStateStatus: "CLEAN",
          reviewDecision: null,
          statusCheckRollup: null,
        },
      ],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));

    const { results } = await fetchHotPRStatus(octokit as never, ["PR_node7", "PR_node8", "PR_node9"]);
    const calledQuery = octokit.graphql.mock.calls[0][0] as string;
    expect(calledQuery).toContain("isDraft");

    expect(results.get(48)!.draft).toBe(false);
    expect(results.get(49)!.draft).toBe(true);
    expect(results.get(50)!.draft).toBeUndefined();
  });

  it("parses direct node.statusCheckRollup.state, propagates node.updatedAt into HotPRStatusUpdate, and maps null/missing node.statusCheckRollup to a null checkStatus", async () => {
    const octokit = makeOctokit(undefined, () => Promise.resolve({
      nodes: [
        {
          databaseId: 51,
          state: "OPEN",
          updatedAt: "2026-04-20T12:34:56Z",
          mergeStateStatus: "CLEAN",
          reviewDecision: "APPROVED",
          statusCheckRollup: { state: "SUCCESS" },
        },
        {
          databaseId: 52,
          state: "OPEN",
          mergeStateStatus: "CLEAN",
          reviewDecision: null,
          statusCheckRollup: null,
        },
        {
          databaseId: 53,
          state: "OPEN",
          mergeStateStatus: "CLEAN",
          reviewDecision: null,
        },
        {
          databaseId: 54,
          state: "OPEN",
          mergeStateStatus: "CLEAN",
          reviewDecision: null,
          statusCheckRollup: null,
        },
        {
          databaseId: 55,
          state: "OPEN",
          mergeStateStatus: "CLEAN",
          reviewDecision: null,
          statusCheckRollup: { state: "FAILURE" },
        },
      ],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));

    const { results, hadErrors } = await fetchHotPRStatus(octokit as never, [
      "PR_node51",
      "PR_node52",
      "PR_node53",
      "PR_node54",
      "PR_node55",
    ]);
    expect(hadErrors).toBe(false);

    const calledQuery = octokit.graphql.mock.calls[0][0] as string;
    expect(calledQuery).toContain("statusCheckRollup { state contexts { checkRunCountsByState { state count } } }");
    expect(calledQuery).toContain("updatedAt");
    expect(calledQuery).not.toContain("commits(last: 1)");

    expect(results.get(51)!.checkStatus).toBe("success");
    expect(results.get(51)!.updatedAt).toBe("2026-04-20T12:34:56Z");
    expect(results.get(52)!.checkStatus).toBeNull();
    expect(results.get(52)!.updatedAt).toBeUndefined();
    expect(results.get(53)!.checkStatus).toBeNull();
    expect(results.get(54)!.checkStatus).toBeNull();
    expect(results.get(55)!.checkStatus).toBe("failure");
  });
});

describe("fetchWorkflowRunById", () => {
  beforeEach(() => {
    mockCachedRequest.mockReset();
    mockDeleteCacheEntry.mockClear();
  });

  afterEach(() => {
    mockCachedRequest.mockImplementation(defaultCachedRequestImpl);
  });

  it("maps snake_case response to camelCase", async () => {
    const octokit = makeOctokit();
    mockCachedRequest.mockResolvedValue({
      data: {
        id: 100,
        status: "in_progress",
        conclusion: null,
        updated_at: "2026-03-29T10:00:00Z",
        completed_at: null,
      },
      fromCache: false,
    });

    const result = await fetchWorkflowRunById(octokit as never, {
      id: 100,
      owner: "org",
      repo: "my-repo",
    });

    expect(result.id).toBe(100);
    expect(result.status).toBe("in_progress");
    expect(result.conclusion).toBeNull();
    expect(result.updatedAt).toBe("2026-03-29T10:00:00Z");
    expect(result.completedAt).toBeNull();
    expect(mockDeleteCacheEntry).not.toHaveBeenCalled();
  });

  it("calls cachedRequest with key/route/params/project and deletes cache entry on terminal or waiting status", async () => {
    const octokit = makeOctokit();
    mockCachedRequest.mockResolvedValue({
      data: { id: 200, status: "completed", conclusion: "success", updated_at: "2026-01-01T00:00:00Z", completed_at: "2026-01-01T00:05:00Z" },
      fromCache: false,
    });

    await fetchWorkflowRunById(octokit as never, { id: 200, owner: "myorg", repo: "myrepo" });
    expect(mockCachedRequest).toHaveBeenCalledWith(
      octokit,
      "run:myorg/myrepo:200",
      "GET /repos/{owner}/{repo}/actions/runs/{run_id}",
      { owner: "myorg", repo: "myrepo", run_id: 200 },
      { project: projectSingleRun },
    );
    expect(mockDeleteCacheEntry).toHaveBeenCalledWith("run:myorg/myrepo:200");
  });

  it("still returns mapped completed update when deleteCacheEntry rejects", async () => {
    const octokit = makeOctokit();
    mockCachedRequest.mockResolvedValue({
      data: { id: 201, status: "completed", conclusion: "failure", updated_at: "2026-01-01T00:00:00Z", completed_at: "2026-01-01T00:05:00Z" },
      fromCache: false,
    });
    mockDeleteCacheEntry.mockRejectedValueOnce(new Error("IDB delete failed"));

    const result = await fetchWorkflowRunById(octokit as never, { id: 201, owner: "myorg", repo: "myrepo" });
    expect(result).toEqual({
      id: 201,
      status: "completed",
      conclusion: "failure",
      updatedAt: "2026-01-01T00:00:00Z",
      completedAt: "2026-01-01T00:05:00Z",
    });
  });

  // NOTE: updateRateLimitFromHeaders is now handled by the Octokit hook.wrap
  // in createGitHubClient, not by fetchWorkflowRunById directly. The hook
  // cannot be tested here because the octokit mock bypasses client creation.
});

describe("resetPollState", () => {
  it("clears hot sets and resets generation", async () => {
    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_x" })],
      workflowRuns: [makeWorkflowRun({ id: 10, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });
    expect(getHotPollGeneration()).toBe(1);

    resetPollState();
    expect(getHotPollGeneration()).toBe(0);

    // After reset, fetchHotData should have nothing to fetch
    mockGetClient.mockReturnValue(makeOctokit());
    const { prUpdates, runUpdates } = await fetchHotData();
    expect(prUpdates.size).toBe(0);
    expect(runUpdates.size).toBe(0);
  });
});

describe("rebuildHotSets", () => {
  beforeEach(() => {
    resetPollState();
  });

  it("increments generation on each call", () => {
    expect(getHotPollGeneration()).toBe(0);
    rebuildHotSets(emptyData);
    expect(getHotPollGeneration()).toBe(1);
    rebuildHotSets(emptyData);
    expect(getHotPollGeneration()).toBe(2);
  });

  it("populates hot PRs for enriched running checkStatus or a fresh pending streak with nodeId and skips waiting without hotPollPinned", async () => {
    const octokit = makeOctokit(undefined, () => Promise.resolve({
      nodes: [],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      pullRequests: [
        makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_a" }),
        makePullRequest({ id: 2, checkStatus: null, enriched: true, nodeId: "PR_b" }), // null checkStatus — skipped (not running)
        makePullRequest({ id: 3, checkStatus: "success", enriched: true, nodeId: "PR_c" }), // resolved — skipped
        makePullRequest({ id: 4, checkStatus: "running", enriched: true }), // no nodeId — skipped
        makePullRequest({ id: 5, checkStatus: "running", enriched: false, nodeId: "PR_e" }), // not enriched — skipped
        makePullRequest({ id: 6, checkStatus: "waiting", enriched: true, nodeId: "PR_waiting" }), // waiting without pin — skipped
        makePullRequest({ id: 7, checkStatus: "pending", enriched: true, nodeId: "PR_pending" }), // first pending observation — within grace
      ],
    });

    await fetchHotData();
    // Verify graphql was called with only the 2 eligible node IDs
    expect(octokit.graphql).toHaveBeenCalledTimes(1);
    const calledIds = (octokit.graphql.mock.calls[0][1] as { ids: string[] }).ids;
    expect(calledIds).toEqual(["PR_a", "PR_pending"]);
  });

  it("populates hot PRs when checkStatusStale is true even if checkStatus is null", async () => {
    const octokit = makeOctokit(undefined, () => Promise.resolve({
      nodes: [],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      pullRequests: [
        makePullRequest({ id: 1, checkStatus: null, checkStatusStale: true, enriched: true, nodeId: "PR_stale" }),
        makePullRequest({ id: 2, checkStatus: null, checkStatusStale: false, enriched: true, nodeId: "PR_not_stale" }),
      ],
    });

    await fetchHotData();
    expect(octokit.graphql).toHaveBeenCalledTimes(1);
    const calledIds = (octokit.graphql.mock.calls[0][1] as { ids: string[] }).ids;
    expect(calledIds).toEqual(["PR_stale"]);
  });

  it("populates hot runs for queued/in_progress, skips completed", async () => {
    const requestFn = vi.fn(() => Promise.resolve({
      data: { id: 1, status: "in_progress", conclusion: null, updated_at: "2026-01-01T00:00:00Z", completed_at: null },
      headers: {},
    }));
    const octokit = makeOctokit(requestFn);
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      workflowRuns: [
        makeWorkflowRun({ id: 10, status: "in_progress", conclusion: null, repoFullName: "org/repo1" }),
        makeWorkflowRun({ id: 11, status: "queued", conclusion: null, repoFullName: "org/repo2" }),
        makeWorkflowRun({ id: 12, status: "completed", conclusion: "success", repoFullName: "org/repo3" }),
      ],
    });

    await fetchHotData();
    // Only 2 runs fetched (in_progress + queued), not the completed one
    expect(requestFn).toHaveBeenCalledTimes(2);
  });

  it("silently skips runs with malformed repoFullName", async () => {
    const requestFn = vi.fn(() => Promise.resolve({
      data: { id: 1, status: "in_progress", conclusion: null, updated_at: "2026-01-01T00:00:00Z", completed_at: null },
      headers: {},
    }));
    const octokit = makeOctokit(requestFn);
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      workflowRuns: [
        makeWorkflowRun({ id: 10, status: "in_progress", conclusion: null, repoFullName: "noslash" }),
        makeWorkflowRun({ id: 11, status: "in_progress", conclusion: null, repoFullName: "" }),
        makeWorkflowRun({ id: 12, status: "in_progress", conclusion: null, repoFullName: "org/repo" }),
      ],
    });

    await fetchHotData();
    // Only the valid "org/repo" run should be fetched
    expect(requestFn).toHaveBeenCalledTimes(1);
  });

  it("clears and replaces on each call", async () => {
    const octokit = makeOctokit(
      () => Promise.resolve({
        data: { id: 1, status: "in_progress", conclusion: null, updated_at: "2026-01-01T00:00:00Z", completed_at: null },
        headers: {},
      }),
      () => Promise.resolve({ nodes: [], rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" } }),
    );
    mockGetClient.mockReturnValue(octokit);

    // First call with 2 runs
    rebuildHotSets({
      ...emptyData,
      workflowRuns: [
        makeWorkflowRun({ id: 10, status: "in_progress", conclusion: null, repoFullName: "org/repo1" }),
        makeWorkflowRun({ id: 11, status: "in_progress", conclusion: null, repoFullName: "org/repo2" }),
      ],
    });

    // Second call with only 1 run — should replace, not merge
    rebuildHotSets({
      ...emptyData,
      workflowRuns: [
        makeWorkflowRun({ id: 20, status: "queued", conclusion: null, repoFullName: "org/repo3" }),
      ],
    });

    await fetchHotData();
    // Should only fetch 1 run (from second call), not 3
    expect(octokit.request).toHaveBeenCalledTimes(1);
  });
});

describe("fetchHotData", () => {
  beforeEach(() => {
    resetPollState();
    mockGetClient.mockReset();
  });

  it("returns empty maps when both hot sets are empty", async () => {
    const { prUpdates, runUpdates } = await fetchHotData();
    expect(prUpdates.size).toBe(0);
    expect(runUpdates.size).toBe(0);
  });

  it("returns empty maps when no client available", async () => {
    mockGetClient.mockReturnValue(null);
    rebuildHotSets({
      ...emptyData,
      workflowRuns: [makeWorkflowRun({ id: 1, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });
    const { prUpdates, runUpdates } = await fetchHotData();
    expect(prUpdates.size).toBe(0);
    expect(runUpdates.size).toBe(0);
  });

  it("evicts PRs from hot set when checkStatus resolves", async () => {
    const graphqlFn = vi.fn(() => Promise.resolve({
      nodes: [{
        databaseId: 1,
        state: "OPEN",
        mergeStateStatus: "CLEAN",
        reviewDecision: "APPROVED",
        statusCheckRollup: { state: "SUCCESS" },
      }],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));
    const octokit = makeOctokit(undefined, graphqlFn);
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_x" })],
    });

    // First fetch — PR is hot, returns success -> evicts
    const first = await fetchHotData();
    expect(first.prUpdates.size).toBe(1);
    expect(first.prUpdates.get(1)!.checkStatus).toBe("success");

    // Second fetch — PR was evicted, should not query
    graphqlFn.mockClear();
    const second = await fetchHotData();
    expect(second.prUpdates.size).toBe(0);
    expect(graphqlFn).not.toHaveBeenCalled();
  });

  it("evicts OPEN PRs from hot set when checkStatus is null (no CI checks configured)", async () => {
    const graphqlFn = vi.fn(() => Promise.resolve({
      nodes: [{
        databaseId: 2,
        state: "OPEN",
        isDraft: false,
        mergeStateStatus: "CLEAN",
        reviewDecision: null,
        statusCheckRollup: null,
      }],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));
    const octokit = makeOctokit(undefined, graphqlFn);
    mockGetClient.mockReturnValue(octokit);

    // Seed PR into _hotPRs (e.g. synthetically seeded with running checkStatus before hot poll confirms no CI)
    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 2, checkStatus: "running", enriched: true, nodeId: "PR_no_ci" })],
    });

    // First fetch — PR is OPEN with checkStatus: null -> evicts after single cycle
    const first = await fetchHotData();
    expect(first.prUpdates.size).toBe(1);
    expect(first.prUpdates.get(2)!.checkStatus).toBeNull();
    expect(first.prUpdates.get(2)!.draft).toBe(false);

    // Second fetch — PR was evicted, should not query again
    graphqlFn.mockClear();
    const second = await fetchHotData();
    expect(second.prUpdates.size).toBe(0);
    expect(graphqlFn).not.toHaveBeenCalled();
  });

  it("evicts runs from hot set when status becomes completed", async () => {
    const requestFn = vi.fn(() => Promise.resolve({
      data: { id: 10, status: "completed", conclusion: "success", updated_at: "2026-01-01T00:05:00Z", completed_at: "2026-01-01T00:05:00Z" },
      headers: {},
    }));
    const octokit = makeOctokit(requestFn);
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      workflowRuns: [makeWorkflowRun({ id: 10, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });

    // First fetch — run completes -> evicts
    const first = await fetchHotData();
    expect(first.runUpdates.size).toBe(1);
    expect(first.runUpdates.get(10)!.status).toBe("completed");

    // Second fetch — run was evicted
    requestFn.mockClear();
    const second = await fetchHotData();
    expect(second.runUpdates.size).toBe(0);
    expect(requestFn).not.toHaveBeenCalled();
  });

  it("returns captured generation matching getHotPollGeneration at call time", async () => {
    mockGetClient.mockReturnValue(null); // skip actual fetch
    rebuildHotSets(emptyData); // gen = 1
    const { generation } = await fetchHotData();
    expect(generation).toBe(1);
    expect(generation).toBe(getHotPollGeneration());
  });
});

describe("createHotPollCoordinator", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetPollState();
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    mockGetClient.mockReset();
  });

  it("schedules cycle after interval", async () => {
    const onHotData = vi.fn();
    const requestFn = vi.fn(() => Promise.resolve({
      data: { id: 1, status: "in_progress", conclusion: null, updated_at: "2026-01-01T00:00:00Z", completed_at: null },
      headers: {},
    }));
    mockGetClient.mockReturnValue(makeOctokit(requestFn));

    rebuildHotSets({
      ...emptyData,
      workflowRuns: [makeWorkflowRun({ id: 1, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });

    await createRoot(async (dispose) => {
      createHotPollCoordinator(() => 30, onHotData);
      // First cycle fires after 30s
      await vi.advanceTimersByTimeAsync(30_000);
      expect(onHotData).toHaveBeenCalledWith(
        expect.any(Map),
        expect.any(Map),
        expect.any(Number),
        0,
      );
      dispose();
    });
  });

  it("skips onHotData when no client is available", async () => {
    const onHotData = vi.fn();
    mockGetClient.mockReturnValue(null);

    rebuildHotSets({
      ...emptyData,
      workflowRuns: [makeWorkflowRun({ id: 1, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });

    await createRoot(async (dispose) => {
      createHotPollCoordinator(() => 10, onHotData);
      await vi.advanceTimersByTimeAsync(10_000);
      // No client → cycle skips fetch and onHotData
      expect(onHotData).not.toHaveBeenCalled();
      dispose();
    });
  });

  it("no-op cycle when hot sets are empty", async () => {
    const onHotData = vi.fn();
    mockGetClient.mockReturnValue(makeOctokit());

    await createRoot(async (dispose) => {
      createHotPollCoordinator(() => 10, onHotData);
      await vi.advanceTimersByTimeAsync(10_000);
      // No hot items = no fetch = no callback
      expect(onHotData).not.toHaveBeenCalled();
      dispose();
    });
  });

  it("destroy() prevents further cycles after current one completes", async () => {
    const onHotData = vi.fn();
    mockGetClient.mockReturnValue(null);

    rebuildHotSets({
      ...emptyData,
      workflowRuns: [makeWorkflowRun({ id: 1, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });

    await createRoot(async (dispose) => {
      const coord = createHotPollCoordinator(() => 10, onHotData);
      // Let the initial cycle fire
      await vi.advanceTimersByTimeAsync(10_000);
      const callsBefore = onHotData.mock.calls.length;
      coord.destroy();
      // Advance past several more intervals — no new calls
      await vi.advanceTimersByTimeAsync(30_000);
      expect(onHotData.mock.calls.length).toBe(callsBefore);
      dispose();
    });
  });

  it("skips fetch when document is hidden", async () => {
    const onHotData = vi.fn();
    mockGetClient.mockReturnValue(makeOctokit());

    rebuildHotSets({
      ...emptyData,
      workflowRuns: [makeWorkflowRun({ id: 1, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });

    await createRoot(async (dispose) => {
      createHotPollCoordinator(() => 10, onHotData);
      Object.defineProperty(document, "visibilityState", { value: "hidden", writable: true, configurable: true });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onHotData).not.toHaveBeenCalled();
      dispose();
    });
  });

  it("resumes fetching after hidden→visible transition", async () => {
    const onHotData = vi.fn();
    const requestFn = vi.fn(() => Promise.resolve({
      data: { id: 1, status: "in_progress", conclusion: null, updated_at: "2026-01-01T00:00:00Z", completed_at: null },
      headers: {},
    }));
    mockGetClient.mockReturnValue(makeOctokit(requestFn));

    rebuildHotSets({
      ...emptyData,
      workflowRuns: [makeWorkflowRun({ id: 1, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });

    await createRoot(async (dispose) => {
      createHotPollCoordinator(() => 10, onHotData);

      // Hidden — cycle skips fetch
      Object.defineProperty(document, "visibilityState", { value: "hidden", writable: true, configurable: true });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onHotData).not.toHaveBeenCalled();

      // Visible — next cycle should fetch
      Object.defineProperty(document, "visibilityState", { value: "visible", writable: true, configurable: true });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onHotData).toHaveBeenCalled();

      dispose();
    });
  });

  it("resets backoff counter on successful cycle", async () => {
    const onHotData = vi.fn();
    const requestFn = vi.fn(() => Promise.resolve({
      data: { id: 1, status: "in_progress", conclusion: null, updated_at: "2026-01-01T00:00:00Z", completed_at: null },
      headers: {},
    }));
    mockGetClient.mockReturnValue(makeOctokit(requestFn));

    rebuildHotSets({
      ...emptyData,
      workflowRuns: [makeWorkflowRun({ id: 1, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });

    await createRoot(async (dispose) => {
      createHotPollCoordinator(() => 10, onHotData);
      // Cycle 1 at 10s
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onHotData).toHaveBeenCalledTimes(1);
      // Cycle 2 at 20s (no backoff because previous succeeded)
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onHotData).toHaveBeenCalledTimes(2);
      dispose();
    });
  });

  it("restarts chain when interval signal changes", async () => {
    const onHotData = vi.fn();
    const requestFn = vi.fn(() => Promise.resolve({
      data: { id: 1, status: "in_progress", conclusion: null, updated_at: "2026-01-01T00:00:00Z", completed_at: null },
      headers: {},
    }));
    mockGetClient.mockReturnValue(makeOctokit(requestFn));

    rebuildHotSets({
      ...emptyData,
      workflowRuns: [makeWorkflowRun({ id: 1, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });

    await createRoot(async (dispose) => {
      const [interval, setInterval] = createSignal(30);
      createHotPollCoordinator(interval, onHotData);

      // Advance 15s into the 30s cycle — no callback yet
      await vi.advanceTimersByTimeAsync(15_000);
      expect(onHotData).not.toHaveBeenCalled();

      // Change interval to 10s — destroys old chain, starts new one
      setInterval(10);
      // Need a microtask tick for SolidJS effect to re-run
      await vi.advanceTimersByTimeAsync(0);
      // The new chain should fire at 10s from now
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onHotData).toHaveBeenCalledTimes(1);
      dispose();
    });
  });

  it("applies exponential backoff on errors and surfaces via pushError", async () => {
    const onHotData = vi.fn();
    // fetchHotPRStatus uses Promise.allSettled, so graphql errors set hadErrors=true
    // without throwing — consecutiveFailures increments via the hadErrors path
    const graphqlFn = vi.fn(() => Promise.reject(new Error("api error")));
    const octokit = makeOctokit(undefined, graphqlFn);
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_a" })],
    });

    const { pushError } = await import("../../src/app/lib/errors");
    (pushError as ReturnType<typeof vi.fn>).mockClear();

    await createRoot(async (dispose) => {
      createHotPollCoordinator(() => 10, onHotData);

      // First cycle at 10s — hadErrors=true, consecutiveFailures=1
      await vi.advanceTimersByTimeAsync(10_000);
      const callsAfterFirst = graphqlFn.mock.calls.length;
      expect(callsAfterFirst).toBe(1);
      // hadErrors surfaces error to user
      expect(pushError).toHaveBeenCalledWith("hot-poll", expect.any(String), true);

      // Next cycle should be at 10s * 2^1 = 20s from first cycle
      // Advance 10s — should NOT have fired another fetch yet
      await vi.advanceTimersByTimeAsync(10_000);
      expect(graphqlFn.mock.calls.length).toBe(callsAfterFirst); // still 1

      // Advance another 10s (20s total since first cycle) — second fetch fires
      await vi.advanceTimersByTimeAsync(10_000);
      expect(graphqlFn.mock.calls.length).toBe(callsAfterFirst + 1); // now 2
      dispose();
    });
  });

  it("only reports to Sentry once consecutiveFailures reaches the threshold across real cycles", async () => {
    const onHotData = vi.fn();
    const graphqlFn = vi.fn(() => Promise.reject(new Error("api error")));
    const octokit = makeOctokit(undefined, graphqlFn);
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_a" })],
    });

    const Sentry = await import("../../src/app/lib/sentry-facade");
    (Sentry.captureException as ReturnType<typeof vi.fn>).mockClear();

    await createRoot(async (dispose) => {
      createHotPollCoordinator(() => 10, onHotData);

      // Cycle 1 (priorConsecutiveFailures=0) at 10s — below threshold
      await vi.advanceTimersByTimeAsync(10_000);
      expect(graphqlFn.mock.calls.length).toBe(1);
      expect(Sentry.captureException).not.toHaveBeenCalled();

      // Cycle 2 (priorConsecutiveFailures=1) at +20s (10s * 2^1) — below threshold
      await vi.advanceTimersByTimeAsync(20_000);
      expect(graphqlFn.mock.calls.length).toBe(2);
      expect(Sentry.captureException).not.toHaveBeenCalled();

      // Cycle 3 (priorConsecutiveFailures=2) at +40s (10s * 2^2) — below threshold
      await vi.advanceTimersByTimeAsync(40_000);
      expect(graphqlFn.mock.calls.length).toBe(3);
      expect(Sentry.captureException).not.toHaveBeenCalled();

      // Cycle 4 (priorConsecutiveFailures=3) at +80s (10s * min(2^3, 8)) — threshold met
      await vi.advanceTimersByTimeAsync(80_000);
      expect(graphqlFn.mock.calls.length).toBe(4);
      expect(Sentry.captureException).toHaveBeenCalledWith(
        expect.any(Error),
        { tags: { source: "hot-poll-pr-batch" } }
      );
      dispose();
    });
  });

  it("silently reschedules when getClient throws", async () => {
    const onHotData = vi.fn();
    // getClient() throw is caught by the pre-onStart guard — schedules next cycle without pushError
    mockGetClient.mockImplementation(() => { throw new Error("auth crash"); });

    rebuildHotSets({
      ...emptyData,
      workflowRuns: [makeWorkflowRun({ id: 1, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });

    const { pushError } = await import("../../src/app/lib/errors");
    (pushError as ReturnType<typeof vi.fn>).mockClear();

    await createRoot(async (dispose) => {
      createHotPollCoordinator(() => 10, onHotData);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(pushError).not.toHaveBeenCalled();
      expect(onHotData).not.toHaveBeenCalled();
      dispose();
    });
  });

  it("calls onStart with correct IDs and onEnd after cycle", async () => {
    const onHotData = vi.fn();
    const onStart = vi.fn();
    const onEnd = vi.fn();
    mockGetClient.mockReturnValue(makeOctokit());

    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 42, checkStatus: "running", enriched: true, nodeId: "PR_node42", repoFullName: "o/r" })],
      workflowRuns: [makeWorkflowRun({ id: 7, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });

    await createRoot(async (dispose) => {
      createHotPollCoordinator(() => 10, onHotData, { onStart, onEnd });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onStart).toHaveBeenCalledTimes(1);
      const [prIds, runIds] = onStart.mock.calls[0];
      expect(prIds).toBeInstanceOf(Set);
      expect(prIds.has(42)).toBe(true);
      expect(runIds).toBeInstanceOf(Set);
      expect(runIds.has(7)).toBe(true);
      expect(onEnd).toHaveBeenCalledTimes(1);
      dispose();
    });
  });

  it("does not call onStart when hot sets are empty", async () => {
    const onHotData = vi.fn();
    const onStart = vi.fn();
    const onEnd = vi.fn();
    mockGetClient.mockReturnValue(makeOctokit());

    clearHotSets();

    await createRoot(async (dispose) => {
      createHotPollCoordinator(() => 10, onHotData, { onStart, onEnd });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onStart).not.toHaveBeenCalled();
      expect(onEnd).not.toHaveBeenCalled();
      dispose();
    });
  });

  it("calls onEnd on destroy when a cycle was active", async () => {
    const onHotData = vi.fn();
    const onStart = vi.fn();
    const onEnd = vi.fn();
    mockGetClient.mockReturnValue(makeOctokit());

    rebuildHotSets({
      ...emptyData,
      workflowRuns: [makeWorkflowRun({ id: 1, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });

    await createRoot(async (dispose) => {
      createHotPollCoordinator(() => 10, onHotData, { onStart, onEnd });
      // Let one cycle start
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onStart).toHaveBeenCalledTimes(1);
      // onEnd fires from the completed cycle's finally block
      expect(onEnd).toHaveBeenCalledTimes(1);
      dispose();
    });
  });

  it("does not call onEnd on destroy when no cycle ran", async () => {
    const onHotData = vi.fn();
    const onEnd = vi.fn();
    mockGetClient.mockReturnValue(makeOctokit());

    // No hot items → cycle will skip (no onStart)
    clearHotSets();

    await createRoot(async (dispose) => {
      const coordinator = createHotPollCoordinator(() => 10, onHotData, { onEnd });
      coordinator.destroy();
      expect(onEnd).not.toHaveBeenCalled();
      dispose();
    });
  });

  it("calls onEnd on error/throw path", async () => {
    const onHotData = vi.fn();
    const onStart = vi.fn();
    const onEnd = vi.fn();
    // getClient() returns a valid client so onStart fires, but fetchHotData rejects
    const octokit = makeOctokit();
    mockGetClient.mockReturnValue(octokit);
    // Make the graphql call throw (fetchHotData will throw)
    octokit.graphql = vi.fn().mockRejectedValue(new Error("network failure"));

    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 42, checkStatus: "running", enriched: true, nodeId: "PR_node42", repoFullName: "o/r" })],
    });

    const { pushError } = await import("../../src/app/lib/errors");
    (pushError as ReturnType<typeof vi.fn>).mockClear();

    await createRoot(async (dispose) => {
      createHotPollCoordinator(() => 10, onHotData, { onStart, onEnd });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onStart).toHaveBeenCalledTimes(1);
      expect(onEnd).toHaveBeenCalledTimes(1);
      dispose();
    });
  });

  it("exits silently on confirmed 401 (epoch bumped) without calling expireToken, rescheduling, or emitting hot-poll-auth-expired to Sentry", async () => {
    const onHotData = vi.fn();
    const octokit = makeOctokit(undefined, () => {
      // Simulate handleRuntimeUnauthorized bumping identityEpoch() on confirmed 3x 401
      mockIdentityEpoch.mockImplementation(() => 1);
      return Promise.reject(Object.assign(new Error("Bad credentials"), { status: 401 }));
    });
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_a" })],
    });

    const { expireToken } = await import("../../src/app/stores/auth");
    const { pushError } = await import("../../src/app/lib/errors");
    const Sentry = await import("../../src/app/lib/sentry-facade");
    (expireToken as ReturnType<typeof vi.fn>).mockClear();
    (pushError as ReturnType<typeof vi.fn>).mockClear();
    vi.mocked(Sentry.captureException).mockClear();
    mockLocationReplace.mockClear();
    const graphqlFn = octokit.graphql as ReturnType<typeof vi.fn>;

    try {
      await createRoot(async (dispose) => {
        createHotPollCoordinator(() => 10, onHotData);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(graphqlFn).toHaveBeenCalledTimes(1);
        expect(expireToken).not.toHaveBeenCalled();
        expect(mockLocationReplace).not.toHaveBeenCalled();
        expect(pushError).not.toHaveBeenCalledWith("hot-poll", expect.any(String), true);
        expect(Sentry.captureException).not.toHaveBeenCalled();

        // Advance well past several would-be cycles — no further fetch attempts
        await vi.advanceTimersByTimeAsync(60_000);
        expect(graphqlFn).toHaveBeenCalledTimes(1);
        dispose();
      });
    } finally {
      mockIdentityEpoch.mockImplementation(() => 0);
    }
  });

  it("ignores a 401 from a cycle started under a previous identity epoch instead of expiring the current token", async () => {
    const onHotData = vi.fn();
    let rejectFetch!: (err: unknown) => void;
    const octokit = makeOctokit(undefined, () =>
      new Promise((_resolve, reject) => {
        rejectFetch = reject;
      }));
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 1, checkStatus: "pending", enriched: true, nodeId: "PR_a" })],
    });

    const { expireToken } = await import("../../src/app/stores/auth");
    const { pushError } = await import("../../src/app/lib/errors");
    const Sentry = await import("../../src/app/lib/sentry-facade");
    (expireToken as ReturnType<typeof vi.fn>).mockClear();
    (pushError as ReturnType<typeof vi.fn>).mockClear();
    vi.mocked(Sentry.captureException).mockClear();
    mockLocationReplace.mockClear();

    try {
      await createRoot(async (dispose) => {
        createHotPollCoordinator(() => 10, onHotData);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(rejectFetch).toBeDefined();

        // Identity changes while the cycle's fetch is in flight
        mockIdentityEpoch.mockImplementation(() => 1);
        rejectFetch(Object.assign(new Error("Bad credentials"), { status: 401 }));
        await vi.advanceTimersByTimeAsync(0);

        expect(expireToken).not.toHaveBeenCalled();
        expect(mockLocationReplace).not.toHaveBeenCalled();
        expect(pushError).not.toHaveBeenCalledWith("hot-poll", expect.any(String), true);
        expect(Sentry.captureException).not.toHaveBeenCalled();
        expect(onHotData).not.toHaveBeenCalled();
        dispose();
      });
    } finally {
      mockIdentityEpoch.mockImplementation(() => 0);
    }
  });

  it("preserved same-epoch 401 skips Sentry, suppresses toast & backoff inflation during outage, and pushes sanitized transient copy outside outage", async () => {
    const onHotData = vi.fn();
    const octokit = makeOctokit(undefined, () =>
      Promise.reject(Object.assign(new Error("Bad credentials"), { status: 401 })));
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_a" })],
    });

    const { pushError } = await import("../../src/app/lib/errors");
    const Sentry = await import("../../src/app/lib/sentry-facade");
    const graphqlFn = octokit.graphql as ReturnType<typeof vi.fn>;

    // 1. Outage activates mid-flight while 401 is thrown: suppresses toast & backoff inflation, still reschedules at base interval
    mockIsGitHubApiOutage.mockReturnValueOnce(false).mockReturnValue(true);
    (pushError as ReturnType<typeof vi.fn>).mockClear();
    vi.mocked(Sentry.captureException).mockClear();

    try {
      await createRoot(async (dispose) => {
        createHotPollCoordinator(() => 10, onHotData);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(graphqlFn).toHaveBeenCalledTimes(1);
        expect(pushError).not.toHaveBeenCalled();
        expect(Sentry.captureException).not.toHaveBeenCalled();

        // Subsequent ticks while outage persists pause before calling graphqlFn, at constant 10s interval
        await vi.advanceTimersByTimeAsync(10_000);
        expect(graphqlFn).toHaveBeenCalledTimes(1);
        // Flip outage off to verify consecutiveFailures was not inflated (resumes on next 10s tick, not 20s)
        mockIsGitHubApiOutage.mockReturnValue(false);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(graphqlFn).toHaveBeenCalledTimes(2);
        dispose();
      });

      // 2. Outside outage: pushes sanitized transient message, skips Sentry, and reschedules
      mockIsGitHubApiOutage.mockReturnValue(false);
      graphqlFn.mockClear();
      (pushError as ReturnType<typeof vi.fn>).mockClear();
      vi.mocked(Sentry.captureException).mockClear();

      await createRoot(async (dispose) => {
        createHotPollCoordinator(() => 10, onHotData);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(graphqlFn).toHaveBeenCalledTimes(1);
        expect(Sentry.captureException).not.toHaveBeenCalled();
        expect(pushError).toHaveBeenCalledWith(
          "hot-poll",
          "GitHub authentication check failed temporarily — retrying",
          true
        );
        dispose();
      });
    } finally {
      mockIsGitHubApiOutage.mockReturnValue(false);
    }
  });

  it("does not schedule when interval is 0", async () => {
    const onHotData = vi.fn();
    mockGetClient.mockReturnValue(makeOctokit());

    rebuildHotSets({
      ...emptyData,
      workflowRuns: [makeWorkflowRun({ id: 1, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });

    await createRoot(async (dispose) => {
      createHotPollCoordinator(() => 0, onHotData);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(onHotData).not.toHaveBeenCalled();
      dispose();
    });
  });

  it("pauses during API outage across 3+ ticks at constant base interval and resumes when outage clears", async () => {
    const onHotData = vi.fn();
    const onStart = vi.fn();
    const octokit = makeOctokit(undefined, () => Promise.resolve({
      nodes: [{
        databaseId: 1,
        state: "OPEN",
        mergeStateStatus: "CLEAN",
        reviewDecision: null,
        statusCheckRollup: { state: "SUCCESS" },
      }],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_a" })],
    });

    const graphqlFn = octokit.graphql as ReturnType<typeof vi.fn>;
    mockIsGitHubApiOutage.mockReturnValue(true);

    try {
      await createRoot(async (dispose) => {
        createHotPollCoordinator(() => 10, onHotData, { onStart });

        // 3+ ticks while outage is active: 0 fetches, 0 onStart/onHotData
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(graphqlFn).not.toHaveBeenCalled();
        expect(onStart).not.toHaveBeenCalled();
        expect(onHotData).not.toHaveBeenCalled();

        // Outage clears -> next 10s tick immediately resumes (no backoff)
        mockIsGitHubApiOutage.mockReturnValue(false);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(graphqlFn).toHaveBeenCalledTimes(1);
        expect(onStart).toHaveBeenCalledTimes(1);
        expect(onHotData).toHaveBeenCalledTimes(1);

        dispose();
      });
    } finally {
      mockIsGitHubApiOutage.mockReturnValue(false);
    }
  });
});

describe("fetchHotPRStatus null/missing nodes", () => {
  it("skips null nodes and processes valid ones", async () => {
    const octokit = makeOctokit(undefined, () => Promise.resolve({
      nodes: [
        null,
        {
          databaseId: 99,
          state: "OPEN",
          mergeStateStatus: "CLEAN",
          reviewDecision: null,
          statusCheckRollup: { state: "SUCCESS" },
        },
      ],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));

    const { results } = await fetchHotPRStatus(octokit as never, ["PR_null", "PR_valid"]);
    expect(results.size).toBe(1);
    expect(results.get(99)!.checkStatus).toBe("success");
  });

  it("skips nodes with null databaseId", async () => {
    const octokit = makeOctokit(undefined, () => Promise.resolve({
      nodes: [
        { databaseId: null, state: "OPEN", mergeStateStatus: "CLEAN", reviewDecision: null, statusCheckRollup: null },
        { databaseId: 77, state: "OPEN", mergeStateStatus: "CLEAN", reviewDecision: null, statusCheckRollup: { state: "PENDING" } },
      ],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));

    const { results } = await fetchHotPRStatus(octokit as never, ["PR_nulldb", "PR_ok"]);
    expect(results.size).toBe(1);
    expect(results.has(77)).toBe(true);
  });
});

describe("fetchHotPRStatus edge cases", () => {
  it("applies BEHIND mergeStateStatus override to conflict", async () => {
    const octokit = makeOctokit(undefined, () => Promise.resolve({
      nodes: [{
        databaseId: 50,
        state: "OPEN",
        mergeStateStatus: "BEHIND",
        reviewDecision: null,
        statusCheckRollup: { state: "SUCCESS" },
      }],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));

    const { results } = await fetchHotPRStatus(octokit as never, ["PR_behind"]);
    expect(results.get(50)!.checkStatus).toBe("conflict");
  });

  it("returns partial results and hadErrors when one batch fails", async () => {
    let callCount = 0;
    const batchSizes: number[] = [];
    const octokit = makeOctokit(undefined, (...args: unknown[]) => {
      batchSizes.push((args[1] as { ids: string[] }).ids.length);
      callCount++;
      if (callCount === 1) {
        return Promise.resolve({
          nodes: [{
            databaseId: 1,
            state: "OPEN",
            mergeStateStatus: "CLEAN",
            reviewDecision: null,
            statusCheckRollup: { state: "PENDING" },
          }],
          rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
        });
      }
      return Promise.reject(new Error("rate limited"));
    });

    // Hot status batches use HEAVY_BACKFILL_BATCH_SIZE (25), matching the heavy backfill
    const nodeIds = Array.from({ length: 101 }, (_, i) => `PR_${i}`);
    const { results, hadErrors } = await fetchHotPRStatus(octokit as never, nodeIds);
    expect(batchSizes).toEqual([25, 25, 25, 25, 1]);
    // First batch succeeded with 1 result, the remaining batches failed
    expect(results.size).toBe(1);
    expect(results.get(1)).toBeDefined();
    expect(hadErrors).toBe(true);
  });

  it("uses the fork head commit's rollup for cross-repository PRs whose PR-level rollup is null (fork-only CI)", async () => {
    const octokit = makeOctokit(undefined, () => Promise.resolve({
      nodes: [
        // Fork-only CI: PR-level rollup null, fork commit FAILURE
        { databaseId: 61, state: "OPEN", mergeStateStatus: "UNKNOWN", reviewDecision: null, statusCheckRollup: null,
          isCrossRepository: true, headRef: { target: { statusCheckRollup: { state: "FAILURE" } } } },
        // Base-repo CI present: PR-level rollup wins over the fork commit
        { databaseId: 62, state: "OPEN", mergeStateStatus: "CLEAN", reviewDecision: null, statusCheckRollup: { state: "SUCCESS" },
          isCrossRepository: true, headRef: { target: { statusCheckRollup: { state: "FAILURE" } } } },
        // Same-repo PR: headRef rollup is never consulted
        { databaseId: 63, state: "OPEN", mergeStateStatus: "CLEAN", reviewDecision: null, statusCheckRollup: null,
          isCrossRepository: false, headRef: { target: { statusCheckRollup: { state: "FAILURE" } } } },
        // Fork PR with no CI anywhere, or a deleted head branch
        { databaseId: 64, state: "OPEN", mergeStateStatus: "CLEAN", reviewDecision: null, statusCheckRollup: null,
          isCrossRepository: true, headRef: null },
      ],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));

    const { results } = await fetchHotPRStatus(octokit as never, ["PR_61", "PR_62", "PR_63", "PR_64"]);
    const calledQuery = octokit.graphql.mock.calls[0][0] as string;
    expect(calledQuery).toContain("isCrossRepository");
    expect(calledQuery).toContain("headRef { target { ... on Commit { statusCheckRollup { state contexts { checkRunCountsByState { state count } } } } } }");
    expect(results.get(61)!.checkStatus).toBe("failure");
    expect(results.get(62)!.checkStatus).toBe("success");
    expect(results.get(63)!.checkStatus).toBeNull();
    expect(results.get(64)!.checkStatus).toBeNull();
  });

  it("classifies fork headRef.target.statusCheckRollup into running, waiting, and pending for cross-repository PRs", async () => {
    const octokit = makeOctokit(undefined, () => Promise.resolve({
      nodes: [
        {
          databaseId: 65,
          state: "OPEN",
          mergeStateStatus: "CLEAN",
          reviewDecision: null,
          statusCheckRollup: null,
          isCrossRepository: true,
          headRef: {
            target: {
              statusCheckRollup: {
                state: "PENDING",
                contexts: { checkRunCountsByState: [{ state: "IN_PROGRESS", count: 1 }] },
              },
            },
          },
        },
        {
          databaseId: 66,
          state: "OPEN",
          mergeStateStatus: "CLEAN",
          reviewDecision: null,
          statusCheckRollup: null,
          isCrossRepository: true,
          headRef: {
            target: {
              statusCheckRollup: {
                state: "PENDING",
                contexts: { checkRunCountsByState: [{ state: "WAITING", count: 1 }] },
              },
            },
          },
        },
        {
          databaseId: 67,
          state: "OPEN",
          mergeStateStatus: "CLEAN",
          reviewDecision: null,
          statusCheckRollup: null,
          isCrossRepository: true,
          headRef: {
            target: {
              statusCheckRollup: {
                state: "PENDING",
                contexts: { checkRunCountsByState: [{ state: "QUEUED", count: 1 }] },
              },
            },
          },
        },
      ],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));

    const { results } = await fetchHotPRStatus(octokit as never, ["PR_65", "PR_66", "PR_67"]);
    expect(results.get(65)!.checkStatus).toBe("running");
    expect(results.get(66)!.checkStatus).toBe("waiting");
    expect(results.get(67)!.checkStatus).toBe("pending");
  });

  it("salvages resolved nodes from a rejected batch's partial data and skips errored node indices", async () => {
    const octokit = makeOctokit(undefined, () =>
      Promise.reject(Object.assign(new Error("Something went wrong while executing your query"), {
        data: {
          nodes: [
            { databaseId: 11, state: "OPEN", mergeStateStatus: "CLEAN", reviewDecision: null, statusCheckRollup: { state: "SUCCESS" } },
            { databaseId: 12, state: "OPEN", mergeStateStatus: "UNKNOWN", reviewDecision: null, statusCheckRollup: null },
          ],
          rateLimit: { limit: 5000, remaining: 4990, resetAt: "2026-01-01T00:00:00Z" },
        },
        errors: [{ message: "timedout", path: ["nodes", 1, "statusCheckRollup"] }],
      })));

    const { results, hadErrors } = await fetchHotPRStatus(octokit as never, ["PR_ok", "PR_errored"]);
    expect(hadErrors).toBe(true);
    expect(results.size).toBe(1);
    expect(results.get(11)!.checkStatus).toBe("success");
    expect(results.has(12)).toBe(false);
  });

  it("throws (does not swallow into hadErrors) when a batch rejects with 401", async () => {
    const octokit = makeOctokit(undefined, () =>
      Promise.reject(Object.assign(new Error("Bad credentials"), { status: 401 })));

    await expect(fetchHotPRStatus(octokit as never, ["PR_a"])).rejects.toMatchObject({ status: 401 });
  });

  it("does not report to Sentry when reportToSentry option is omitted", async () => {
    const Sentry = await import("../../src/app/lib/sentry-facade");
    (Sentry.captureException as ReturnType<typeof vi.fn>).mockClear();
    const octokit = makeOctokit(undefined, () => Promise.reject(new Error("api error")));

    await fetchHotPRStatus(octokit as never, ["PR_a"]);

    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("does not report to Sentry when reportToSentry is false", async () => {
    const Sentry = await import("../../src/app/lib/sentry-facade");
    (Sentry.captureException as ReturnType<typeof vi.fn>).mockClear();
    const octokit = makeOctokit(undefined, () => Promise.reject(new Error("api error")));

    await fetchHotPRStatus(octokit as never, ["PR_a"], { reportToSentry: false });

    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("reports to Sentry when reportToSentry is true", async () => {
    const Sentry = await import("../../src/app/lib/sentry-facade");
    (Sentry.captureException as ReturnType<typeof vi.fn>).mockClear();
    const error = new Error("api error");
    const octokit = makeOctokit(undefined, () => Promise.reject(error));

    await fetchHotPRStatus(octokit as never, ["PR_a"], { reportToSentry: true });

    expect(Sentry.captureException).toHaveBeenCalledWith(
      error,
      { tags: { source: "hot-poll-pr-batch" } }
    );
  });
});

describe("rebuildHotSets caps", () => {
  beforeEach(() => {
    resetPollState();
  });

  it("caps hot PRs at MAX_HOT_PRS (200)", async () => {
    const prs = Array.from({ length: 250 }, (_, i) =>
      makePullRequest({ id: i + 1, checkStatus: "running", enriched: true, nodeId: `PR_${i}` })
    );

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    rebuildHotSets({ ...emptyData, pullRequests: prs });

    const octokit = makeOctokit(undefined, () => Promise.resolve({
      nodes: [],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));
    mockGetClient.mockReturnValue(octokit);

    await fetchHotData();
    // graphql should be called with at most 200 node IDs (batched at 100)
    const allIds = (octokit.graphql.mock.calls as Array<[string, { ids: string[] }]>)
      .flatMap(c => c[1].ids);
    expect(allIds.length).toBe(200);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("PR cap reached"));
    warnSpy.mockRestore();
  });

  it("caps hot runs at MAX_HOT_RUNS (30)", async () => {
    const runs = Array.from({ length: 40 }, (_, i) =>
      makeWorkflowRun({ id: i + 1, status: "in_progress", conclusion: null, repoFullName: `org/repo${i}` })
    );

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    rebuildHotSets({ ...emptyData, workflowRuns: runs });

    const requestFn = vi.fn(() => Promise.resolve({
      data: { id: 1, status: "in_progress", conclusion: null, updated_at: "2026-01-01T00:00:00Z", completed_at: null },
      headers: {},
    }));
    const octokit = makeOctokit(requestFn);
    mockGetClient.mockReturnValue(octokit);

    await fetchHotData();
    expect(requestFn).toHaveBeenCalledTimes(30);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Run cap reached"));
    warnSpy.mockRestore();
  });
});

describe("fetchHotData eviction edge cases", () => {
  beforeEach(() => {
    resetPollState();
    mockGetClient.mockReset();
  });

  it("evicts one PR while retaining the other in a two-PR hot set", async () => {
    let callCount = 0;
    const graphqlFn = vi.fn(() => {
      callCount++;
      if (callCount === 1) {
        // First fetch: PR 1 resolved (success), PR 2 still running
        return Promise.resolve({
          nodes: [
            { databaseId: 1, state: "OPEN", mergeStateStatus: "CLEAN", reviewDecision: null, statusCheckRollup: { state: "SUCCESS" } },
            {
              databaseId: 2,
              state: "OPEN",
              mergeStateStatus: "CLEAN",
              reviewDecision: null,
              statusCheckRollup: {
                state: "PENDING",
                contexts: { checkRunCountsByState: [{ state: "IN_PROGRESS", count: 1 }] },
              },
            },
          ],
          rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
        });
      }
      // Second fetch: only PR 2 should be queried
      return Promise.resolve({
        nodes: [
          { databaseId: 2, state: "OPEN", mergeStateStatus: "CLEAN", reviewDecision: null, statusCheckRollup: { state: "SUCCESS" } },
        ],
        rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
      });
    });
    const octokit = makeOctokit(undefined, graphqlFn);
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      pullRequests: [
        makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_one" }),
        makePullRequest({ id: 2, checkStatus: "running", enriched: true, nodeId: "PR_two" }),
      ],
    });

    // First fetch — PR 1 resolves, PR 2 stays running
    const first = await fetchHotData();
    expect(first.prUpdates.size).toBe(2);

    // Second fetch — only PR 2 should be queried (PR 1 was evicted)
    const second = await fetchHotData();
    expect(second.prUpdates.size).toBe(1);
    expect(second.prUpdates.has(2)).toBe(true);
    // Verify graphql was called with only PR_two's nodeId
    const secondCallArgs = graphqlFn.mock.calls[1] as unknown as [string, { ids: string[] }];
    expect(secondCallArgs[1].ids).toEqual(["PR_two"]);
  });

  it("evicts PRs when state is MERGED even with running checkStatus", async () => {
    const graphqlFn = vi.fn(() => Promise.resolve({
      nodes: [{
        databaseId: 1,
        state: "MERGED",
        mergeStateStatus: "CLEAN",
        reviewDecision: "APPROVED",
        statusCheckRollup: {
          state: "PENDING",
          contexts: { checkRunCountsByState: [{ state: "IN_PROGRESS", count: 1 }] },
        },
      }],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));
    const octokit = makeOctokit(undefined, graphqlFn);
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_merged" })],
    });

    const first = await fetchHotData();
    expect(first.prUpdates.get(1)!.state).toBe("MERGED");

    // Should be evicted — MERGED state takes priority over running checks
    graphqlFn.mockClear();
    const second = await fetchHotData();
    expect(second.prUpdates.size).toBe(0);
    expect(graphqlFn).not.toHaveBeenCalled();
  });

  it("evicts PRs when state is CLOSED", async () => {
    const graphqlFn = vi.fn(() => Promise.resolve({
      nodes: [{
        databaseId: 2,
        state: "CLOSED",
        mergeStateStatus: "CLEAN",
        reviewDecision: null,
        statusCheckRollup: null,
      }],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));
    const octokit = makeOctokit(undefined, graphqlFn);
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 2, checkStatus: "running", enriched: true, nodeId: "PR_closed" })],
    });

    await fetchHotData();
    graphqlFn.mockClear();
    const second = await fetchHotData();
    expect(second.prUpdates.size).toBe(0);
  });

  it("evicts a running PR from _hotPRs immediately on waiting and after the pending grace window on pending", async () => {
    vi.useFakeTimers();
    try {
      const graphqlFn = vi.fn(() => Promise.resolve({
        nodes: [
          {
            databaseId: 10,
            state: "OPEN",
            mergeStateStatus: "CLEAN",
            reviewDecision: null,
            statusCheckRollup: {
              state: "PENDING",
              contexts: { checkRunCountsByState: [{ state: "WAITING", count: 1 }] },
            },
          },
          {
            databaseId: 11,
            state: "OPEN",
            mergeStateStatus: "CLEAN",
            reviewDecision: null,
            statusCheckRollup: {
              state: "PENDING",
              contexts: { checkRunCountsByState: [{ state: "QUEUED", count: 1 }] },
            },
          },
        ],
        rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
      }));
      const octokit = makeOctokit(undefined, graphqlFn);
      mockGetClient.mockReturnValue(octokit);

      rebuildHotSets({
        ...emptyData,
        pullRequests: [
          makePullRequest({ id: 10, checkStatus: "running", enriched: true, nodeId: "PR_to_waiting" }),
          makePullRequest({ id: 11, checkStatus: "running", enriched: true, nodeId: "PR_to_pending" }),
        ],
      });

      const first = await fetchHotData();
      expect(first.prUpdates.get(10)!.checkStatus).toBe("waiting");
      expect(first.prUpdates.get(11)!.checkStatus).toBe("pending");

      // "waiting" is evicted at once; "pending" starts a grace streak and stays hot
      graphqlFn.mockClear();
      vi.advanceTimersByTime(HOT_PR_PENDING_GRACE_MS - 1);
      const second = await fetchHotData();
      expect(graphqlFn).toHaveBeenCalledTimes(1);
      expect((graphqlFn.mock.calls[0] as unknown as [string, { ids: string[] }])[1].ids).toEqual(["PR_to_pending"]);
      expect(second.prUpdates.get(11)!.checkStatus).toBe("pending");

      // Grace window elapsed: the next pending observation evicts it
      vi.advanceTimersByTime(1);
      await fetchHotData();
      graphqlFn.mockClear();
      const fourth = await fetchHotData();
      expect(fourth.prUpdates.size).toBe(0);
      expect(graphqlFn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds pending hot-polling per head commit across rebuilds, restarting the streak on a new commit or after running", async () => {
    vi.useFakeTimers();
    try {
      const octokit = makeOctokit(undefined, () => Promise.resolve({
        nodes: [],
        rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
      }));
      mockGetClient.mockReturnValue(octokit);
      const hotIds = async (): Promise<string[]> => {
        octokit.graphql.mockClear();
        await fetchHotData();
        if (octokit.graphql.mock.calls.length === 0) return [];
        return (octokit.graphql.mock.calls[0][1] as { ids: string[] }).ids;
      };
      const rebuildWith = (overrides: Parameters<typeof makePullRequest>[0]) =>
        rebuildHotSets({
          ...emptyData,
          pullRequests: [makePullRequest({ id: 40, enriched: true, nodeId: "PR_parked", ...overrides })],
        });

      rebuildWith({ checkStatus: "pending", headSha: "sha1" });
      expect(await hotIds()).toEqual(["PR_parked"]);

      // Still within the streak that began at the first observation
      vi.advanceTimersByTime(HOT_PR_PENDING_GRACE_MS - 1);
      rebuildWith({ checkStatus: "pending", headSha: "sha1" });
      expect(await hotIds()).toEqual(["PR_parked"]);

      // Parked on the same commit past the grace window: not re-enrolled by later full refreshes
      vi.advanceTimersByTime(1);
      rebuildWith({ checkStatus: "pending", headSha: "sha1" });
      expect(await hotIds()).toEqual([]);
      vi.advanceTimersByTime(300_000);
      rebuildWith({ checkStatus: "pending", headSha: "sha1" });
      expect(await hotIds()).toEqual([]);

      // An unknown head SHA keeps the existing streak
      rebuildWith({ checkStatus: "pending", headSha: "" });
      expect(await hotIds()).toEqual([]);

      // A new head commit starts a new streak
      rebuildWith({ checkStatus: "pending", headSha: "sha2" });
      expect(await hotIds()).toEqual(["PR_parked"]);

      // Expire it, then a running observation ends the streak and a later pending starts fresh
      vi.advanceTimersByTime(HOT_PR_PENDING_GRACE_MS);
      rebuildWith({ checkStatus: "pending", headSha: "sha2" });
      expect(await hotIds()).toEqual([]);
      rebuildWith({ checkStatus: "running", headSha: "sha2" });
      rebuildWith({ checkStatus: "pending", headSha: "sha2" });
      expect(await hotIds()).toEqual(["PR_parked"]);

      // Stale observations carry no fresh status and leave the streak untouched
      vi.advanceTimersByTime(HOT_PR_PENDING_GRACE_MS);
      rebuildWith({ checkStatus: "running", checkStatusStale: true, headSha: "sha2" });
      expect(await hotIds()).toEqual(["PR_parked"]); // enrolled because stale
      rebuildWith({ checkStatus: "pending", headSha: "sha2" });
      expect(await hotIds()).toEqual([]);

      // PRs missing from a full refresh drop their streak
      rebuildHotSets(emptyData);
      rebuildWith({ checkStatus: "pending", headSha: "sha2" });
      expect(await hotIds()).toEqual(["PR_parked"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("evicts an already-enrolled unpinned running PR when seedHotSetsFromTargeted observes it transition to waiting or success, keeps fresh pending streaks, and preserves hot PRs in other repos", async () => {
    const octokit = makeOctokit(undefined, () => Promise.resolve({
      nodes: [],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      pullRequests: [
        makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_other_repo" }),
        makePullRequest({ id: 2, checkStatus: "running", enriched: true, nodeId: "PR_now_waiting" }),
        makePullRequest({ id: 3, checkStatus: "running", enriched: true, nodeId: "PR_now_pending" }),
        makePullRequest({ id: 4, checkStatus: "running", enriched: true, nodeId: "PR_now_success" }),
      ],
    });

    // seedHotSetsFromTargeted does NOT enroll brand-new waiting PRs without hotPollPinned,
    // but first-observed pending PRs (new or transitioning) start a grace streak
    seedHotSetsFromTargeted({
      ...emptyData,
      pullRequests: [
        makePullRequest({ id: 2, checkStatus: "waiting", enriched: true, nodeId: "PR_now_waiting" }),
        makePullRequest({ id: 3, checkStatus: "pending", enriched: true, nodeId: "PR_now_pending" }),
        makePullRequest({ id: 4, checkStatus: "success", enriched: true, nodeId: "PR_now_success" }),
        makePullRequest({ id: 5, checkStatus: "waiting", enriched: true, nodeId: "PR_new_waiting" }),
        makePullRequest({ id: 6, checkStatus: "pending", enriched: true, nodeId: "PR_new_pending" }),
      ],
    });

    await fetchHotData();
    expect(octokit.graphql).toHaveBeenCalledTimes(1);
    const calledIds = (octokit.graphql.mock.calls[0][1] as { ids: string[] }).ids;
    expect(calledIds).toEqual(["PR_other_repo", "PR_now_pending", "PR_new_pending"]);
  });

  it("evicts a workflow run from _hotRuns when it transitions from in_progress to waiting on a hot-poll cycle or via seedHotSetsFromTargeted", async () => {
    const requestFn = vi.fn(() => Promise.resolve({
      data: { id: 10, status: "waiting", conclusion: null, updated_at: "2026-01-01T00:02:00Z", completed_at: null },
      headers: {},
    }));
    const octokit = makeOctokit(requestFn);
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      workflowRuns: [
        makeWorkflowRun({ id: 10, status: "in_progress", conclusion: null, repoFullName: "o/r" }),
        makeWorkflowRun({ id: 11, status: "in_progress", conclusion: null, repoFullName: "o/r" }),
      ],
    });

    // seedHotSetsFromTargeted observes run 11 transition to waiting -> evicted before fetchHotData
    seedHotSetsFromTargeted({
      ...emptyData,
      workflowRuns: [
        makeWorkflowRun({ id: 11, status: "waiting", conclusion: null, repoFullName: "o/r" }),
      ],
    });

    // First fetchHotData queries only run 10, which returns status: "waiting" -> evicted
    const first = await fetchHotData();
    expect(requestFn).toHaveBeenCalledTimes(1);
    expect(first.runUpdates.get(10)!.status).toBe("waiting");

    requestFn.mockClear();
    const second = await fetchHotData();
    expect(second.runUpdates.size).toBe(0);
    expect(requestFn).not.toHaveBeenCalled();
  });

  it("retains a hotPollPinned PR in _hotPRs across hot-poll ticks returning pending or success within 60s and evicts once the 60s pin expires or when unpinned", async () => {
    vi.useFakeTimers();
    try {
      let statusState: "PENDING" | "SUCCESS" = "PENDING";
      const graphqlFn = vi.fn(() => Promise.resolve({
        nodes: [{
          databaseId: 77,
          state: "OPEN",
          mergeStateStatus: "CLEAN",
          reviewDecision: "APPROVED",
          statusCheckRollup: { state: statusState },
        }],
        rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
      }));
      const octokit = makeOctokit(undefined, graphqlFn);
      mockGetClient.mockReturnValue(octokit);

      // Seed PR 77 with hotPollPinned: true
      seedHotSetsFromTargeted({
        ...emptyData,
        pullRequests: [
          makePullRequest({ id: 77, checkStatus: "running", hotPollPinned: true, enriched: true, nodeId: "PR_pinned" }),
        ],
      });

      // Tick 1 at +15s: returns checkStatus: "pending" -> retained because 60s pin is still active
      vi.advanceTimersByTime(15_000);
      const first = await fetchHotData();
      expect(first.prUpdates.get(77)!.checkStatus).toBe("pending");

      // Tick 2 at +30s: returns checkStatus: "success" -> retained because 60s pin is still active
      statusState = "SUCCESS";
      vi.advanceTimersByTime(15_000);
      const second = await fetchHotData();
      expect(second.prUpdates.get(77)!.checkStatus).toBe("success");

      // Advance past the 60s pin window (+31s -> 61s total): next tick evicts PR 77
      vi.advanceTimersByTime(31_000);
      const third = await fetchHotData();
      expect(third.prUpdates.get(77)!.checkStatus).toBe("success");

      graphqlFn.mockClear();
      const fourth = await fetchHotData();
      expect(fourth.prUpdates.size).toBe(0);
      expect(graphqlFn).not.toHaveBeenCalled();

      // Re-pin PR 77, then run seedHotSetsFromTargeted / rebuildHotSets without hotPollPinned -> pin dropped immediately
      seedHotSetsFromTargeted({
        ...emptyData,
        pullRequests: [
          makePullRequest({ id: 77, checkStatus: "running", hotPollPinned: true, enriched: true, nodeId: "PR_pinned" }),
        ],
      });
      seedHotSetsFromTargeted({
        ...emptyData,
        pullRequests: [
          makePullRequest({ id: 77, checkStatus: "success", enriched: true, nodeId: "PR_pinned" }),
        ],
      });
      const afterTargetedUnpin = await fetchHotData();
      expect(afterTargetedUnpin.prUpdates.size).toBe(0);

      rebuildHotSets({
        ...emptyData,
        pullRequests: [
          makePullRequest({ id: 77, checkStatus: "running", hotPollPinned: true, enriched: true, nodeId: "PR_pinned" }),
        ],
      });
      rebuildHotSets({
        ...emptyData,
        pullRequests: [
          makePullRequest({ id: 77, checkStatus: "success", enriched: true, nodeId: "PR_pinned" }),
        ],
      });
      const afterRebuildUnpin = await fetchHotData();
      expect(afterRebuildUnpin.prUpdates.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("clearHotSets", () => {
  it("empties both hot maps so next fetchHotData is a no-op", async () => {
    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_a" })],
      workflowRuns: [makeWorkflowRun({ id: 10, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });

    clearHotSets();

    const octokit = makeOctokit();
    mockGetClient.mockReturnValue(octokit);
    const { prUpdates, runUpdates } = await fetchHotData();
    expect(prUpdates.size).toBe(0);
    expect(runUpdates.size).toBe(0);
    // Should not have made any API calls
    expect(octokit.graphql).not.toHaveBeenCalled();
    expect(octokit.request).not.toHaveBeenCalled();
  });
});

describe("fetchHotData hadErrors", () => {
  beforeEach(() => {
    resetPollState();
    mockGetClient.mockReset();
  });

  it("returns hadErrors=false when all fetches succeed", async () => {
    const octokit = makeOctokit(
      () => Promise.resolve({
        data: { id: 10, status: "in_progress", conclusion: null, updated_at: "2026-01-01T00:00:00Z", completed_at: null },
        headers: {},
      }),
      () => Promise.resolve({
        nodes: [{ databaseId: 1, state: "OPEN", mergeStateStatus: "CLEAN", reviewDecision: null, statusCheckRollup: { state: "PENDING" } }],
        rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
      }),
    );
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_a" })],
      workflowRuns: [makeWorkflowRun({ id: 10, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });

    const { hadErrors } = await fetchHotData();
    expect(hadErrors).toBe(false);
  });

  it("returns hadErrors=true when PR fetch fails", async () => {
    const octokit = makeOctokit(undefined, () => Promise.reject(new Error("graphql error")));
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_a" })],
    });

    const { hadErrors, prUpdates } = await fetchHotData();
    expect(hadErrors).toBe(true);
    expect(prUpdates.size).toBe(0); // failed, no results
  });

  it("returns hadErrors=true when a run fetch fails", async () => {
    const octokit = makeOctokit(
      () => Promise.reject(new Error("network error")),
      () => Promise.resolve({ nodes: [], rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" } }),
    );
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      workflowRuns: [makeWorkflowRun({ id: 10, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });

    const { hadErrors, runUpdates } = await fetchHotData();
    expect(hadErrors).toBe(true);
    expect(runUpdates.size).toBe(0); // failed, no results
  });

  it("propagates (throws) a 401 from the PR fetch instead of returning hadErrors", async () => {
    const octokit = makeOctokit(undefined, () =>
      Promise.reject(Object.assign(new Error("Bad credentials"), { status: 401 })));
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_a" })],
    });

    await expect(fetchHotData()).rejects.toMatchObject({ status: 401 });
  });

  it("propagates (throws) a 401 from a workflow run fetch instead of returning hadErrors", async () => {
    const octokit = makeOctokit(() =>
      Promise.reject(Object.assign(new Error("Bad credentials"), { status: 401 })));
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      workflowRuns: [makeWorkflowRun({ id: 10, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });

    await expect(fetchHotData()).rejects.toMatchObject({ status: 401 });
  });

  it("does not report PR fetch failure to Sentry below HOT_POLL_SENTRY_THRESHOLD", async () => {
    const Sentry = await import("../../src/app/lib/sentry-facade");
    (Sentry.captureException as ReturnType<typeof vi.fn>).mockClear();
    const octokit = makeOctokit(undefined, () => Promise.reject(new Error("graphql error")));
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_a" })],
    });

    await fetchHotData(2); // 2 prior failures — still below the threshold of 3

    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("reports PR fetch failure to Sentry once priorConsecutiveFailures reaches HOT_POLL_SENTRY_THRESHOLD", async () => {
    const Sentry = await import("../../src/app/lib/sentry-facade");
    (Sentry.captureException as ReturnType<typeof vi.fn>).mockClear();
    const octokit = makeOctokit(undefined, () => Promise.reject(new Error("graphql error")));
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_a" })],
    });

    await fetchHotData(3); // 3 prior failures — meets the threshold

    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      { tags: { source: "hot-poll-pr-batch" } }
    );
  });

  it("does not report run fetch failure to Sentry below HOT_POLL_SENTRY_THRESHOLD", async () => {
    const Sentry = await import("../../src/app/lib/sentry-facade");
    (Sentry.captureException as ReturnType<typeof vi.fn>).mockClear();
    const octokit = makeOctokit(
      () => Promise.reject(new Error("network error")),
      () => Promise.resolve({ nodes: [], rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" } }),
    );
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      workflowRuns: [makeWorkflowRun({ id: 10, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });

    await fetchHotData(2); // still below threshold

    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("reports run fetch failure to Sentry once priorConsecutiveFailures reaches HOT_POLL_SENTRY_THRESHOLD", async () => {
    const Sentry = await import("../../src/app/lib/sentry-facade");
    (Sentry.captureException as ReturnType<typeof vi.fn>).mockClear();
    const octokit = makeOctokit(
      () => Promise.reject(new Error("network error")),
      () => Promise.resolve({ nodes: [], rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" } }),
    );
    mockGetClient.mockReturnValue(octokit);

    rebuildHotSets({
      ...emptyData,
      workflowRuns: [makeWorkflowRun({ id: 10, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });

    await fetchHotData(3); // meets threshold

    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      { tags: { source: "hot-poll-run-fetch" } }
    );
  });
});

describe("fetchHotPRStatus updateGraphqlRateLimit", () => {
  it("calls updateGraphqlRateLimit when response includes rateLimit", async () => {
    const { updateGraphqlRateLimit } = await import("../../src/app/services/github");
    const octokit = makeOctokit(undefined, () => Promise.resolve({
      nodes: [{ databaseId: 1, state: "OPEN", mergeStateStatus: "CLEAN", reviewDecision: null, statusCheckRollup: { state: "SUCCESS" } }],
      rateLimit: { limit: 5000, remaining: 4200, resetAt: "2026-01-01T01:00:00Z" },
    }));

    await fetchHotPRStatus(octokit as never, ["PR_rl"]);
    expect(updateGraphqlRateLimit).toHaveBeenCalledWith({ limit: 5000, remaining: 4200, resetAt: "2026-01-01T01:00:00Z" });
  });
});

describe("createHotPollCoordinator secondary rate limit pause", () => {
  it("reports rateLimitOnly for rate-limit trips, but not for an unrelated failure during a REST pause", async () => {
    const run = makeWorkflowRun({ id: 10, status: "in_progress", conclusion: null, repoFullName: "o/r" });
    const pr = makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_rl_only" });
    try {
      // A REST trip during the run fetch: the only failure is the rate limit.
      mockGetClient.mockReturnValue(makeOctokit(() => Promise.reject(makeSecondaryRateLimitError())));
      rebuildHotSets({ ...emptyData, workflowRuns: [run] });
      const tripped = await fetchHotData();
      expect(tripped.hadErrors).toBe(true);
      expect(tripped.rateLimitOnly).toBe(true);

      // REST is now paused; a GraphQL 502 on the PR status fetch is unrelated and must surface.
      mockGetClient.mockReturnValue(makeOctokit(undefined, () => Promise.reject(Object.assign(new Error("Bad Gateway"), { status: 502 }))));
      rebuildHotSets({ ...emptyData, pullRequests: [pr], workflowRuns: [run] });
      const unrelated = await fetchHotData();
      expect(unrelated.hadErrors).toBe(true);
      expect(unrelated.rateLimitOnly).toBe(false);
    } finally {
      resetSecondaryRateLimit();
    }
  });

  it("skips hot-poll ticks while both GraphQL and REST cooldowns are active and resumes once cleared", async () => {
    vi.useFakeTimers();
    const graphqlFn = vi.fn(() => Promise.resolve({
      nodes: [{
        databaseId: 1,
        state: "OPEN",
        isDraft: false,
        mergeStateStatus: "CLEAN",
        reviewDecision: null,
        statusCheckRollup: { state: "PENDING", contexts: { checkRunCountsByState: [{ state: "IN_PROGRESS", count: 1 }] } },
      }],
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
    }));
    mockGetClient.mockReturnValue(makeOctokit(undefined, graphqlFn));
    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_rl_pause" })],
    });
    recordSecondaryRateLimit("graphql", 60);
    recordSecondaryRateLimit("rest", 60);

    try {
      await createRoot(async (dispose) => {
        const coordinator = createHotPollCoordinator(() => 10, vi.fn());
        await vi.advanceTimersByTimeAsync(10_000);
        expect(graphqlFn).not.toHaveBeenCalled();

        resetSecondaryRateLimit();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(graphqlFn).toHaveBeenCalledTimes(1);

        coordinator.destroy();
        dispose();
      });
    } finally {
      resetSecondaryRateLimit();
      vi.useRealTimers();
    }
  });

  it.each([
    { paused: "graphql", unaffected: "rest" },
    { paused: "rest", unaffected: "graphql" },
  ] as const)(
    "still runs a hot-poll cycle for the $unaffected API when only the $paused cooldown is active",
    async ({ paused, unaffected }) => {
      vi.useFakeTimers();
      const requestFn = vi.fn(() => Promise.resolve({
        data: { id: 10, status: "in_progress", conclusion: null, updated_at: "2026-01-01T00:05:00Z", completed_at: null },
        headers: {},
      }));
      const graphqlFn = vi.fn(() => Promise.resolve({
        nodes: [{
          databaseId: 1,
          state: "OPEN",
          isDraft: false,
          mergeStateStatus: "CLEAN",
          reviewDecision: null,
          statusCheckRollup: { state: "PENDING", contexts: { checkRunCountsByState: [{ state: "IN_PROGRESS", count: 1 }] } },
        }],
        rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" },
      }));
      mockGetClient.mockReturnValue(makeOctokit(requestFn, graphqlFn));
      rebuildHotSets({
        ...emptyData,
        pullRequests: [makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_one_api" })],
        workflowRuns: [makeWorkflowRun({ id: 10, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
      });
      recordSecondaryRateLimit(paused, 60);
      const onHotData = vi.fn();

      try {
        await createRoot(async (dispose) => {
          const coordinator = createHotPollCoordinator(() => 10, onHotData);
          await vi.advanceTimersByTimeAsync(10_000);

          // The cycle ran (not skipped wholesale) and delivered data for the unaffected API only.
          expect(onHotData).toHaveBeenCalledTimes(1);
          const [prUpdates, runUpdates] = onHotData.mock.calls[0] as [Map<number, unknown>, Map<number, unknown>];
          if (unaffected === "graphql") {
            expect(graphqlFn).toHaveBeenCalledTimes(1);
            expect(requestFn).not.toHaveBeenCalled();
            expect(prUpdates.has(1)).toBe(true);
            expect(runUpdates.size).toBe(0);
          } else {
            expect(requestFn).toHaveBeenCalledTimes(1);
            expect(graphqlFn).not.toHaveBeenCalled();
            expect(runUpdates.has(10)).toBe(true);
            expect(prUpdates.size).toBe(0);
          }

          coordinator.destroy();
          dispose();
        });
      } finally {
        resetSecondaryRateLimit();
        vi.useRealTimers();
      }
    },
  );

  it("keeps fetching hot workflow runs (REST) when fetchHotPRStatus hits a GraphQL secondary rate limit", async () => {
    const requestFn = vi.fn(() => Promise.resolve({
      data: { id: 10, status: "in_progress", conclusion: null, updated_at: "2026-01-01T00:05:00Z", completed_at: null },
      headers: {},
    }));
    const graphqlFn = vi.fn(() => Promise.reject(makeSecondaryRateLimitError()));
    mockGetClient.mockReturnValue(makeOctokit(requestFn, graphqlFn));
    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_hot_rl" })],
      workflowRuns: [makeWorkflowRun({ id: 10, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });

    try {
      const result = await fetchHotData();
      expect(result.hadErrors).toBe(true);
      expect(graphqlFn).toHaveBeenCalledTimes(1);
      expect(isSecondaryRateLimited("graphql")).toBe(true);
      expect(isSecondaryRateLimited("rest")).toBe(false);
      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(result.runUpdates.has(10)).toBe(true);
    } finally {
      resetSecondaryRateLimit();
    }
  });

  it("skips the paused API silently when its cooldown was already active at cycle start", async () => {
    const requestFn = vi.fn(() => Promise.resolve({
      data: { id: 10, status: "in_progress", conclusion: null, updated_at: "2026-01-01T00:05:00Z", completed_at: null },
      headers: {},
    }));
    const graphqlFn = vi.fn();
    mockGetClient.mockReturnValue(makeOctokit(requestFn, graphqlFn));
    rebuildHotSets({
      ...emptyData,
      pullRequests: [makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_hot_pre" })],
      workflowRuns: [makeWorkflowRun({ id: 10, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
    });
    recordSecondaryRateLimit("graphql", 60);

    try {
      const result = await fetchHotData();
      expect(graphqlFn).not.toHaveBeenCalled();
      expect(requestFn).toHaveBeenCalledTimes(1);
      // The pause was surfaced when it tripped; skipping it isn't a new failure.
      expect(result.hadErrors).toBe(false);
    } finally {
      resetSecondaryRateLimit();
    }
  });
});

describe("fetchHotPRStatus secondary rate limit", () => {
  const rl = { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" };

  afterEach(() => {
    resetSecondaryRateLimit();
  });

  it("returns hadErrors without any GraphQL call when a GraphQL cooldown is already active", async () => {
    recordSecondaryRateLimit("graphql", 60);
    const octokit = makeOctokit();

    const { results, hadErrors } = await fetchHotPRStatus(octokit as never, ["PR_1", "PR_2"]);

    expect(hadErrors).toBe(true);
    expect(results.size).toBe(0);
    expect(octokit.graphql).not.toHaveBeenCalled();
  });

  it("is not blocked by a REST-only cooldown", async () => {
    recordSecondaryRateLimit("rest", 60);
    const octokit = makeOctokit(undefined, () => Promise.resolve({
      nodes: [{ databaseId: 1, state: "OPEN", mergeStateStatus: "CLEAN", reviewDecision: null, statusCheckRollup: { state: "SUCCESS" } }],
      rateLimit: rl,
    }));

    const { results, hadErrors } = await fetchHotPRStatus(octokit as never, ["PR_1"]);

    expect(hadErrors).toBe(false);
    expect(results.has(1)).toBe(true);
  });

  it("does not send queued batches after an earlier batch hits a secondary limit", async () => {
    // 60 ids -> batches of 25/25/10; the pool runs two at a time, so the third is queued.
    const ids = Array.from({ length: 60 }, (_, i) => `PR_${i}`);
    const requestedIds: string[] = [];
    const octokit = makeOctokit(undefined, async (_query: unknown, vars: unknown) => {
      const batch = (vars as { ids: string[] }).ids;
      requestedIds.push(...batch);
      if (batch.includes("PR_0")) throw makeSecondaryRateLimitError();
      await waitUntilRateLimited("graphql");
      return { nodes: [], rateLimit: rl };
    });

    const { results, hadErrors } = await fetchHotPRStatus(octokit as never, ids);

    expect(hadErrors).toBe(true);
    expect(results.size).toBe(0);
    expect(isSecondaryRateLimited("graphql")).toBe(true);
    expect(octokit.graphql).toHaveBeenCalledTimes(2);
    expect(requestedIds.filter((id) => Number(id.slice(3)) >= 50)).toEqual([]);
  });

  it("does not report a secondary-limit batch rejection to Sentry even when reportToSentry is true", async () => {
    const Sentry = await import("../../src/app/lib/sentry-facade");
    vi.mocked(Sentry.captureException).mockClear();
    const octokit = makeOctokit(undefined, () => Promise.reject(makeSecondaryRateLimitError()));

    const { hadErrors } = await fetchHotPRStatus(octokit as never, ["PR_a"], { reportToSentry: true });

    expect(hadErrors).toBe(true);
    expect(isSecondaryRateLimited("graphql")).toBe(true);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("still reports a non-rate-limit 502 batch rejection to Sentry when reportToSentry is true", async () => {
    const Sentry = await import("../../src/app/lib/sentry-facade");
    vi.mocked(Sentry.captureException).mockClear();
    const error = Object.assign(new Error("Bad Gateway"), { status: 502 });
    const octokit = makeOctokit(undefined, () => Promise.reject(error));

    await fetchHotPRStatus(octokit as never, ["PR_a"], { reportToSentry: true });

    expect(isSecondaryRateLimited("graphql")).toBe(false);
    expect(Sentry.captureException).toHaveBeenCalledWith(error, { tags: { source: "hot-poll-pr-batch" } });
  });
});

describe("fetchHotData secondary rate limit mid-pool", () => {
  beforeEach(() => {
    resetPollState();
    mockGetClient.mockReset();
  });

  afterEach(() => {
    resetSecondaryRateLimit();
  });

  it("records a REST cooldown, skips queued hot runs without requests, and reports hadErrors", async () => {
    // 15 hot runs > HOT_RUNS_CONCURRENCY (10): runs 11-15 are queued behind the pool.
    const runs = Array.from({ length: 15 }, (_, i) =>
      makeWorkflowRun({ id: i + 1, status: "in_progress", conclusion: null, repoFullName: "o/r" }),
    );
    rebuildHotSets({ ...emptyData, workflowRuns: runs });

    const requestedRunIds: number[] = [];
    const requestFn = vi.fn(async (_route: unknown, params: unknown) => {
      const runId = (params as { run_id: number }).run_id;
      requestedRunIds.push(runId);
      if (runId === 1) throw makeSecondaryRateLimitError();
      await waitUntilRateLimited("rest");
      return {
        data: { id: runId, status: "in_progress", conclusion: null, updated_at: "2026-01-01T00:05:00Z", completed_at: null },
        headers: {},
      };
    });
    mockGetClient.mockReturnValue(makeOctokit(requestFn));

    const { hadErrors, runUpdates } = await fetchHotData();

    expect(hadErrors).toBe(true);
    expect(isSecondaryRateLimited("rest")).toBe(true);
    expect(isSecondaryRateLimited("graphql")).toBe(false);
    for (let id = 11; id <= 15; id++) expect(requestedRunIds).not.toContain(id);
    expect(runUpdates.has(1)).toBe(false);
    for (const id of runUpdates.keys()) expect(id).toBeLessThanOrEqual(10);
  });

  describe("Sentry reporting once priorConsecutiveFailures reaches HOT_POLL_SENTRY_THRESHOLD", () => {
    const sentryThreshold = 3;
    const rl = { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" };

    async function clearedCaptureException() {
      const Sentry = await import("../../src/app/lib/sentry-facade");
      vi.mocked(Sentry.captureException).mockClear();
      return vi.mocked(Sentry.captureException);
    }

    it("does not report a secondary-limit workflow run rejection to Sentry", async () => {
      const captureException = await clearedCaptureException();
      const octokit = makeOctokit(
        () => Promise.reject(makeSecondaryRateLimitError()),
        () => Promise.resolve({ nodes: [], rateLimit: rl }),
      );
      mockGetClient.mockReturnValue(octokit);
      rebuildHotSets({
        ...emptyData,
        workflowRuns: [makeWorkflowRun({ id: 10, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
      });

      const { hadErrors } = await fetchHotData(sentryThreshold);

      expect(hadErrors).toBe(true);
      expect(isSecondaryRateLimited("rest")).toBe(true);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("does not report a secondary-limit PR status rejection to Sentry", async () => {
      const captureException = await clearedCaptureException();
      const octokit = makeOctokit(undefined, () => Promise.reject(makeSecondaryRateLimitError()));
      mockGetClient.mockReturnValue(octokit);
      rebuildHotSets({
        ...emptyData,
        pullRequests: [makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_a" })],
      });

      const { hadErrors } = await fetchHotData(sentryThreshold);

      expect(hadErrors).toBe(true);
      expect(isSecondaryRateLimited("graphql")).toBe(true);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("still reports a 502 from a workflow run fetch to Sentry", async () => {
      const captureException = await clearedCaptureException();
      const error = Object.assign(new Error("Bad Gateway"), { status: 502 });
      const octokit = makeOctokit(
        () => Promise.reject(error),
        () => Promise.resolve({ nodes: [], rateLimit: rl }),
      );
      mockGetClient.mockReturnValue(octokit);
      rebuildHotSets({
        ...emptyData,
        workflowRuns: [makeWorkflowRun({ id: 10, status: "in_progress", conclusion: null, repoFullName: "o/r" })],
      });

      await fetchHotData(sentryThreshold);

      expect(isSecondaryRateLimited("rest")).toBe(false);
      expect(captureException).toHaveBeenCalledWith(error, { tags: { source: "hot-poll-run-fetch" } });
    });

    it("still reports a 502 from a PR status fetch to Sentry", async () => {
      const captureException = await clearedCaptureException();
      const error = Object.assign(new Error("Bad Gateway"), { status: 502 });
      const octokit = makeOctokit(undefined, () => Promise.reject(error));
      mockGetClient.mockReturnValue(octokit);
      rebuildHotSets({
        ...emptyData,
        pullRequests: [makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_a" })],
      });

      await fetchHotData(sentryThreshold);

      expect(isSecondaryRateLimited("graphql")).toBe(false);
      expect(captureException).toHaveBeenCalledWith(error, { tags: { source: "hot-poll-pr-batch" } });
    });

    it("surfaces non-rate-limit errors when one PR status batch hits a secondary limit and a concurrent batch fails with 502", async () => {
      const error502 = Object.assign(new Error("Bad Gateway"), { status: 502 });
      let callCount = 0;
      const octokit = makeOctokit(undefined, async () => {
        callCount++;
        if (callCount === 1) throw makeSecondaryRateLimitError();
        throw error502;
      });
      mockGetClient.mockReturnValue(octokit);

      // 35 PRs split into 2 concurrent batches (HEAVY_BACKFILL_BATCH_SIZE = 20, concurrency = 2).
      const prs = Array.from({ length: 35 }, (_, i) =>
        makePullRequest({ id: i + 1, checkStatus: "running", enriched: true, nodeId: `PR_${i + 1}` }),
      );
      const statusRes = await fetchHotPRStatus(octokit as never, prs.map((p) => p.nodeId!));
      expect(statusRes.hadErrors).toBe(true);
      expect(statusRes.hadNonRateLimitErrors).toBe(true);

      resetSecondaryRateLimit();
      callCount = 0;
      rebuildHotSets({ ...emptyData, pullRequests: prs });
      const hotRes = await fetchHotData();
      expect(hotRes.hadErrors).toBe(true);
      expect(hotRes.rateLimitOnly).toBe(false);
    });
  });
});
