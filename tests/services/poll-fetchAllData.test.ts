import "fake-indexeddb/auto";
import { describe, it, expect, vi, afterEach } from "vitest";

// ── Module mocks ──────────────────────────────────────────────────────────────

// Mock github client — factory must not reference hoisted consts
vi.mock("../../src/app/services/github", () => ({
  getClient: vi.fn(),
  onApiRequest: vi.fn(),
}));

// Mock config store
vi.mock("../../src/app/stores/config", () => ({
  config: {
    selectedRepos: [{ owner: "octocat", name: "Hello-World", fullName: "octocat/Hello-World" }],
    maxWorkflowsPerRepo: 5,
    maxRunsPerWorkflow: 3,
    enableActions: true,
  },
}));

// Mock auth store — onAuthCleared is called at poll.ts module scope
vi.mock("../../src/app/stores/auth", () => ({
  user: vi.fn(() => ({ login: "octocat", avatar_url: "https://github.com/images/error/octocat_happy.gif", name: "Octocat" })),
  onAuthCleared: vi.fn(),
  identityEpoch: vi.fn(() => 0),
}));

// Mock the fetch functions (combined issues+PRs and workflow runs)
vi.mock("../../src/app/services/api", () => ({
  fetchIssuesAndPullRequests: vi.fn(),
  fetchWorkflowRuns: vi.fn(),
  resetEmptyActionRepos: vi.fn(),
  resetPREnrichmentCache: vi.fn(),
  invalidatePREnrichmentCacheForRepos: vi.fn(),
  setPREnrichmentCacheRefreshInterval: vi.fn(),
  isUnauthorizedError: (err: unknown) => {
    if (typeof err !== "object" || err === null) return false;
    const e = err as { status?: unknown; response?: { status?: unknown } };
    return e.status === 401 || e.response?.status === 401;
  },
}));

// Mock notifications
vi.mock("../../src/app/lib/notifications", () => ({
  detectNewItems: vi.fn(() => []),
  dispatchNotifications: vi.fn(),
  _resetNotificationState: vi.fn(),
}));

