import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot } from "solid-js";
import { makePullRequest, makeWorkflowRun } from "../helpers/index";
import { recordSecondaryRateLimit, resetSecondaryRateLimit } from "../../src/app/lib/secondary-rate-limit";

// ── Mocks ─────────────────────────────────────────────────────────────────────

const mockGetClient = vi.fn();
vi.mock("../../src/app/services/github", () => ({
  getClient: () => mockGetClient(),
  fetchRateLimitDetails: vi.fn(() => Promise.resolve(null)),
  cachedRequest: vi.fn(),
  updateGraphqlRateLimit: vi.fn(),
  updateRateLimitFromHeaders: vi.fn(),
  onApiRequest: vi.fn(),
  initClientWatcher: vi.fn(),
}));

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

const mockFetchUserEvents = vi.fn();
const mockResetEventsState = vi.fn();
const mockParseRepoEvents = vi.fn();

vi.mock("../../src/app/services/events", () => ({
  fetchUserEvents: (...args: unknown[]) => mockFetchUserEvents(...args),
  parseRepoEvents: (...args: unknown[]) => mockParseRepoEvents(...args),
  resetEventsState: () => mockResetEventsState(),
}));

const mockFetchIssuesAndPullRequests = vi.fn();
const mockFetchWorkflowRuns = vi.fn();
const mockInvalidatePREnrichmentCacheForRepos = vi.fn();
vi.mock("../../src/app/services/api", () => ({
  fetchIssuesAndPullRequests: (...args: unknown[]) => mockFetchIssuesAndPullRequests(...args),
  fetchWorkflowRuns: (...args: unknown[]) => mockFetchWorkflowRuns(...args),
  fetchHotPRStatus: vi.fn(async () => ({ results: new Map(), hadErrors: false, hadNonRateLimitErrors: false })),
  fetchWorkflowRunById: vi.fn(async () => ({ id: 1, status: "completed", conclusion: "success", updatedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:05:00Z" })),
  pooledAllSettled: vi.fn(async (tasks: (() => Promise<unknown>)[]) => {
    const results = await Promise.allSettled(tasks.map((t) => t()));
    return results;
  }),
  resetEmptyActionRepos: vi.fn(),
  resetPREnrichmentCache: vi.fn(),
  invalidatePREnrichmentCacheForRepos: (...args: unknown[]) => mockInvalidatePREnrichmentCacheForRepos(...args),
  setPREnrichmentCacheRefreshInterval: vi.fn(),
}));

import { fetchHotPRStatus, fetchWorkflowRunById } from "../../src/app/services/api";

vi.mock("../../src/app/stores/config", () => ({
  config: {
    selectedRepos: [],
    maxWorkflowsPerRepo: 5,
    maxRunsPerWorkflow: 3,
    hotPollInterval: 30,
    trackedUsers: [],
    monitoredRepos: [],
    enableActions: true,
  },
}));

const mockIdentityEpoch = vi.fn(() => 0);
vi.mock("../../src/app/stores/auth", () => ({
  user: vi.fn(() => null),
  onAuthCleared: vi.fn(),
  identityEpoch: () => mockIdentityEpoch(),
}));

vi.mock("../../src/app/services/api-usage", () => ({
  checkAndResetIfExpired: vi.fn(),
}));

vi.mock("../../src/app/lib/sentry-facade", () => ({
  captureException: vi.fn(),
  reportBoundaryError: vi.fn(),
  installEarlyErrorCapture: vi.fn(),
  startSentryLoad: vi.fn(),
}));

const mockIsGitHubApiOutage = vi.fn().mockReturnValue(false);
vi.mock("../../src/app/services/github-status", () => ({
  fetchGitHubStatus: vi.fn().mockResolvedValue(undefined),
  isGitHubApiOutage: () => mockIsGitHubApiOutage(),
  getGitHubStatus: vi.fn().mockReturnValue(null),
}));

// Import AFTER mocks
import {
  resetPollState,
  fetchTargetedRepoData,
  fetchHotData,
  seedHotSetsFromTargeted,
  createEventsPollCoordinator,
  getHotPollGeneration,
  clearHotSets,
  rebuildHotSets,
  type DashboardData,
} from "../../src/app/services/poll";

// ── Helpers ───────────────────────────────────────────────────────────────────

const emptyData: DashboardData = {
  issues: [],
  pullRequests: [],
  workflowRuns: [],
  errors: [],
};

function makeOctokit() {
  return {
    request: vi.fn(() => Promise.resolve({ data: {}, headers: {} })),
    graphql: vi.fn(() => Promise.resolve({ nodes: [], rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-01-01T00:00:00Z" } })),
    hook: { before: vi.fn() },
  };
}

function makeRepoSummary(overrides: {
  repoFullName?: string;
  hasIssueActivity?: boolean;
  hasPRActivity?: boolean;
  hasWorkflowActivity?: boolean;
  latestEventAt?: string;
} = {}) {
  return {
    repoFullName: overrides.repoFullName ?? "owner/repo",
    eventTypes: new Set<string>(),
    hasIssueActivity: overrides.hasIssueActivity ?? false,
    hasPRActivity: overrides.hasPRActivity ?? false,
    hasWorkflowActivity: overrides.hasWorkflowActivity ?? false,
    latestEventAt: overrides.latestEventAt ?? "2026-01-01T00:00:00Z",
  };
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("fetchTargetedRepoData", () => {
  beforeEach(() => {
    resetPollState();
    vi.clearAllMocks();
    mockFetchIssuesAndPullRequests.mockResolvedValue({ issues: [], pullRequests: [], errors: [] });
    mockFetchWorkflowRuns.mockResolvedValue({ workflowRuns: [], errors: [] });
  });

  it("returns empty data when no octokit client", async () => {
    mockGetClient.mockReturnValue(null);
    const summaries = new Map([["owner/repo", makeRepoSummary()]]);

    const result = await fetchTargetedRepoData(summaries);

    expect(result.issues).toHaveLength(0);
    expect(result.pullRequests).toHaveLength(0);
    expect(mockFetchIssuesAndPullRequests).not.toHaveBeenCalled();
  });

  it("calls fetchIssuesAndPullRequests with target repos", async () => {
    mockGetClient.mockReturnValue(makeOctokit());
    const summaries = new Map([
      ["owner/repo-a", makeRepoSummary({ repoFullName: "owner/repo-a" })],
    ]);

    await fetchTargetedRepoData(summaries);

    expect(mockInvalidatePREnrichmentCacheForRepos).toHaveBeenCalledWith(["owner/repo-a"]);
    expect(mockFetchIssuesAndPullRequests).toHaveBeenCalledTimes(1);
    const calledRepos = mockFetchIssuesAndPullRequests.mock.calls[0][1] as Array<{ owner: string; name: string }>;
    expect(calledRepos).toContainEqual(expect.objectContaining({ owner: "owner", name: "repo-a" }));
  });

  it("forwards config.trackedUsers and config.monitoredRepos in the fetchIssuesAndPullRequests options", async () => {
    const octokit = makeOctokit();
    mockGetClient.mockReturnValue(octokit);
    const { config } = await import("../../src/app/stores/config");
    const trackedUsers = [
      { login: "renovate", avatarUrl: "https://github.com/renovate.png", name: "Renovate", type: "bot" as const },
    ];
    const monitoredRepos = [{ owner: "owner", name: "repo-a", fullName: "owner/repo-a" }];
    (config as { trackedUsers: unknown[]; monitoredRepos: unknown[] }).trackedUsers = trackedUsers;
    (config as { trackedUsers: unknown[]; monitoredRepos: unknown[] }).monitoredRepos = monitoredRepos;

    try {
      const summaries = new Map([
        ["owner/repo-a", makeRepoSummary({ repoFullName: "owner/repo-a" })],
      ]);

      await fetchTargetedRepoData(summaries);

      expect(mockFetchIssuesAndPullRequests).toHaveBeenCalledWith(
        octokit,
        [{ owner: "owner", name: "repo-a", fullName: "owner/repo-a" }],
        "",
        { trackedUsers, monitoredRepos },
      );
    } finally {
      (config as { trackedUsers: unknown[]; monitoredRepos: unknown[] }).trackedUsers = [];
      (config as { trackedUsers: unknown[]; monitoredRepos: unknown[] }).monitoredRepos = [];
    }
  });

  it("calls fetchWorkflowRuns only for repos with hasWorkflowActivity=true", async () => {
    mockGetClient.mockReturnValue(makeOctokit());
    const summaries = new Map([
      ["owner/repo-a", makeRepoSummary({ repoFullName: "owner/repo-a", hasWorkflowActivity: true })],
      ["owner/repo-b", makeRepoSummary({ repoFullName: "owner/repo-b", hasWorkflowActivity: false })],
    ]);

    await fetchTargetedRepoData(summaries);

    expect(mockFetchWorkflowRuns).toHaveBeenCalledTimes(1);
    const workflowRepos = mockFetchWorkflowRuns.mock.calls[0][1] as Array<{ owner: string; name: string }>;
    expect(workflowRepos).toHaveLength(1);
    expect(workflowRepos[0]).toMatchObject({ owner: "owner", name: "repo-a" });
  });

  it("skips fetchWorkflowRuns when no repos have hasWorkflowActivity", async () => {
    mockGetClient.mockReturnValue(makeOctokit());
    const summaries = new Map([
      ["owner/repo", makeRepoSummary({ hasWorkflowActivity: false })],
    ]);

    await fetchTargetedRepoData(summaries);

    expect(mockFetchWorkflowRuns).not.toHaveBeenCalled();
  });

  it("caps targeted repos at MAX_TARGETED_REPOS=10 and selects the 10 most recent by latestEventAt", async () => {
    mockGetClient.mockReturnValue(makeOctokit());

    const summaries = new Map<string, ReturnType<typeof makeRepoSummary>>();
    for (let i = 0; i < 12; i++) {
      const name = `owner/repo-${i}`;
      const ts = i < 2
        ? `2026-01-0${i + 1}T00:00:00Z`
        : `2026-02-${String(i).padStart(2, "0")}T00:00:00Z`;
      summaries.set(name.toLowerCase(), makeRepoSummary({ repoFullName: name, latestEventAt: ts }));
    }

    await fetchTargetedRepoData(summaries);

    const calledRepos = mockFetchIssuesAndPullRequests.mock.calls[0][1] as Array<{ owner: string; name: string }>;
    expect(calledRepos).toHaveLength(10);

    const calledNames = calledRepos.map((r) => r.name);
    expect(calledNames).not.toContain("repo-0");
    expect(calledNames).not.toContain("repo-1");
  });

  it("applies per-repo cooldown: skips repos targeted within TARGETED_COOLDOWN_MS", async () => {
    mockGetClient.mockReturnValue(makeOctokit());
    const summaries = new Map([
      ["owner/repo", makeRepoSummary({ repoFullName: "owner/repo" })],
    ]);

    // First call — repo is targeted
    await fetchTargetedRepoData(summaries);
    const firstCallRepos = mockFetchIssuesAndPullRequests.mock.calls[0][1] as unknown[];
    expect(firstCallRepos).toHaveLength(1);

    // Second immediate call — repo is on cooldown, should be skipped
    mockFetchIssuesAndPullRequests.mockClear();
    await fetchTargetedRepoData(summaries);

    // fetchTargetedRepoData returns early (entries.length === 0) without calling fetchIssuesAndPullRequests
    expect(mockFetchIssuesAndPullRequests).not.toHaveBeenCalled();
  });

  it("re-targets repo after TARGETED_COOLDOWN_MS has elapsed", async () => {
    vi.useFakeTimers();
    try {
      mockGetClient.mockReturnValue(makeOctokit());
      const summaries = new Map([
        ["owner/repo", makeRepoSummary({ repoFullName: "owner/repo" })],
      ]);

      await fetchTargetedRepoData(summaries);
      expect(mockFetchIssuesAndPullRequests).toHaveBeenCalledTimes(1);

      vi.setSystemTime(Date.now() + 120_001); // TARGETED_COOLDOWN_MS + 1ms
      mockFetchIssuesAndPullRequests.mockClear();

      await fetchTargetedRepoData(summaries);
      expect(mockFetchIssuesAndPullRequests).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── seedHotSetsFromTargeted ───────────────────────────────────────────────────

describe("seedHotSetsFromTargeted", () => {
  beforeEach(() => {
    resetPollState();
    mockGetClient.mockReturnValue(makeOctokit());
    vi.mocked(fetchHotPRStatus).mockClear();
    vi.mocked(fetchWorkflowRunById).mockClear();
  });

  it("adds enriched running-checkStatus PRs with nodeId to hot set", async () => {
    seedHotSetsFromTargeted({
      ...emptyData,
      pullRequests: [
        makePullRequest({ id: 1, checkStatus: "running", enriched: true, nodeId: "PR_a" }),
      ],
    });

    await fetchHotData();

    // fetchHotPRStatus should be called with the seeded node ID
    expect(fetchHotPRStatus).toHaveBeenCalledTimes(1);
    const calledNodeIds = vi.mocked(fetchHotPRStatus).mock.calls[0][1];
    expect(calledNodeIds).toContain("PR_a");
  });

  it("does NOT add PRs with checkStatus=null to hot set", async () => {
    seedHotSetsFromTargeted({
      ...emptyData,
      pullRequests: [
        makePullRequest({ id: 2, checkStatus: null, enriched: true, nodeId: "PR_b" }),
      ],
    });

    await fetchHotData();

    // No PRs in hot set — fetchHotPRStatus not called
    expect(fetchHotPRStatus).not.toHaveBeenCalled();
  });

  it("adds enriched PRs with checkStatus=null and checkStatusStale=true to hot set", async () => {
    seedHotSetsFromTargeted({
      ...emptyData,
      pullRequests: [
        makePullRequest({ id: 2, checkStatus: null, checkStatusStale: true, enriched: true, nodeId: "PR_stale" }),
      ],
    });

    await fetchHotData();

    expect(fetchHotPRStatus).toHaveBeenCalledTimes(1);
    const calledNodeIds = vi.mocked(fetchHotPRStatus).mock.calls[0][1];
    expect(calledNodeIds).toContain("PR_stale");
  });

  it("does NOT add PRs that are not enriched", async () => {
    seedHotSetsFromTargeted({
      ...emptyData,
      pullRequests: [
        makePullRequest({ id: 3, checkStatus: "running", enriched: false, nodeId: "PR_c" }),
      ],
    });

    await fetchHotData();

    expect(fetchHotPRStatus).not.toHaveBeenCalled();
  });

  it("does NOT remove existing hot items (additive only)", async () => {
    // Seed existing hot set via rebuildHotSets
    rebuildHotSets({
      ...emptyData,
      pullRequests: [
        makePullRequest({ id: 10, checkStatus: "running", enriched: true, nodeId: "PR_existing" }),
      ],
    });

    // seedHotSetsFromTargeted adds new PR without clearing the existing one
    seedHotSetsFromTargeted({
      ...emptyData,
      pullRequests: [
        makePullRequest({ id: 11, checkStatus: "running", enriched: true, nodeId: "PR_new" }),
      ],
    });

    await fetchHotData();

    expect(fetchHotPRStatus).toHaveBeenCalledTimes(1);
    const calledNodeIds = vi.mocked(fetchHotPRStatus).mock.calls[0][1];
    expect(calledNodeIds).toContain("PR_existing");
    expect(calledNodeIds).toContain("PR_new");
  });

  it("does NOT increment _hotPollGeneration", () => {
    const genBefore = getHotPollGeneration();

    seedHotSetsFromTargeted({
      ...emptyData,
      pullRequests: [
        makePullRequest({ id: 20, checkStatus: "running", enriched: true, nodeId: "PR_gen" }),
      ],
    });

    expect(getHotPollGeneration()).toBe(genBefore);
  });

  it("adds queued/in_progress workflow runs to hot set", async () => {
    seedHotSetsFromTargeted({
      ...emptyData,
      workflowRuns: [
        makeWorkflowRun({ id: 42, status: "in_progress", conclusion: null, repoFullName: "owner/repo" }),
        makeWorkflowRun({ id: 43, status: "queued", conclusion: null, repoFullName: "owner/repo" }),
      ],
    });

    await fetchHotData();

    // fetchWorkflowRunById called once per run via pooledAllSettled
    expect(fetchWorkflowRunById).toHaveBeenCalledTimes(2);
  });
});

// ── createEventsPollCoordinator ───────────────────────────────────────────────

describe("createEventsPollCoordinator", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetPollState();
    vi.clearAllMocks();
    mockGetClient.mockReturnValue(makeOctokit());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires first cycle immediately (delay=0)", async () => {
    mockFetchUserEvents.mockResolvedValue({ events: [], changed: false });

    let coordinator: { destroy: () => void };
    createRoot((dispose) => {
      coordinator = createEventsPollCoordinator(
        () => "testuser",
        () => new Set(["owner/repo"]),
        () => false,
        vi.fn(),
      );
      dispose();
    });

    // Trigger the immediate setTimeout(..., 0) then clean up
    vi.advanceTimersByTime(0);
    await flushPromises();
    coordinator!.destroy();

    expect(mockFetchUserEvents).toHaveBeenCalledTimes(1);
  });

  it("calls onTargetedData when events indicate changes in tracked repos", async () => {
    const event = {
      id: "100",
      type: "IssuesEvent",
      actor: { id: 1, login: "user" },
      repo: { id: 1, name: "owner/repo" },
      payload: {},
      created_at: "2026-01-01T00:00:00Z",
    };
    mockFetchUserEvents.mockResolvedValue({ events: [event], changed: true });
    mockParseRepoEvents.mockReturnValue(
      new Map([["owner/repo", makeRepoSummary({ repoFullName: "owner/repo" })]])
    );
    mockFetchIssuesAndPullRequests.mockResolvedValue({ issues: [], pullRequests: [], errors: [] });

    const onTargetedData = vi.fn();

    let coordinator: { destroy: () => void };
    createRoot((dispose) => {
      coordinator = createEventsPollCoordinator(
        () => "testuser",
        () => new Set(["owner/repo"]),
        () => false,
        onTargetedData,
      );
      dispose();
    });

    vi.advanceTimersByTime(0);
    await flushPromises();
    coordinator!.destroy();

    expect(onTargetedData).toHaveBeenCalledTimes(1);
    expect(onTargetedData).toHaveBeenCalledWith(
      expect.objectContaining({ issues: [], pullRequests: [], workflowRuns: [], errors: [] }),
      ["owner/repo"],
      0,
    );
  });

  it("does NOT call onTargetedData when changed=false", async () => {
    mockFetchUserEvents.mockResolvedValue({ events: [], changed: false });

    const onTargetedData = vi.fn();

    let coordinator: { destroy: () => void };
    createRoot((dispose) => {
      coordinator = createEventsPollCoordinator(
        () => "testuser",
        () => new Set(["owner/repo"]),
        () => false,
        onTargetedData,
      );
      dispose();
    });

    vi.advanceTimersByTime(0);
    await flushPromises();
    coordinator!.destroy();

    expect(onTargetedData).not.toHaveBeenCalled();
  });

  it("does NOT call parseRepoEvents when changed=true but events.length=0 (defense-in-depth)", async () => {
    // After the fetchUserEvents fix, changed=true with empty events can't occur in production.
    // This tests the coordinator's defensive || guard at poll.ts: if (!changed || events.length === 0).
    mockFetchUserEvents.mockResolvedValue({ events: [], changed: true });

    const onTargetedData = vi.fn();

    let coordinator: { destroy: () => void };
    createRoot((dispose) => {
      coordinator = createEventsPollCoordinator(
        () => "testuser",
        () => new Set(["owner/repo"]),
        () => false,
        onTargetedData,
      );
      dispose();
    });

    vi.advanceTimersByTime(0);
    await flushPromises();
    coordinator!.destroy();

    expect(mockFetchUserEvents).toHaveBeenCalledTimes(1);
    expect(mockParseRepoEvents).not.toHaveBeenCalled();
    expect(onTargetedData).not.toHaveBeenCalled();
  });

  it("does NOT call onTargetedData when parseRepoEvents returns empty map (untracked repos)", async () => {
    const event = {
      id: "300",
      type: "IssuesEvent",
      actor: { id: 1, login: "user" },
      repo: { id: 1, name: "other/untracked" },
      payload: {},
      created_at: "2026-01-01T00:00:00Z",
    };
    mockFetchUserEvents.mockResolvedValue({ events: [event], changed: true });
    mockParseRepoEvents.mockReturnValue(new Map());

    const onTargetedData = vi.fn();

    let coordinator: { destroy: () => void };
    createRoot((dispose) => {
      coordinator = createEventsPollCoordinator(
        () => "testuser",
        () => new Set(["owner/repo"]),
        () => false,
        onTargetedData,
      );
      dispose();
    });

    vi.advanceTimersByTime(0);
    await flushPromises();
    coordinator!.destroy();

    expect(mockFetchUserEvents).toHaveBeenCalledTimes(1);
    expect(mockParseRepoEvents).toHaveBeenCalledTimes(1);
    expect(onTargetedData).not.toHaveBeenCalled();
  });

  it("skips cycle when isFullRefreshing becomes true after fetchUserEvents resolves", async () => {
    const event = {
      id: "200",
      type: "IssuesEvent",
      actor: { id: 1, login: "user" },
      repo: { id: 1, name: "owner/repo" },
      payload: {},
      created_at: "2026-01-01T00:00:00Z",
    };
    mockFetchUserEvents.mockResolvedValue({ events: [event], changed: true });
    mockParseRepoEvents.mockReturnValue(
      new Map([["owner/repo", makeRepoSummary({ repoFullName: "owner/repo" })]])
    );

    const isFullRefreshing = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const onTargetedData = vi.fn();

    let coordinator: { destroy: () => void };
    createRoot((dispose) => {
      coordinator = createEventsPollCoordinator(
        () => "testuser",
        () => new Set(["owner/repo"]),
        isFullRefreshing,
        onTargetedData,
      );
      dispose();
    });

    vi.advanceTimersByTime(0);
    await flushPromises();
    coordinator!.destroy();

    expect(mockFetchUserEvents).toHaveBeenCalledTimes(1);
    expect(mockFetchIssuesAndPullRequests).not.toHaveBeenCalled();
    expect(onTargetedData).not.toHaveBeenCalled();
  });

  it("skips cycle when isFullRefreshing=true", async () => {
    mockFetchUserEvents.mockResolvedValue({ events: [], changed: false });

    let coordinator: { destroy: () => void };
    createRoot((dispose) => {
      coordinator = createEventsPollCoordinator(
        () => "testuser",
        () => new Set(["owner/repo"]),
        () => true, // full refresh in progress
        vi.fn(),
      );
      dispose();
    });

    vi.advanceTimersByTime(0);
    await flushPromises();
    coordinator!.destroy();

    // fetchUserEvents not called when isFullRefreshing=true
    expect(mockFetchUserEvents).not.toHaveBeenCalled();
  });

  it("skips cycle when username is empty", async () => {
    mockFetchUserEvents.mockResolvedValue({ events: [], changed: false });

    let coordinator: { destroy: () => void };
    createRoot((dispose) => {
      coordinator = createEventsPollCoordinator(
        () => "",
        () => new Set(["owner/repo"]),
        () => false,
        vi.fn(),
      );
      dispose();
    });

    vi.advanceTimersByTime(0);
    await flushPromises();
    coordinator!.destroy();

    expect(mockFetchUserEvents).not.toHaveBeenCalled();
  });

  it("skips cycle when no octokit client", async () => {
    mockGetClient.mockReturnValue(null);
    mockFetchUserEvents.mockResolvedValue({ events: [], changed: false });

    let coordinator: { destroy: () => void };
    createRoot((dispose) => {
      coordinator = createEventsPollCoordinator(
        () => "testuser",
        () => new Set(["owner/repo"]),
        () => false,
        vi.fn(),
      );
      dispose();
    });

    vi.advanceTimersByTime(0);
    await flushPromises();
    coordinator!.destroy();

    expect(mockFetchUserEvents).not.toHaveBeenCalled();
  });

  it("destroy before first cycle fires prevents any cycle from running", async () => {
    mockFetchUserEvents.mockResolvedValue({ events: [], changed: false });

    let coordinator: { destroy: () => void } | null = null;

    createRoot((dispose) => {
      coordinator = createEventsPollCoordinator(
        () => "testuser",
        () => new Set(["owner/repo"]),
        () => false,
        vi.fn(),
      );
      dispose();
    });

    coordinator!.destroy();

    vi.advanceTimersByTime(300_000);
    await flushPromises();

    expect(mockFetchUserEvents).not.toHaveBeenCalled();
  });

  it("destroy after initial cycle fires stops all subsequent cycles", async () => {
    mockFetchUserEvents.mockResolvedValue({ events: [], changed: false });

    let coordinator: { destroy: () => void } | null = null;

    createRoot((dispose) => {
      coordinator = createEventsPollCoordinator(
        () => "testuser",
        () => new Set(["owner/repo"]),
        () => false,
        vi.fn(),
      );
      dispose();
    });

    vi.advanceTimersByTime(0);
    await flushPromises();

    expect(mockFetchUserEvents).toHaveBeenCalledTimes(1);

    coordinator!.destroy();

    vi.advanceTimersByTime(300_000);
    await flushPromises();

    expect(mockFetchUserEvents).toHaveBeenCalledTimes(1);
  });

  it("applies exponential backoff after consecutive failures", async () => {
    mockFetchUserEvents.mockRejectedValue(new Error("API error"));

    let coordinator: { destroy: () => void };
    createRoot((dispose) => {
      coordinator = createEventsPollCoordinator(
        () => "testuser",
        () => new Set(["owner/repo"]),
        () => false,
        vi.fn(),
      );
      dispose();
    });

    // Trigger first cycle (delay=0)
    vi.advanceTimersByTime(0);
    await flushPromises();

    // After first error, backoff = 2^1 = 2x base interval (60s * 2 = 120s).
    // Advancing 60s should NOT trigger the next cycle yet.
    const callsAtBase = mockFetchUserEvents.mock.calls.length;
    vi.advanceTimersByTime(60_000);
    await flushPromises();

    expect(mockFetchUserEvents.mock.calls.length).toBe(callsAtBase);

    // Advancing the remaining 60s (total 120s) should trigger it
    vi.advanceTimersByTime(60_000);
    await flushPromises();

    expect(mockFetchUserEvents.mock.calls.length).toBeGreaterThan(callsAtBase);
    coordinator!.destroy();
  });

  it("resets backoff to base interval after a successful cycle following failures", async () => {
    // First cycle: error → consecutiveFailures = 1
    mockFetchUserEvents.mockRejectedValueOnce(new Error("API error"));
    // Second cycle: success → consecutiveFailures = 0, next schedule at base interval
    mockFetchUserEvents.mockResolvedValue({ events: [], changed: false });

    let coordinator: { destroy: () => void };
    createRoot((dispose) => {
      coordinator = createEventsPollCoordinator(
        () => "testuser",
        () => new Set(["owner/repo"]),
        () => false,
        vi.fn(),
      );
      dispose();
    });

    // First cycle (delay=0) — errors
    vi.advanceTimersByTime(0);
    await flushPromises();
    const callsAfterError = mockFetchUserEvents.mock.calls.length;
    expect(callsAfterError).toBe(1);

    // After error: backoff = 2^1 = 2x → next at 120s
    // Advance 120s to trigger the recovery cycle
    vi.advanceTimersByTime(120_000);
    await flushPromises();
    expect(mockFetchUserEvents.mock.calls.length).toBe(2);

    // After success: consecutiveFailures = 0, backoff = 2^0 = 1x → next at 60s
    const callsAfterRecovery = mockFetchUserEvents.mock.calls.length;
    vi.advanceTimersByTime(60_000);
    await flushPromises();

    // Should fire at base interval, not backed-off interval
    expect(mockFetchUserEvents.mock.calls.length).toBeGreaterThan(callsAfterRecovery);
    coordinator!.destroy();
  });

  it("discards targeted data when hot poll generation changes during fetchTargetedRepoData", async () => {
    const event = {
      id: "400",
      type: "IssuesEvent",
      actor: { id: 1, login: "user" },
      repo: { id: 1, name: "owner/repo" },
      payload: {},
      created_at: "2026-01-01T00:00:00Z",
    };
    mockFetchUserEvents.mockResolvedValue({ events: [event], changed: true });
    mockParseRepoEvents.mockReturnValue(
      new Map([["owner/repo", makeRepoSummary({ repoFullName: "owner/repo" })]])
    );
    // Simulate a full refresh completing during fetchTargetedRepoData:
    // rebuildHotSets increments _hotPollGeneration, so we call it inside
    // the mock to simulate concurrent full refresh
    mockFetchIssuesAndPullRequests.mockImplementation(async () => {
      rebuildHotSets(emptyData); // increments _hotPollGeneration
      return { issues: [], pullRequests: [], errors: [] };
    });

    const onTargetedData = vi.fn();

    let coordinator: { destroy: () => void };
    createRoot((dispose) => {
      coordinator = createEventsPollCoordinator(
        () => "testuser",
        () => new Set(["owner/repo"]),
        () => false,
        onTargetedData,
      );
      dispose();
    });

    vi.advanceTimersByTime(0);
    await flushPromises();
    coordinator!.destroy();

    // fetchTargetedRepoData ran (fetchIssuesAndPullRequests was called),
    // but generation changed during the fetch → targeted data discarded
    expect(mockFetchIssuesAndPullRequests).toHaveBeenCalled();
    expect(onTargetedData).not.toHaveBeenCalled();
  });

  it("fetchTargetedRepoData rethrows 401 and sets retryable: false on non-5xx errors", async () => {
    mockGetClient.mockReturnValue(makeOctokit());
    const makeSummaryMap = (repo: string) =>
      new Map([[repo, makeRepoSummary({ repoFullName: repo, hasWorkflowActivity: true })]]);

    // 1. 401 from fetchIssuesAndPullRequests rethrows
    mockFetchIssuesAndPullRequests.mockRejectedValueOnce(Object.assign(new Error("Bad credentials"), { status: 401 }));
    mockFetchWorkflowRuns.mockResolvedValueOnce({ workflowRuns: [], errors: [] });
    await expect(fetchTargetedRepoData(makeSummaryMap("owner/repo-1"))).rejects.toMatchObject({ status: 401 });

    // 2. 401 from fetchWorkflowRuns rethrows
    mockFetchIssuesAndPullRequests.mockResolvedValueOnce({ issues: [], pullRequests: [], errors: [] });
    mockFetchWorkflowRuns.mockRejectedValueOnce(Object.assign(new Error("Bad credentials"), { status: 401 }));
    await expect(fetchTargetedRepoData(makeSummaryMap("owner/repo-2"))).rejects.toMatchObject({ status: 401 });

    // 3. Non-5xx (403) sets retryable: false, 500 sets retryable: true
    mockFetchIssuesAndPullRequests.mockRejectedValueOnce(Object.assign(new Error("Forbidden"), { status: 403 }));
    mockFetchWorkflowRuns.mockRejectedValueOnce(Object.assign(new Error("Server Error"), { status: 500 }));
    const res = await fetchTargetedRepoData(makeSummaryMap("owner/repo-3"));
    expect(res.errors).toEqual([
      expect.objectContaining({ repo: "targeted-issues", statusCode: 403, retryable: false }),
      expect.objectContaining({ repo: "targeted-runs", statusCode: 500, retryable: true }),
    ]);
  });

  it("exits without rescheduling or warning spam when cycleEpoch !== identityEpoch() on 401", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockFetchUserEvents.mockImplementation(async () => {
      mockIdentityEpoch.mockImplementation(() => 1);
      throw Object.assign(new Error("Bad credentials"), { status: 401 });
    });

    let coordinator: { destroy: () => void };
    try {
      createRoot((dispose) => {
        coordinator = createEventsPollCoordinator(
          () => "testuser",
          () => new Set(["owner/repo"]),
          () => false,
          vi.fn(),
        );
        dispose();
      });

      vi.advanceTimersByTime(0);
      await flushPromises();
      expect(mockFetchUserEvents).toHaveBeenCalledTimes(1);
      expect(warnSpy).not.toHaveBeenCalled();

      // Advance well past any backoff interval — must not reschedule
      await vi.advanceTimersByTimeAsync(300_000);
      expect(mockFetchUserEvents).toHaveBeenCalledTimes(1);
      coordinator!.destroy();
    } finally {
      mockIdentityEpoch.mockImplementation(() => 0);
      warnSpy.mockRestore();
    }
  });

  it("logs templated warning without raw RequestError on same-epoch 401", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockFetchUserEvents.mockRejectedValueOnce(
      Object.assign(new Error("Raw secret token leak"), { status: 401 })
    );

    let coordinator: { destroy: () => void };
    try {
      createRoot((dispose) => {
        coordinator = createEventsPollCoordinator(
          () => "testuser",
          () => new Set(["owner/repo"]),
          () => false,
          vi.fn(),
        );
        dispose();
      });

      vi.advanceTimersByTime(0);
      await flushPromises();
      expect(warnSpy).toHaveBeenCalledWith("[events-poll] GitHub authentication check failed temporarily");
      expect(warnSpy).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining("Raw secret"));
      coordinator!.destroy();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("pauses fetchUserEvents and fetchTargetedRepoData across 3+ ticks at constant 60s interval during API outage and resumes when false", async () => {
    mockIsGitHubApiOutage.mockReturnValue(true);
    mockFetchUserEvents.mockResolvedValue({ events: [], changed: false });

    let coordinator: { destroy: () => void };
    try {
      createRoot((dispose) => {
        coordinator = createEventsPollCoordinator(
          () => "testuser",
          () => new Set(["owner/repo"]),
          () => false,
          vi.fn(),
        );
        dispose();
      });

      // Initial tick + 3 subsequent 60s ticks while outage is active
      vi.advanceTimersByTime(0);
      await flushPromises();
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockFetchUserEvents).not.toHaveBeenCalled();
      expect(mockFetchIssuesAndPullRequests).not.toHaveBeenCalled();

      // Outage clears -> next 60s tick resumes immediately (no backoff)
      mockIsGitHubApiOutage.mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockFetchUserEvents).toHaveBeenCalledTimes(1);

      coordinator!.destroy();
    } finally {
      mockIsGitHubApiOutage.mockReturnValue(false);
    }
  });

  it("skips fetchTargetedRepoData when isGitHubApiOutage flips true mid-cycle between fetchUserEvents and fetchTargetedRepoData", async () => {
    const event = {
      id: "401",
      type: "IssuesEvent",
      actor: { id: 1, login: "user" },
      repo: { id: 1, name: "owner/repo" },
      payload: {},
      created_at: "2026-01-01T00:00:00Z",
    };
    mockIsGitHubApiOutage.mockReturnValue(false);
    mockFetchUserEvents.mockImplementation(async () => {
      mockIsGitHubApiOutage.mockReturnValue(true);
      return { events: [event], changed: true };
    });
    mockParseRepoEvents.mockReturnValue(
      new Map([["owner/repo", makeRepoSummary({ repoFullName: "owner/repo" })]]),
    );
    const onTargetedData = vi.fn();

    let coordinator: { destroy: () => void };
    try {
      createRoot((dispose) => {
        coordinator = createEventsPollCoordinator(
          () => "testuser",
          () => new Set(["owner/repo"]),
          () => false,
          onTargetedData,
        );
        dispose();
      });

      vi.advanceTimersByTime(0);
      await flushPromises();
      expect(mockFetchUserEvents).toHaveBeenCalledTimes(1);
      expect(mockFetchIssuesAndPullRequests).not.toHaveBeenCalled();
      expect(onTargetedData).not.toHaveBeenCalled();

      coordinator!.destroy();
    } finally {
      mockIsGitHubApiOutage.mockReturnValue(false);
    }
  });

  it("skips backoff inflation and console.warn on 401 while isGitHubApiOutage is true and reschedules at 60s", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockIsGitHubApiOutage.mockReturnValueOnce(false).mockReturnValue(true);
    mockFetchUserEvents.mockRejectedValueOnce(Object.assign(new Error("Bad credentials"), { status: 401 }));
    mockFetchUserEvents.mockResolvedValue({ events: [], changed: false });

    let coordinator: { destroy: () => void };
    try {
      createRoot((dispose) => {
        coordinator = createEventsPollCoordinator(
          () => "testuser",
          () => new Set(["owner/repo"]),
          () => false,
          vi.fn(),
        );
        dispose();
      });

      vi.advanceTimersByTime(0);
      await flushPromises();
      expect(mockFetchUserEvents).toHaveBeenCalledTimes(1);
      expect(warnSpy).not.toHaveBeenCalled();

      // Outage clears, next tick must fire at base 60s (no 2x backoff from the 401)
      mockIsGitHubApiOutage.mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockFetchUserEvents).toHaveBeenCalledTimes(2);

      coordinator!.destroy();
    } finally {
      mockIsGitHubApiOutage.mockReturnValue(false);
      warnSpy.mockRestore();
    }
  });

  it("skips events-poll ticks during a REST secondary rate limit cooldown and resumes once cleared", async () => {
    mockFetchUserEvents.mockResolvedValue({ events: [], changed: false });
    recordSecondaryRateLimit("rest", 60);

    try {
      let coordinator: { destroy: () => void };
      createRoot((dispose) => {
        coordinator = createEventsPollCoordinator(
          () => "testuser",
          () => new Set(["owner/repo"]),
          () => false,
          vi.fn(),
        );
        dispose();
      });

      vi.advanceTimersByTime(0);
      await flushPromises();
      expect(mockFetchUserEvents).not.toHaveBeenCalled();

      resetSecondaryRateLimit();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockFetchUserEvents).toHaveBeenCalledTimes(1);

      coordinator!.destroy();
    } finally {
      resetSecondaryRateLimit();
    }
  });

  it("pauses the events feed during a GraphQL-only cooldown so new events aren't consumed without a targeted refresh", async () => {
    mockFetchUserEvents.mockResolvedValue({ events: [], changed: false });
    recordSecondaryRateLimit("graphql", 60);

    try {
      let coordinator: { destroy: () => void };
      createRoot((dispose) => {
        coordinator = createEventsPollCoordinator(
          () => "testuser",
          () => new Set(["owner/repo"]),
          () => false,
          vi.fn(),
        );
        dispose();
      });

      vi.advanceTimersByTime(0);
      await flushPromises();
      expect(mockFetchUserEvents).not.toHaveBeenCalled();

      resetSecondaryRateLimit();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockFetchUserEvents).toHaveBeenCalledTimes(1);

      coordinator!.destroy();
    } finally {
      resetSecondaryRateLimit();
    }
  });

  it("skips targeted refresh when secondary rate limit triggers while fetchUserEvents is in flight", async () => {
    const event = {
      id: "300",
      type: "IssuesEvent",
      actor: { id: 1, login: "user" },
      repo: { id: 1, name: "owner/repo" },
      payload: {},
      created_at: "2026-01-01T00:00:00Z",
    };
    mockFetchUserEvents.mockImplementation(async () => {
      // A GraphQL cooldown alone still blocks the targeted (GraphQL search) refresh.
      recordSecondaryRateLimit("graphql", 60);
      return { events: [event], changed: true };
    });
    mockParseRepoEvents.mockReturnValue(
      new Map([["owner/repo", makeRepoSummary({ repoFullName: "owner/repo" })]]),
    );
    const onTargetedData = vi.fn();

    try {
      let coordinator: { destroy: () => void };
      createRoot((dispose) => {
        coordinator = createEventsPollCoordinator(
          () => "testuser",
          () => new Set(["owner/repo"]),
          () => false,
          onTargetedData,
        );
        dispose();
      });

      vi.advanceTimersByTime(0);
      await flushPromises();
      coordinator!.destroy();

      expect(mockFetchUserEvents).toHaveBeenCalledTimes(1);
      expect(mockFetchIssuesAndPullRequests).not.toHaveBeenCalled();
      expect(onTargetedData).not.toHaveBeenCalled();
    } finally {
      resetSecondaryRateLimit();
    }
  });

  it("skips targeted refresh when a REST secondary rate limit triggers while fetchUserEvents is in flight", async () => {
    const event = {
      id: "301",
      type: "IssuesEvent",
      actor: { id: 1, login: "user" },
      repo: { id: 1, name: "owner/repo" },
      payload: {},
      created_at: "2026-01-01T00:00:00Z",
    };
    mockFetchUserEvents.mockImplementation(async () => {
      // The events feed itself is REST, so a REST cooldown tripping mid-fetch also blocks the refresh.
      recordSecondaryRateLimit("rest", 60);
      return { events: [event], changed: true };
    });
    mockParseRepoEvents.mockReturnValue(
      new Map([["owner/repo", makeRepoSummary({ repoFullName: "owner/repo" })]]),
    );
    const onTargetedData = vi.fn();

    try {
      let coordinator: { destroy: () => void };
      createRoot((dispose) => {
        coordinator = createEventsPollCoordinator(
          () => "testuser",
          () => new Set(["owner/repo"]),
          () => false,
          onTargetedData,
        );
        dispose();
      });

      vi.advanceTimersByTime(0);
      await flushPromises();
      coordinator!.destroy();

      expect(mockFetchUserEvents).toHaveBeenCalledTimes(1);
      expect(mockFetchIssuesAndPullRequests).not.toHaveBeenCalled();
      expect(onTargetedData).not.toHaveBeenCalled();
    } finally {
      resetSecondaryRateLimit();
    }
  });

  it("replays pending repo summaries after an in-flight cooldown clears even when no newer events arrive", async () => {
    const eventA = {
      id: "400",
      type: "IssuesEvent",
      actor: { id: 1, login: "user" },
      repo: { id: 1, name: "owner/repo" },
      payload: {},
      created_at: "2026-01-01T00:00:00Z",
    };
    const eventB = {
      id: "401",
      type: "IssuesEvent",
      actor: { id: 1, login: "user" },
      repo: { id: 2, name: "owner/dropped" },
      payload: {},
      created_at: "2026-01-01T00:00:01Z",
    };
    let trackedRepos = new Set(["owner/repo", "owner/dropped"]);
    mockFetchUserEvents
      .mockImplementationOnce(async () => {
        recordSecondaryRateLimit("graphql", 30);
        return { events: [eventA, eventB], changed: true };
      })
      .mockResolvedValue({ events: [], changed: false });
    mockParseRepoEvents.mockReturnValue(
      new Map([
        ["owner/repo", makeRepoSummary({ repoFullName: "owner/repo" })],
        ["owner/dropped", makeRepoSummary({ repoFullName: "owner/dropped" })],
      ]),
    );
    mockFetchIssuesAndPullRequests.mockResolvedValue({ issues: [], pullRequests: [], errors: [] });
    const onTargetedData = vi.fn();

    try {
      let coordinator: { destroy: () => void };
      createRoot((dispose) => {
        coordinator = createEventsPollCoordinator(
          () => "testuser",
          () => trackedRepos,
          () => false,
          onTargetedData,
        );
        dispose();
      });

      // Cycle 1: events arrive while GraphQL cooldown trips mid-fetch — deferred, not lost.
      vi.advanceTimersByTime(0);
      await flushPromises();
      expect(mockFetchIssuesAndPullRequests).not.toHaveBeenCalled();
      expect(onTargetedData).not.toHaveBeenCalled();

      // Untrack owner/dropped while cooling down; next cycle after cooldown ends replays only owner/repo.
      trackedRepos = new Set(["owner/repo"]);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(mockFetchUserEvents).toHaveBeenCalledTimes(2);
      expect(mockFetchIssuesAndPullRequests).toHaveBeenCalledTimes(1);
      expect(onTargetedData).toHaveBeenCalledWith(expect.anything(), ["owner/repo"], expect.any(Number));

      // Subsequent empty cycle does not replay again.
      mockFetchIssuesAndPullRequests.mockClear();
      onTargetedData.mockClear();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockFetchIssuesAndPullRequests).not.toHaveBeenCalled();
      expect(onTargetedData).not.toHaveBeenCalled();

      coordinator!.destroy();
    } finally {
      resetSecondaryRateLimit();
    }
  });

  describe("shouldPauseWhenHidden", () => {
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");

    function setVisibility(state: "visible" | "hidden") {
      Object.defineProperty(document, "visibilityState", {
        value: state,
        writable: true,
        configurable: true,
      });
    }

    afterEach(() => {
      if (originalVisibility) {
        Object.defineProperty(document, "visibilityState", originalVisibility);
      } else {
        setVisibility("visible");
      }
    });

    it("pauses events requests in hidden follower tabs and resumes when visible or eligible", async () => {
      setVisibility("hidden");
      mockFetchUserEvents.mockResolvedValue({ events: [], changed: false });
      let shouldPause = true;

      let coordinator: { destroy: () => void };
      createRoot((dispose) => {
        coordinator = createEventsPollCoordinator(
          () => "testuser",
          () => new Set(["owner/repo"]),
          () => false,
          vi.fn(),
          { shouldPauseWhenHidden: () => shouldPause },
        );
        dispose();
      });

      vi.advanceTimersByTime(0);
      await flushPromises();
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockFetchUserEvents).not.toHaveBeenCalled();

      // Becoming eligible (e.g. promoted to leader) resumes polling on next tick
      shouldPause = false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockFetchUserEvents).toHaveBeenCalledTimes(1);

      coordinator!.destroy();
    });

    it("continues polling in hidden eligible leader tabs", async () => {
      setVisibility("hidden");
      mockFetchUserEvents.mockResolvedValue({ events: [], changed: false });

      let coordinator: { destroy: () => void };
      createRoot((dispose) => {
        coordinator = createEventsPollCoordinator(
          () => "testuser",
          () => new Set(["owner/repo"]),
          () => false,
          vi.fn(),
          { shouldPauseWhenHidden: () => false },
        );
        dispose();
      });

      vi.advanceTimersByTime(0);
      await flushPromises();
      expect(mockFetchUserEvents).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockFetchUserEvents).toHaveBeenCalledTimes(2);

      coordinator!.destroy();
    });

    it("does not pause visible tabs even when shouldPauseWhenHidden returns true", async () => {
      setVisibility("visible");
      mockFetchUserEvents.mockResolvedValue({ events: [], changed: false });

      let coordinator: { destroy: () => void };
      createRoot((dispose) => {
        coordinator = createEventsPollCoordinator(
          () => "testuser",
          () => new Set(["owner/repo"]),
          () => false,
          vi.fn(),
          { shouldPauseWhenHidden: () => true },
        );
        dispose();
      });

      vi.advanceTimersByTime(0);
      await flushPromises();
      expect(mockFetchUserEvents).toHaveBeenCalledTimes(1);

      coordinator!.destroy();
    });
  });
});

// ── Config-change effects ─────────────────────────────────────────────────────

describe("config-change effects (QA-007)", () => {
  // These effects are registered at module load via createRoot in poll.ts.
  // We test them by checking resetEventsState is called when config signals change.
  // Because the config mock is a plain object (not reactive), we test the
  // resetEventsState integration via resetPollState() which calls it directly.

  it("resetPollState calls resetEventsState (integration: resetEventsState is part of full reset)", () => {
    // resetPollState is what gets called on auth clear, and it internally calls resetEventsState.
    // Verify the module wiring is correct by checking resetPollState resets module state.
    resetPollState();

    // After resetPollState, the generation is 0 (resetEventsState clears ETag/lastEventId)
    expect(getHotPollGeneration()).toBe(0);
    expect(mockResetEventsState).toHaveBeenCalled();
  });

  it("clearHotSets does NOT increment generation (different from rebuildHotSets)", () => {
    rebuildHotSets(emptyData);
    expect(getHotPollGeneration()).toBe(1);

    clearHotSets();
    // clearHotSets clears sets but does not touch generation
    expect(getHotPollGeneration()).toBe(1);
  });
});