// Mock errors store
vi.mock("../../src/app/lib/errors", () => ({
  pushError: vi.fn(),
  pushNotification: vi.fn(),
  clearErrors: vi.fn(),
  clearNotifications: vi.fn(),
  getErrors: vi.fn(() => []),
  getNotifications: vi.fn(() => []),
  dismissNotificationBySource: vi.fn(),
  startCycleTracking: vi.fn(),
  endCycleTracking: vi.fn(() => new Set()),
  resetNotificationState: vi.fn(),
  addMutedSource: vi.fn(),
  removeMutedSource: vi.fn(),
  isMuted: vi.fn(() => false),
  clearMutedSources: vi.fn(),
  onNotificationDismissed: vi.fn(() => vi.fn()),
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

const emptyIssuesAndPrsResult = { issues: [], pullRequests: [], errors: [] };
const emptyRunResult = { workflowRuns: [], errors: [] };

function makeMockOctokit() {
  return {
    request: vi.fn(),
    graphql: vi.fn(),
    paginate: { iterator: vi.fn() },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

// ── qa-1: fetchAllData returns data ──────────────────────────────────────────

describe("fetchAllData — first call", () => {

  it("returns data from all fetches", async () => {
    vi.resetModules();

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests, fetchWorkflowRuns } = await import("../../src/app/services/api");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);
    vi.mocked(fetchIssuesAndPullRequests).mockResolvedValue(emptyIssuesAndPrsResult);
    vi.mocked(fetchWorkflowRuns).mockResolvedValue(emptyRunResult);


    const { fetchAllData } = await import("../../src/app/services/poll");

    const result = await fetchAllData();

    expect(result.issues).toEqual([]);
    expect(result.pullRequests).toEqual([]);
    expect(result.workflowRuns).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it("calls both fetch functions when enableActions is true", async () => {
    vi.resetModules();

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests, fetchWorkflowRuns } = await import("../../src/app/services/api");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);
    vi.mocked(fetchIssuesAndPullRequests).mockResolvedValue(emptyIssuesAndPrsResult);
    vi.mocked(fetchWorkflowRuns).mockResolvedValue(emptyRunResult);

    const { fetchAllData } = await import("../../src/app/services/poll");

    await fetchAllData();

    expect(fetchIssuesAndPullRequests).toHaveBeenCalledOnce();
    expect(fetchWorkflowRuns).toHaveBeenCalledOnce();

    // Second call — both still run
    vi.mocked(fetchIssuesAndPullRequests).mockClear();
    vi.mocked(fetchWorkflowRuns).mockClear();
    await fetchAllData();
    expect(fetchIssuesAndPullRequests).toHaveBeenCalledOnce();
    expect(fetchWorkflowRuns).toHaveBeenCalledOnce();
  });

  it("uses correct arguments: repo list, userLogin from user(), and config maxWorkflows/maxRuns", async () => {
    vi.resetModules();

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests, fetchWorkflowRuns } = await import("../../src/app/services/api");
    const { config } = await import("../../src/app/stores/config");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);
    vi.mocked(fetchIssuesAndPullRequests).mockResolvedValue(emptyIssuesAndPrsResult);
    vi.mocked(fetchWorkflowRuns).mockResolvedValue(emptyRunResult);


    const { fetchAllData } = await import("../../src/app/services/poll");

    await fetchAllData();

    expect(fetchIssuesAndPullRequests).toHaveBeenCalledWith(mockOctokit, config.selectedRepos, "octocat", {
      onLightData: undefined,
      trackedUsers: [],
      monitoredRepos: [],
      force: false,
    });
    expect(fetchWorkflowRuns).toHaveBeenCalledWith(
      mockOctokit,
      config.selectedRepos,
      config.maxWorkflowsPerRepo,
      config.maxRunsPerWorkflow
    );
  });
});


// ── All fetches fail — errors aggregated ─────────────────────────────────────

describe("fetchAllData — secondary rate limit interruption flag", () => {
  async function setup() {
    vi.resetModules();
    const { getClient } = await import("../../src/app/services/github");
    const api = await import("../../src/app/services/api");
    const rl = await import("../../src/app/lib/secondary-rate-limit");
    vi.mocked(getClient).mockReturnValue(makeMockOctokit() as unknown as ReturnType<typeof getClient>);
    vi.mocked(api.fetchIssuesAndPullRequests).mockResolvedValue(emptyIssuesAndPrsResult);
    vi.mocked(api.fetchWorkflowRuns).mockResolvedValue(emptyRunResult);
    const { fetchAllData } = await import("../../src/app/services/poll");
    return { api, rl, fetchAllData };
  }

  it("omits the flag on a clean fetch", async () => {
    const { fetchAllData } = await setup();
    const result = await fetchAllData();
    expect(result.rateLimitInterrupted).toBeUndefined();
  });

  it("passes through resultsTruncated only when the issue/PR search was truncated", async () => {
    const { api, fetchAllData } = await setup();
    expect((await fetchAllData()).resultsTruncated).toBeUndefined();

    vi.mocked(api.fetchIssuesAndPullRequests).mockResolvedValue({ ...emptyIssuesAndPrsResult, resultsTruncated: true });
    expect((await fetchAllData()).resultsTruncated).toBe(true);
  });

  it("flags only GraphQL when a GraphQL secondary limit trips during the fetch", async () => {
    const { api, rl, fetchAllData } = await setup();
    vi.mocked(api.fetchIssuesAndPullRequests).mockImplementation(async () => {
      rl.recordSecondaryRateLimit("graphql", 60);
      return emptyIssuesAndPrsResult;
    });

    const result = await fetchAllData();

    expect(result.rateLimitInterrupted).toEqual({ graphql: true, rest: false });
  });

  it("flags REST when a REST cooldown was already active at the start of the fetch", async () => {
    const { rl, fetchAllData } = await setup();
    rl.recordSecondaryRateLimit("rest", 60);

    const result = await fetchAllData();

    expect(result.rateLimitInterrupted).toEqual({ graphql: false, rest: true });
  });

  it("flags only REST when a REST secondary limit trips inside the workflow run fetch", async () => {
    const { api, rl, fetchAllData } = await setup();
    vi.mocked(api.fetchWorkflowRuns).mockImplementation(async () => {
      rl.recordSecondaryRateLimit("rest", 60);
      return emptyRunResult;
    });

    const result = await fetchAllData();

    expect(result.rateLimitInterrupted).toEqual({ graphql: false, rest: true });
  });

  it("omits the REST flag when a REST cooldown is active but enableActions is false", async () => {
    vi.resetModules();
    vi.doMock("../../src/app/stores/config", () => ({
      config: {
        selectedRepos: [{ owner: "octocat", name: "Hello-World", fullName: "octocat/Hello-World" }],
        upstreamRepos: [],
        trackedUsers: [],
        maxWorkflowsPerRepo: 5,
        maxRunsPerWorkflow: 3,
        enableActions: false,
      },
    }));

    try {
      const { getClient } = await import("../../src/app/services/github");
      const api = await import("../../src/app/services/api");
      const rl = await import("../../src/app/lib/secondary-rate-limit");
      vi.mocked(getClient).mockReturnValue(makeMockOctokit() as unknown as ReturnType<typeof getClient>);
      vi.mocked(api.fetchIssuesAndPullRequests).mockResolvedValue(emptyIssuesAndPrsResult);
      const { fetchAllData } = await import("../../src/app/services/poll");
      rl.recordSecondaryRateLimit("rest", 60);

      const result = await fetchAllData();

      expect(api.fetchWorkflowRuns).not.toHaveBeenCalled();
      // Actions are disabled, so REST isn't part of this fetch and can't have been interrupted.
      expect(result.rateLimitInterrupted).toBeUndefined();
    } finally {
      // Restore the file-level config so later suites see the default (Actions enabled).
      vi.doMock("../../src/app/stores/config", () => ({
        config: {
          selectedRepos: [{ owner: "octocat", name: "Hello-World", fullName: "octocat/Hello-World" }],
          maxWorkflowsPerRepo: 5,
          maxRunsPerWorkflow: 3,
          enableActions: true,
        },
      }));
    }
  });
});

describe("fetchAllData — all fetches fail", () => {
  it("aggregates top-level errors when all fetches reject", async () => {
    vi.resetModules();

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests, fetchWorkflowRuns } = await import("../../src/app/services/api");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);

    vi.mocked(fetchIssuesAndPullRequests).mockRejectedValue(Object.assign(new Error("Issues+PRs failed"), { status: 500 }));
    vi.mocked(fetchWorkflowRuns).mockRejectedValue(Object.assign(new Error("Runs failed"), { status: 500 }));

    const topLevelErrors = [
      { repo: "issues-and-prs", statusCode: 500, message: "Issues+PRs failed", retryable: true },
      { repo: "workflow-runs", statusCode: 500, message: "Runs failed", retryable: true },
    ];
    const { fetchAllData } = await import("../../src/app/services/poll");

    const result = await fetchAllData();

    expect(result.errors).toEqual(topLevelErrors);
    expect(result.issues).toEqual([]);
    expect(result.pullRequests).toEqual([]);
    expect(result.workflowRuns).toEqual([]);
  });

  it("fetches are still attempted on subsequent calls even after all fail", async () => {
    vi.resetModules();

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests, fetchWorkflowRuns } = await import("../../src/app/services/api");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);

    vi.mocked(fetchIssuesAndPullRequests).mockRejectedValue(new Error("fail"));
    vi.mocked(fetchWorkflowRuns).mockRejectedValue(new Error("fail"));

    const { fetchAllData } = await import("../../src/app/services/poll");

    await fetchAllData();

    // Second call — fetches run again (no gate to suppress them)
    vi.mocked(fetchIssuesAndPullRequests).mockClear();
    vi.mocked(fetchWorkflowRuns).mockClear();
    vi.mocked(fetchIssuesAndPullRequests).mockRejectedValue(new Error("fail"));
    vi.mocked(fetchWorkflowRuns).mockRejectedValue(new Error("fail"));

    await fetchAllData();

    expect(fetchIssuesAndPullRequests).toHaveBeenCalled();
    expect(fetchWorkflowRuns).toHaveBeenCalled();
  });
});

// ── qa-1: Partial success returns data from successful fetches ────────────────

describe("fetchAllData — partial success", () => {
  it("returns data from successful fetches and errors from failed ones", async () => {
    vi.resetModules();

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests, fetchWorkflowRuns } = await import("../../src/app/services/api");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);

    const issues = [{
      id: 1, number: 1, title: "Issue 1", state: "OPEN" as const,
      htmlUrl: "https://github.com/o/r/issues/1",
      createdAt: "2024-01-01T00:00:00Z", updatedAt: "2024-01-01T00:00:00Z",
      userLogin: "octocat", userAvatarUrl: "", labels: [], assigneeLogins: [],
      repoFullName: "o/r", comments: 0,
    }];
    vi.mocked(fetchIssuesAndPullRequests).mockResolvedValue({ issues, pullRequests: [], errors: [] });
    vi.mocked(fetchWorkflowRuns).mockRejectedValue(Object.assign(new Error("Runs failed"), { status: 503 }));
    const { fetchAllData } = await import("../../src/app/services/poll");

    const result = await fetchAllData();

    expect(result.issues).toEqual(issues);
    expect(result.pullRequests).toEqual([]);
    expect(result.workflowRuns).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].repo).toBe("workflow-runs");
  });
});

// ── qa-1: Returns empty data when no client available ────────────────────────

describe("fetchAllData — no client", () => {
  it("returns empty data when getClient returns null", async () => {
    vi.resetModules();

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests } = await import("../../src/app/services/api");
    vi.mocked(getClient).mockReturnValue(null);

    const { fetchAllData } = await import("../../src/app/services/poll");

    const result = await fetchAllData();

    expect(result.issues).toEqual([]);
    expect(result.pullRequests).toEqual([]);
    expect(result.workflowRuns).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(fetchIssuesAndPullRequests).not.toHaveBeenCalled();
  });
});


// ── Upstream repos + tracked users integration ────────────────────────────────

describe("fetchAllData — upstream repos and tracked users", () => {

  it("passes combined (selectedRepos + upstreamRepos) deduplicated to fetchIssuesAndPullRequests", async () => {
    vi.resetModules();

    // Override config mock to include upstreamRepos
    vi.doMock("../../src/app/stores/config", () => ({
      config: {
        selectedRepos: [{ owner: "octocat", name: "Hello-World", fullName: "octocat/Hello-World" }],
        upstreamRepos: [
          { owner: "other-org", name: "upstream-repo", fullName: "other-org/upstream-repo" },
          // Duplicate of selectedRepos — should be filtered out
          { owner: "octocat", name: "Hello-World", fullName: "octocat/Hello-World" },
        ],
        trackedUsers: [],
        maxWorkflowsPerRepo: 5,
        maxRunsPerWorkflow: 3,
        enableActions: true,
      },
    }));

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests, fetchWorkflowRuns } = await import("../../src/app/services/api");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);
    vi.mocked(fetchIssuesAndPullRequests).mockResolvedValue(emptyIssuesAndPrsResult);
    vi.mocked(fetchWorkflowRuns).mockResolvedValue(emptyRunResult);

    const { fetchAllData } = await import("../../src/app/services/poll");
    await fetchAllData();

    // Should be called with combined repos (2, not 3 — duplicate removed)
    const callArgs = vi.mocked(fetchIssuesAndPullRequests).mock.calls[0];
    const passedRepos = callArgs[1] as Array<{ fullName: string }>;
    expect(passedRepos).toHaveLength(2);
    expect(passedRepos.map((r) => r.fullName)).toContain("octocat/Hello-World");
    expect(passedRepos.map((r) => r.fullName)).toContain("other-org/upstream-repo");
  });

  it("passes only selectedRepos to fetchWorkflowRuns (upstream repos excluded)", async () => {
    vi.resetModules();

    vi.doMock("../../src/app/stores/config", () => ({
      config: {
        selectedRepos: [{ owner: "octocat", name: "Hello-World", fullName: "octocat/Hello-World" }],
        upstreamRepos: [{ owner: "other-org", name: "upstream-repo", fullName: "other-org/upstream-repo" }],
        trackedUsers: [],
        maxWorkflowsPerRepo: 5,
        maxRunsPerWorkflow: 3,
        enableActions: true,
      },
    }));

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests, fetchWorkflowRuns } = await import("../../src/app/services/api");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);
    vi.mocked(fetchIssuesAndPullRequests).mockResolvedValue(emptyIssuesAndPrsResult);
    vi.mocked(fetchWorkflowRuns).mockResolvedValue(emptyRunResult);

    const { fetchAllData } = await import("../../src/app/services/poll");
    await fetchAllData();

    // fetchWorkflowRuns should only get selectedRepos, not upstream
    const callArgs = vi.mocked(fetchWorkflowRuns).mock.calls[0];
    const passedRepos = callArgs[1] as Array<{ fullName: string }>;
    expect(passedRepos).toHaveLength(1);
    expect(passedRepos[0].fullName).toBe("octocat/Hello-World");
  });

  it("passes trackedUsers to fetchIssuesAndPullRequests", async () => {
    vi.resetModules();

    const trackedUsers = [
      { login: "tracked-alice", avatarUrl: "https://avatars.githubusercontent.com/u/1", name: "Alice" },
    ];

    vi.doMock("../../src/app/stores/config", () => ({
      config: {
        selectedRepos: [{ owner: "octocat", name: "Hello-World", fullName: "octocat/Hello-World" }],
        upstreamRepos: [],
        trackedUsers,
        maxWorkflowsPerRepo: 5,
        maxRunsPerWorkflow: 3,
        enableActions: true,
      },
    }));

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests, fetchWorkflowRuns } = await import("../../src/app/services/api");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);
    vi.mocked(fetchIssuesAndPullRequests).mockResolvedValue(emptyIssuesAndPrsResult);
    vi.mocked(fetchWorkflowRuns).mockResolvedValue(emptyRunResult);

    const { fetchAllData } = await import("../../src/app/services/poll");
    await fetchAllData();

    // 5th argument to fetchIssuesAndPullRequests should be trackedUsers
    const callArgs = vi.mocked(fetchIssuesAndPullRequests).mock.calls[0];
    expect(callArgs[3]?.trackedUsers).toEqual(trackedUsers);
  });

  it("empty upstreamRepos and trackedUsers produces identical behavior (backward compat)", async () => {
    vi.resetModules();

    const selectedRepos = [{ owner: "octocat", name: "Hello-World", fullName: "octocat/Hello-World" }];
    vi.doMock("../../src/app/stores/config", () => ({
      config: {
        selectedRepos,
        upstreamRepos: [],
        trackedUsers: [],
        maxWorkflowsPerRepo: 5,
        maxRunsPerWorkflow: 3,
        enableActions: true,
      },
    }));

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests, fetchWorkflowRuns } = await import("../../src/app/services/api");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);
    vi.mocked(fetchIssuesAndPullRequests).mockResolvedValue(emptyIssuesAndPrsResult);
    vi.mocked(fetchWorkflowRuns).mockResolvedValue(emptyRunResult);

    const { fetchAllData } = await import("../../src/app/services/poll");
    await fetchAllData();

    // Combined repos == selectedRepos when no upstream repos
    expect(fetchIssuesAndPullRequests).toHaveBeenCalledWith(
      mockOctokit,
      selectedRepos,
      "octocat",
      { onLightData: undefined, trackedUsers: [], monitoredRepos: [], force: false }
    );
    expect(fetchWorkflowRuns).toHaveBeenCalledWith(
      mockOctokit,
      selectedRepos,
      5,
      3
    );
  });

  it("duplicate repo in both selectedRepos and upstreamRepos is deduplicated (first occurrence wins)", async () => {
    vi.resetModules();

    vi.doMock("../../src/app/stores/config", () => ({
      config: {
        selectedRepos: [
          { owner: "octocat", name: "Hello-World", fullName: "octocat/Hello-World" },
          { owner: "octocat", name: "Other", fullName: "octocat/Other" },
        ],
        upstreamRepos: [
          // Both are already in selectedRepos
          { owner: "octocat", name: "Hello-World", fullName: "octocat/Hello-World" },
          { owner: "octocat", name: "Other", fullName: "octocat/Other" },
          // This one is new
          { owner: "new-org", name: "new-repo", fullName: "new-org/new-repo" },
        ],
        trackedUsers: [],
        maxWorkflowsPerRepo: 5,
        maxRunsPerWorkflow: 3,
        enableActions: true,
      },
    }));

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests, fetchWorkflowRuns } = await import("../../src/app/services/api");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);
    vi.mocked(fetchIssuesAndPullRequests).mockResolvedValue(emptyIssuesAndPrsResult);
    vi.mocked(fetchWorkflowRuns).mockResolvedValue(emptyRunResult);

    const { fetchAllData } = await import("../../src/app/services/poll");
    await fetchAllData();

    const callArgs = vi.mocked(fetchIssuesAndPullRequests).mock.calls[0];
    const passedRepos = callArgs[1] as Array<{ fullName: string }>;
    // 2 selected + 1 new upstream (2 duplicates filtered)
    expect(passedRepos).toHaveLength(3);
    const names = passedRepos.map((r) => r.fullName);
    expect(names.filter((n) => n === "octocat/Hello-World")).toHaveLength(1);
    expect(names.filter((n) => n === "octocat/Other")).toHaveLength(1);
    expect(names).toContain("new-org/new-repo");
  });
});

// ── 401 propagation from Promise.allSettled ───────────────────────────────────

describe("fetchAllData — 401 propagation from allSettled", () => {
  it("re-throws 401 from fetchIssuesAndPullRequests instead of absorbing it", async () => {
    vi.resetModules();

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests, fetchWorkflowRuns } = await import("../../src/app/services/api");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);

    vi.mocked(fetchIssuesAndPullRequests).mockRejectedValue({ status: 401, message: "Unauthorized" });
    vi.mocked(fetchWorkflowRuns).mockResolvedValue(emptyRunResult);

    const { fetchAllData } = await import("../../src/app/services/poll");

    await expect(fetchAllData()).rejects.toMatchObject({ status: 401 });
  });

  it("re-throws 401 with response.status shape from fetchWorkflowRuns", async () => {
    vi.resetModules();

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests, fetchWorkflowRuns } = await import("../../src/app/services/api");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);

    vi.mocked(fetchIssuesAndPullRequests).mockResolvedValue(emptyIssuesAndPrsResult);
    vi.mocked(fetchWorkflowRuns).mockRejectedValue({ response: { status: 401 }, message: "Bad credentials" });

    const { fetchAllData } = await import("../../src/app/services/poll");

    await expect(fetchAllData()).rejects.toMatchObject({ response: { status: 401 } });
  });

  it("does NOT re-throw non-401 errors (500 is absorbed)", async () => {
    vi.resetModules();

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests, fetchWorkflowRuns } = await import("../../src/app/services/api");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);

    vi.mocked(fetchIssuesAndPullRequests).mockRejectedValue(Object.assign(new Error("Internal Server Error"), { status: 500 }));
    vi.mocked(fetchWorkflowRuns).mockResolvedValue(emptyRunResult);

    const { fetchAllData } = await import("../../src/app/services/poll");

    // Should resolve (not throw) — 500 is absorbed as a top-level error entry
    const result = await fetchAllData();
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].repo).toBe("issues-and-prs");
    expect(result.errors[0].statusCode).toBe(500);
  });
});


// ── enableActions gate ────────────────────────────────────────────────────────

describe("fetchAllData — enableActions gate", () => {
  it("skips fetchWorkflowRuns and returns empty workflowRuns when enableActions is false", async () => {
    vi.resetModules();

    vi.doMock("../../src/app/stores/config", () => ({
      config: {
        selectedRepos: [{ owner: "octocat", name: "Hello-World", fullName: "octocat/Hello-World" }],
        upstreamRepos: [],
        trackedUsers: [],
        maxWorkflowsPerRepo: 5,
        maxRunsPerWorkflow: 3,
        enableActions: false,
      },
    }));

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests, fetchWorkflowRuns } = await import("../../src/app/services/api");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);
    vi.mocked(fetchIssuesAndPullRequests).mockResolvedValue(emptyIssuesAndPrsResult);

    const { fetchAllData } = await import("../../src/app/services/poll");
    const result = await fetchAllData();

    expect(fetchWorkflowRuns).not.toHaveBeenCalled();
    expect(result.workflowRuns).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it("still calls fetchIssuesAndPullRequests when enableActions is false", async () => {
    vi.resetModules();

    vi.doMock("../../src/app/stores/config", () => ({
      config: {
        selectedRepos: [{ owner: "octocat", name: "Hello-World", fullName: "octocat/Hello-World" }],
        upstreamRepos: [],
        trackedUsers: [],
        maxWorkflowsPerRepo: 5,
        maxRunsPerWorkflow: 3,
        enableActions: false,
      },
    }));

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests } = await import("../../src/app/services/api");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);
    vi.mocked(fetchIssuesAndPullRequests).mockResolvedValue(emptyIssuesAndPrsResult);

    const { fetchAllData } = await import("../../src/app/services/poll");
    await fetchAllData();

    expect(fetchIssuesAndPullRequests).toHaveBeenCalledOnce();
  });

  it("calls fetchWorkflowRuns when enableActions is true", async () => {
    vi.resetModules();

    vi.doMock("../../src/app/stores/config", () => ({
      config: {
        selectedRepos: [{ owner: "octocat", name: "Hello-World", fullName: "octocat/Hello-World" }],
        upstreamRepos: [],
        trackedUsers: [],
        maxWorkflowsPerRepo: 5,
        maxRunsPerWorkflow: 3,
        enableActions: true,
      },
    }));

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests, fetchWorkflowRuns } = await import("../../src/app/services/api");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);
    vi.mocked(fetchIssuesAndPullRequests).mockResolvedValue(emptyIssuesAndPrsResult);
    vi.mocked(fetchWorkflowRuns).mockResolvedValue(emptyRunResult);

    const { fetchAllData } = await import("../../src/app/services/poll");
    await fetchAllData();

    expect(fetchWorkflowRuns).toHaveBeenCalledOnce();
  });
});

describe("fetchTargetedRepoData — enableActions gate", () => {
  it("skips fetchWorkflowRuns and returns empty workflowRuns when enableActions is false", async () => {
    vi.resetModules();

    vi.doMock("../../src/app/stores/config", () => ({
      config: {
        selectedRepos: [],
        maxWorkflowsPerRepo: 5,
        maxRunsPerWorkflow: 3,
        enableActions: false,
      },
    }));

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests, fetchWorkflowRuns } = await import("../../src/app/services/api");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);
    vi.mocked(fetchIssuesAndPullRequests).mockResolvedValue(emptyIssuesAndPrsResult);

    const { fetchTargetedRepoData } = await import("../../src/app/services/poll");

    const repoSummaries = new Map([
      ["octocat/Hello-World", {
        repoFullName: "octocat/Hello-World",
        eventTypes: new Set(["PushEvent"]),
        hasIssueActivity: false,
        hasPRActivity: false,
        hasWorkflowActivity: true,
        latestEventAt: new Date().toISOString(),
      }],
    ]);

    const result = await fetchTargetedRepoData(repoSummaries);

    expect(fetchWorkflowRuns).not.toHaveBeenCalled();
    expect(result.workflowRuns).toEqual([]);
  });

  it("calls fetchWorkflowRuns for repos with hasWorkflowActivity when enableActions is true", async () => {
    vi.resetModules();

    vi.doMock("../../src/app/stores/config", () => ({
      config: {
        selectedRepos: [],
        maxWorkflowsPerRepo: 5,
        maxRunsPerWorkflow: 3,
        enableActions: true,
      },
    }));

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests, fetchWorkflowRuns } = await import("../../src/app/services/api");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);
    vi.mocked(fetchIssuesAndPullRequests).mockResolvedValue(emptyIssuesAndPrsResult);
    vi.mocked(fetchWorkflowRuns).mockResolvedValue(emptyRunResult);

    const { fetchTargetedRepoData } = await import("../../src/app/services/poll");

    const repoSummaries = new Map([
      ["octocat/Hello-World", {
        repoFullName: "octocat/Hello-World",
        eventTypes: new Set(["PushEvent"]),
        hasIssueActivity: false,
        hasPRActivity: false,
        hasWorkflowActivity: true,
        latestEventAt: new Date().toISOString(),
      }],
    ]);

    await fetchTargetedRepoData(repoSummaries);

    expect(fetchWorkflowRuns).toHaveBeenCalledOnce();
    const callArgs = vi.mocked(fetchWorkflowRuns).mock.calls[0];
    const passedRepos = callArgs[1] as Array<{ fullName: string }>;
    expect(passedRepos[0].fullName).toBe("octocat/Hello-World");
  });

  it("does not call fetchWorkflowRuns for repos without hasWorkflowActivity even when enableActions is true", async () => {
    vi.resetModules();

    vi.doMock("../../src/app/stores/config", () => ({
      config: {
        selectedRepos: [],
        maxWorkflowsPerRepo: 5,
        maxRunsPerWorkflow: 3,
        enableActions: true,
      },
    }));

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests, fetchWorkflowRuns } = await import("../../src/app/services/api");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);
    vi.mocked(fetchIssuesAndPullRequests).mockResolvedValue(emptyIssuesAndPrsResult);

    const { fetchTargetedRepoData } = await import("../../src/app/services/poll");

    const repoSummaries = new Map([
      ["octocat/Hello-World", {
        repoFullName: "octocat/Hello-World",
        eventTypes: new Set(["IssuesEvent"]),
        hasIssueActivity: true,
        hasPRActivity: false,
        hasWorkflowActivity: false,
        latestEventAt: new Date().toISOString(),
      }],
    ]);

    await fetchTargetedRepoData(repoSummaries);

    expect(fetchWorkflowRuns).not.toHaveBeenCalled();
  });
});

// ── qa-4: Concurrency verification ────────────────────────────────────────────

describe("fetchAllData — parallel execution", () => {
  it("initiates both fetches before either resolves", async () => {
    vi.resetModules();

    const { getClient } = await import("../../src/app/services/github");
    const { fetchIssuesAndPullRequests, fetchWorkflowRuns } = await import("../../src/app/services/api");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);

    const callOrder: string[] = [];
    const resolvers: Array<(v: unknown) => void> = [];

    // Each mock records when it's called but doesn't resolve until manually triggered
    vi.mocked(fetchIssuesAndPullRequests).mockImplementation(() => {
      callOrder.push("issues-and-prs-start");
      return new Promise((resolve) => { resolvers.push(() => resolve(emptyIssuesAndPrsResult)); });
    });
    vi.mocked(fetchWorkflowRuns).mockImplementation(() => {
      callOrder.push("runs-start");
      return new Promise((resolve) => { resolvers.push(() => resolve(emptyRunResult)); });
    });

    const { fetchAllData } = await import("../../src/app/services/poll");

    const promise = fetchAllData();

    // Yield to allow Promise.allSettled to initiate both
    await new Promise((r) => setTimeout(r, 0));

    // Both should have been called BEFORE either resolved
    expect(callOrder).toEqual(["issues-and-prs-start", "runs-start"]);
    expect(resolvers.length).toBe(2);

    // Now resolve both
    for (const resolve of resolvers) resolve(undefined);
    await promise;
  });

  it("passes force: true in the fetchIssuesAndPullRequests options and invalidates repo enrichment cache on fetchTargetedRepoData", async () => {
    vi.resetModules();

    const { getClient } = await import("../../src/app/services/github");
    const {
      fetchIssuesAndPullRequests,
      fetchWorkflowRuns,
      invalidatePREnrichmentCacheForRepos,
    } = await import("../../src/app/services/api");
    const { config } = await import("../../src/app/stores/config");
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);
    vi.mocked(fetchIssuesAndPullRequests).mockResolvedValue(emptyIssuesAndPrsResult);
    vi.mocked(fetchWorkflowRuns).mockResolvedValue(emptyRunResult);

    const { fetchAllData, fetchTargetedRepoData } = await import("../../src/app/services/poll");

    await fetchAllData(undefined, true);
    expect(fetchIssuesAndPullRequests).toHaveBeenCalledWith(
      mockOctokit,
      config.selectedRepos,
      "octocat",
      { onLightData: undefined, trackedUsers: [], monitoredRepos: [], force: true }
    );

    const repoSummaries = new Map([
      [
        "octocat/Hello-World",
        {
          repoFullName: "octocat/Hello-World",
          eventTypes: new Set(["PullRequestEvent"]),
          hasIssueActivity: false,
          hasPRActivity: true,
          hasWorkflowActivity: false,
          latestEventAt: new Date().toISOString(),
        },
      ],
    ]);

    await fetchTargetedRepoData(repoSummaries);
    expect(invalidatePREnrichmentCacheForRepos).toHaveBeenCalledWith(["octocat/Hello-World"]);
  });

  it("syncs the enrichment cache TTL from config.refreshInterval before fetching issues/PRs in fetchAllData and fetchTargetedRepoData", async () => {
    vi.resetModules();

    const { getClient } = await import("../../src/app/services/github");
    const {
      fetchIssuesAndPullRequests,
      fetchWorkflowRuns,
      setPREnrichmentCacheRefreshInterval,
    } = await import("../../src/app/services/api");
    const { config } = await import("../../src/app/stores/config");
    const mutableConfig = config as { refreshInterval?: number };
    const mockOctokit = makeMockOctokit();
    vi.mocked(getClient).mockReturnValue(mockOctokit as unknown as ReturnType<typeof getClient>);
    vi.mocked(fetchIssuesAndPullRequests).mockResolvedValue(emptyIssuesAndPrsResult);
    vi.mocked(fetchWorkflowRuns).mockResolvedValue(emptyRunResult);

    const { fetchAllData, fetchTargetedRepoData } = await import("../../src/app/services/poll");

    try {
      mutableConfig.refreshInterval = 600;
      await fetchAllData();
      expect(setPREnrichmentCacheRefreshInterval).toHaveBeenCalledWith(600);
      expect(vi.mocked(setPREnrichmentCacheRefreshInterval).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(fetchIssuesAndPullRequests).mock.invocationCallOrder[0],
      );

      vi.mocked(setPREnrichmentCacheRefreshInterval).mockClear();
      vi.mocked(fetchIssuesAndPullRequests).mockClear();
      mutableConfig.refreshInterval = 120;
      await fetchTargetedRepoData(
        new Map([
          [
            "octocat/Hello-World",
            {
              repoFullName: "octocat/Hello-World",
              eventTypes: new Set(["PullRequestEvent"]),
              hasIssueActivity: false,
              hasPRActivity: true,
              hasWorkflowActivity: false,
              latestEventAt: new Date().toISOString(),
            },
          ],
        ]),
      );
      expect(setPREnrichmentCacheRefreshInterval).toHaveBeenCalledWith(120);
      expect(vi.mocked(setPREnrichmentCacheRefreshInterval).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(fetchIssuesAndPullRequests).mock.invocationCallOrder[0],
      );
    } finally {
      delete mutableConfig.refreshInterval;
    }
  });
});
