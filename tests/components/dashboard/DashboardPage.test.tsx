import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { createSignal } from "solid-js";
import { render, fireEvent } from "@solidjs/testing-library";
import { rateLimitCssClass } from "../../../src/app/lib/format";
import { applyHotPollPRUpdates } from "../../../src/app/components/dashboard/DashboardPage";
import { makeIssue, makePullRequest, makeTrackedItem } from "../../helpers/index";
import type { PullRequest } from "../../../src/shared/types";
import type { HotPRStatusUpdate } from "../../../src/app/services/api";
import type { DashboardData } from "../../../src/app/services/poll";
import type { MergeQueueControllerDeps } from "../../../src/app/lib/merge-queue-controller";

describe("rateLimitCssClass", () => {
  it("remaining: 0 gives text-error", () => {
    expect(rateLimitCssClass(0, 5000)).toBe("text-error");
  });

  it("remaining < 10% of limit gives text-warning", () => {
    expect(rateLimitCssClass(100, 5000)).toBe("text-warning");
  });

  it("remaining >= 10% of limit gives empty string", () => {
    expect(rateLimitCssClass(3000, 5000)).toBe("");
  });

  it("remaining exactly at 10% threshold gives empty string (strict less-than)", () => {
    expect(rateLimitCssClass(500, 5000)).toBe("");
  });

  it("remaining just below 10% threshold gives text-warning", () => {
    expect(rateLimitCssClass(499, 5000)).toBe("text-warning");
  });
});

// ── PA-008: Hot poll terminal PR splice ───────────────────────────────────────

describe("hot poll terminal PR splice logic", () => {
  it("removes a MERGED PR from pullRequests when hot poll returns state:MERGED", () => {
    const state = { pullRequests: [makePullRequest({ id: 1 }), makePullRequest({ id: 2 })] };

    const prUpdates = new Map<number, HotPRStatusUpdate>([
      [1, { state: "MERGED", checkStatus: null, mergeStateStatus: "MERGED", reviewDecision: null }],
    ]);

    applyHotPollPRUpdates(state, prUpdates);

    expect(state.pullRequests.map((p) => p.id)).toEqual([2]);
  });

  it("removes a CLOSED PR from pullRequests when hot poll returns state:CLOSED", () => {
    const state = { pullRequests: [makePullRequest({ id: 10 }), makePullRequest({ id: 20 })] };

    const prUpdates = new Map<number, HotPRStatusUpdate>([
      [10, { state: "CLOSED", checkStatus: null, mergeStateStatus: "", reviewDecision: null }],
    ]);

    applyHotPollPRUpdates(state, prUpdates);

    expect(state.pullRequests.map((p) => p.id)).toEqual([20]);
  });

  it("keeps OPEN PRs in pullRequests after hot poll update", () => {
    const state = { pullRequests: [makePullRequest({ id: 5 })] };

    const prUpdates = new Map<number, HotPRStatusUpdate>([
      [5, { state: "OPEN", checkStatus: "success", mergeStateStatus: "CLEAN", reviewDecision: "APPROVED" }],
    ]);

    applyHotPollPRUpdates(state, prUpdates);

    expect(state.pullRequests).toHaveLength(1);
    expect(state.pullRequests[0].id).toBe(5);
  });

  it("removes only the MERGED PR and leaves remaining PRs intact", () => {
    const state = {
      pullRequests: [makePullRequest({ id: 100 }), makePullRequest({ id: 101 }), makePullRequest({ id: 102 })],
    };

    const prUpdates = new Map<number, HotPRStatusUpdate>([
      [101, { state: "MERGED", checkStatus: null, mergeStateStatus: "MERGED", reviewDecision: null }],
    ]);

    applyHotPollPRUpdates(state, prUpdates);

    expect(state.pullRequests.map((p) => p.id)).toEqual([100, 102]);
  });

  it("updates headSha and autoMergeMethod while preserving Phase 1 team viewerReviewRequested and reviewerLogins until approved", () => {
    const teamRequestedPR: PullRequest = makePullRequest({
      id: 7,
      viewerReviewRequested: true,
      reviewerLogins: [],
    });
    const state = { pullRequests: [teamRequestedPR] };
    const newSha = "f0e1d2c3b4a5f0e1d2c3b4a5f0e1d2c3b4a5f0e1";

    // Hot poll returns direct viewerReviewRequested: false (because review was requested via a team),
    // updated headSha, and autoMergeMethod: "SQUASH", while viewer has not yet approved.
    const prUpdates1 = new Map<number, HotPRStatusUpdate>([
      [
        7,
        {
          state: "OPEN",
          checkStatus: "success",
          mergeStateStatus: "BLOCKED",
          reviewDecision: "REVIEW_REQUIRED",
          headSha: newSha,
          autoMergeMethod: "SQUASH",
          viewerReviewRequested: false,
          viewerLatestReviewState: null,
        },
      ],
    ]);

    applyHotPollPRUpdates(state, prUpdates1, "TestUser");

    expect(state.pullRequests[0].headSha).toBe(newSha);
    expect(state.pullRequests[0].autoMergeMethod).toBe("SQUASH");
    expect(state.pullRequests[0].viewerReviewRequested).toBe(true);
    expect(state.pullRequests[0].reviewerLogins).toEqual(["testuser"]);

    // Subsequent hot poll after viewer approves: viewerReviewRequested is cleared and viewer remains in reviewerLogins
    const prUpdates2 = new Map<number, HotPRStatusUpdate>([
      [
        7,
        {
          state: "OPEN",
          checkStatus: "success",
          mergeStateStatus: "CLEAN",
          reviewDecision: "APPROVED",
          headSha: newSha,
          autoMergeMethod: "SQUASH",
          viewerReviewRequested: false,
          viewerLatestReviewState: "APPROVED",
        },
      ],
    ]);

    applyHotPollPRUpdates(state, prUpdates2, "TestUser");

    expect(state.pullRequests[0].viewerLatestReviewState).toBe("APPROVED");
    expect(state.pullRequests[0].viewerReviewRequested).toBe(false);
    expect(state.pullRequests[0].reviewerLogins).toEqual(["testuser"]);
  });

  it("updates pr.draft when update.draft is boolean and preserves pr.draft when update.draft is undefined", () => {
    const state = {
      pullRequests: [
        makePullRequest({ id: 11, draft: true }),
        makePullRequest({ id: 12, draft: false }),
        makePullRequest({ id: 13, draft: true }),
      ],
    };

    const prUpdates = new Map<number, HotPRStatusUpdate>([
      [11, { state: "OPEN", draft: false, checkStatus: "pending", mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" }],
      [12, { state: "OPEN", draft: true, checkStatus: "pending", mergeStateStatus: "DRAFT", reviewDecision: null }],
      [13, { state: "OPEN", checkStatus: "success", mergeStateStatus: "CLEAN", reviewDecision: null }],
    ]);

    applyHotPollPRUpdates(state, prUpdates);

    expect(state.pullRequests[0].draft).toBe(false);
    expect(state.pullRequests[1].draft).toBe(true);
    expect(state.pullRequests[2].draft).toBe(true);
  });
});

// ── Jira duplicate-fetch deduplication on load ───────────────────────────────

describe("DashboardPage — Jira load fetch deduplication", () => {
  const JIRA_TAB_PATH = "../../../src/app/components/dashboard/JiraAssignedTab";

  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock(JIRA_TAB_PATH);
    vi.resetModules();
  });

  async function setupJiraDedupeMocks(mockSearchJql: ReturnType<typeof vi.fn>) {
    vi.resetModules();

    let identityEpochVal = 0;
    const authClearCallbacks: (() => void)[] = [];
    const [lastRefreshAt, setLastRefreshAt] = createSignal<Date | null>(null);

    vi.doMock("@solidjs/router", () => ({
      useNavigate: () => vi.fn(),
    }));

    vi.doMock("../../../src/app/stores/auth", () => ({
      clearAuth: vi.fn(),
      expireToken: vi.fn(),
      token: () => "fake-token",
      user: () => ({ login: "testuser", avatar_url: "", name: "Test User" }),
      isAuthenticated: () => true,
      onAuthCleared: vi.fn((cb: () => void) => {
        authClearCallbacks.push(() => {
          identityEpochVal++;
          cb();
        });
      }),
      DASHBOARD_STORAGE_KEY: "github-tracker:dashboard",
      DEP_META_STORAGE_KEY: "github-tracker:dep-meta",
      jiraAuth: vi.fn(() => ({
        cloudId: "cloud-123",
        accessToken: "tok",
        siteUrl: "https://test.atlassian.net",
        siteName: "Test Site",
      })),
      isJiraAuthenticated: vi.fn(() => true),
      setJiraAuth: vi.fn(),
      clearJiraAuth: vi.fn(),
      ensureJiraTokenValid: vi.fn().mockResolvedValue(true),
      identityEpoch: () => identityEpochVal,
    }));

    vi.doMock("../../../src/app/lib/dashboard-snapshot", () => ({
      loadSnapshot: vi.fn().mockResolvedValue(null),
      writeSnapshot: vi.fn(),
      flushSnapshot: vi.fn().mockResolvedValue(undefined),
      clearSnapshot: vi.fn().mockResolvedValue(undefined),
      clearSnapshotIfLogin: vi.fn().mockResolvedValue(undefined),
    }));

    const MockJiraClient = vi.fn(function (this: Record<string, unknown>) {
      this.searchJql = mockSearchJql;
      this.bulkFetch = vi.fn().mockResolvedValue({ issues: [], errors: [] });
    });

    vi.doMock("../../../src/app/services/jira-client", () => ({
      JiraClient: MockJiraClient,
      JiraProxyClient: MockJiraClient,
      JiraApiError: class JiraApiError extends Error {
        status: number;
        constructor(status: number, _body: unknown, message: string) {
          super(message);
          this.status = status;
        }
      },
      DEFAULT_FIELDS: ["summary", "status", "priority", "assignee", "project", "updated", "issuetype", "created"],
    }));

    vi.doMock("../../../src/app/services/jira-keys", () => ({
      detectAndLookupJiraKeys: vi.fn().mockResolvedValue(new Map()),
      clearJiraKeyCache: vi.fn(),
    }));

    vi.doMock("../../../src/app/services/github", () => ({
      getCoreRateLimit: () => null,
      getGraphqlRateLimit: () => null,
      getClient: vi.fn(() => null),
      updateGraphqlRateLimit: vi.fn(),
    }));

    vi.doMock("../../../src/app/lib/notifications", () => ({
      detectNewItems: vi.fn(() => ({ issues: [], pullRequests: [], workflowRuns: [] })),
      dispatchNotifications: vi.fn(),
      setNotifierGate: vi.fn(),
      markSeen: vi.fn(),
      isNotificationsInitialized: vi.fn(() => false),
      _resetNotificationState: vi.fn(),
    }));

    vi.doMock("../../../src/app/lib/errors", () => ({
      getErrors: vi.fn().mockReturnValue([]),
      getNotifications: vi.fn().mockReturnValue([]),
      getUnreadCount: vi.fn().mockReturnValue(0),
      markAllAsRead: vi.fn(),
      dismissError: vi.fn(),
      dismissNotificationBySource: vi.fn(),
      pushError: vi.fn(),
      pushNotification: vi.fn(),
      clearErrors: vi.fn(),
      clearNotifications: vi.fn(),
      addMutedSource: vi.fn(),
      removeMutedSource: vi.fn(),
      isMuted: vi.fn(() => false),
      clearMutedSources: vi.fn(),
      onNotificationDismissed: vi.fn(() => vi.fn()),
    }));

    const mockFetchAllData = vi.fn().mockResolvedValue({
      issues: [],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    let capturedFetchAll: (() => Promise<DashboardData>) | null = null;

    vi.doMock("../../../src/app/services/poll", () => ({
      fetchAllData: mockFetchAllData,
      createPollCoordinator: vi.fn().mockImplementation(
        (_getInterval: unknown, fetchAll: () => Promise<DashboardData>) => {
          capturedFetchAll = fetchAll;
          return {
            isRefreshing: () => false,
            lastRefreshAt,
            manualRefresh: vi.fn(() => {
              setLastRefreshAt(new Date());
            }),
            destroy: vi.fn(),
          };
        },
      ),
      createHotPollCoordinator: vi.fn().mockImplementation(() => ({ destroy: vi.fn() })),
      createEventsPollCoordinator: vi.fn().mockImplementation(() => ({ destroy: vi.fn() })),
      rebuildHotSets: vi.fn(),
      seedHotSetsFromTargeted: vi.fn(),
      clearHotSets: vi.fn(),
      getHotPollGeneration: vi.fn().mockReturnValue(0),
      StaleIdentityError: class StaleIdentityError extends Error {},
    }));

    const mockLoadEmojiMap = vi.fn().mockResolvedValue(undefined);
    vi.doMock("../../../src/app/lib/emoji", () => ({
      loadEmojiMap: mockLoadEmojiMap,
      expandEmoji: (text: string) => text,
      _resetEmojiMapForTests: vi.fn(),
    }));

    const mockCustomTabModalMount = vi.fn();
    vi.doMock("../../../src/app/components/shared/CustomTabModal", () => ({
      default: (props: { open: boolean; onClose?: () => void; editingTab?: { name: string } }) => {
        mockCustomTabModalMount();
        return (
          <div data-testid="custom-tab-modal">
            {props.open ? (
              <div>
                <span>{props.editingTab ? `Edit Custom Tab: ${props.editingTab.name}` : "New Custom Tab"}</span>
                <button type="button" onClick={() => props.onClose?.()}>
                  Close Modal
                </button>
              </div>
            ) : null}
          </div>
        );
      },
    }));

    const freshView = await import("../../../src/app/stores/view");
    const freshConfig = await import("../../../src/app/stores/config");
    const freshDash = await import("../../../src/app/components/dashboard/DashboardPage");

    freshView.resetViewState();
    freshConfig.resetConfig();
    freshConfig.updateJiraConfig({
      enabled: true,
      siteUrl: "https://test.atlassian.net",
      siteName: "Test Site",
      authMethod: "oauth",
    });

    return {
      DashboardPage: freshDash.default,
      _testCounters: freshDash._testCounters,
      freshConfig,
      freshView,
      mockFetchAllData,
      mockLoadEmojiMap,
      mockCustomTabModalMount,
      triggerPoll: () => capturedFetchAll!(),
      setLastRefreshAt,
      triggerAuthCleared: () => {
        for (const cb of authClearCallbacks) cb();
      },
    };
  }

  it("does not recompute exclusiveOwnership when switching between built-in and custom tabs and renders scoped custom-tab items", async () => {
    const mockSearchJql = vi.fn().mockResolvedValue({
      issues: [],
      maxResults: 100,
      startAt: 0,
    });

    const {
      DashboardPage: FreshDashboard,
      _testCounters,
      freshConfig,
      freshView,
      mockFetchAllData,
      triggerPoll,
    } = await setupJiraDedupeMocks(mockSearchJql);

    mockFetchAllData.mockResolvedValue({
      issues: [
        makeIssue({ id: 1, title: "Octocat Exclusive Issue", repoFullName: "octocat/Hello-World", userLogin: "testuser" }),
        makeIssue({ id: 2, title: "Other Repo Issue", repoFullName: "other/Repo", userLogin: "testuser" }),
      ],
      pullRequests: [
        makePullRequest({ id: 10, title: "Octocat Team PR", repoFullName: "octocat/Hello-World", userLogin: "testuser" }),
        makePullRequest({ id: 11, title: "Other Repo PR", repoFullName: "other/Repo", userLogin: "testuser" }),
      ],
      workflowRuns: [],
      errors: [],
    });

    freshConfig.updateConfig({
      selectedRepos: [
        { owner: "octocat", name: "Hello-World", fullName: "octocat/Hello-World" },
        { owner: "other", name: "Repo", fullName: "other/Repo" },
      ],
      customTabs: [
        {
          id: "exclusive-issues",
          name: "Exclusive Issues",
          baseType: "issues",
          orgScope: ["octocat"],
          repoScope: [],
          filterPreset: {},
          exclusive: true,
        },
        {
          id: "non-exclusive-prs",
          name: "Team PRs",
          baseType: "pullRequests",
          orgScope: ["octocat"],
          repoScope: [],
          filterPreset: {},
          exclusive: false,
        },
      ],
    });
    freshView.updateViewState({ lastActiveTab: "issues" });
    freshView.setAllExpanded("issues", true);
    freshView.setAllExpanded("pullRequests", true);
    freshView.setAllExpanded("non-exclusive-prs", true);
    freshView.setAllExpanded("exclusive-issues", true);

    _testCounters.exclusiveOwnershipRuns = 0;

    const { unmount, getByRole, queryByText } = render(() => <FreshDashboard />);
    try {
      await triggerPoll();

      // Built-in Issues tab shows only the non-claimed issue
      expect(queryByText("Other Repo Issue")).not.toBeNull();
      expect(queryByText("Octocat Exclusive Issue")).toBeNull();

      const runsAfterLoad = _testCounters.exclusiveOwnershipRuns;
      expect(runsAfterLoad).toBeGreaterThan(0);

      // Switch to Pull Requests tab via TabBar click and viewState
      const prTabBtn = getByRole("tab", { name: /^Pull Requests/i });
      fireEvent.click(prTabBtn);
      expect(freshView.viewState.lastActiveTab).toBe("pullRequests");
      expect(_testCounters.exclusiveOwnershipRuns).toBe(runsAfterLoad);
      expect(queryByText("Octocat Team PR")).not.toBeNull();
      expect(queryByText("Other Repo PR")).not.toBeNull();

      // Switch to non-exclusive custom tab ("Team PRs") — exercises activeCustomTabData()[tabId]
      const teamPrsTabBtn = getByRole("tab", { name: /Team PRs/i });
      fireEvent.click(teamPrsTabBtn);
      expect(freshView.viewState.lastActiveTab).toBe("non-exclusive-prs");
      expect(_testCounters.exclusiveOwnershipRuns).toBe(runsAfterLoad);
      expect(queryByText("Octocat Team PR")).not.toBeNull();
      expect(queryByText("Other Repo PR")).toBeNull();

      // Switch to exclusive custom tab ("Exclusive Issues") — exercises exclusiveCustomTabData()[tabId]
      const exclusiveIssuesTabBtn = getByRole("tab", { name: /Exclusive Issues/i });
      fireEvent.click(exclusiveIssuesTabBtn);
      expect(freshView.viewState.lastActiveTab).toBe("exclusive-issues");
      expect(_testCounters.exclusiveOwnershipRuns).toBe(runsAfterLoad);
      expect(queryByText("Octocat Exclusive Issue")).not.toBeNull();
      expect(queryByText("Other Repo Issue")).toBeNull();

      // Switch to Actions tab and back to Issues tab
      const actionsTabBtn = getByRole("tab", { name: /Actions/i });
      fireEvent.click(actionsTabBtn);
      expect(freshView.viewState.lastActiveTab).toBe("actions");
      expect(_testCounters.exclusiveOwnershipRuns).toBe(runsAfterLoad);

      const issuesTabBtn = getByRole("tab", { name: /^Issues/i });
      fireEvent.click(issuesTabBtn);
      expect(freshView.viewState.lastActiveTab).toBe("issues");
      expect(_testCounters.exclusiveOwnershipRuns).toBe(runsAfterLoad);
      expect(queryByText("Other Repo Issue")).not.toBeNull();
      expect(queryByText("Octocat Exclusive Issue")).toBeNull();
    } finally {
      unmount();
    }
  });

  it("skips the duplicate post-refresh Jira fetch when the first poll completes 5 s after mount, and fetches on the next poll at +60 s", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-01T12:00:00Z"));

    const mockSearchJql = vi.fn().mockResolvedValue({
      issues: [],
      maxResults: 100,
      startAt: 0,
    });

    const { DashboardPage: FreshDashboard, setLastRefreshAt } = await setupJiraDedupeMocks(mockSearchJql);

    const { unmount } = render(() => <FreshDashboard />);
    try {
      await vi.advanceTimersByTimeAsync(0);
      // Immediate mount fetch ran once at t = 0
      expect(mockSearchJql).toHaveBeenCalledTimes(1);

      // First GitHub poll completes 5 s later (within the 20 s deduplication window)
      await vi.advanceTimersByTimeAsync(5_000);
      setLastRefreshAt(new Date());
      await vi.advanceTimersByTimeAsync(0);

      expect(mockSearchJql).toHaveBeenCalledTimes(1);

      // Next GitHub poll completes at +60 s (55 s later, outside the 20 s window)
      await vi.advanceTimersByTimeAsync(55_000);
      setLastRefreshAt(new Date());
      await vi.advanceTimersByTimeAsync(0);

      expect(mockSearchJql).toHaveBeenCalledTimes(2);
    } finally {
      unmount();
    }
  });

  it("resets lastJiraFetchStartedAt on logout so the first post-login poll within 20 s fetches Jira issues", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-01T12:00:00Z"));

    const mockSearchJql = vi.fn().mockResolvedValue({
      issues: [],
      maxResults: 100,
      startAt: 0,
    });

    const { DashboardPage: FreshDashboard, freshConfig, setLastRefreshAt, triggerAuthCleared } =
      await setupJiraDedupeMocks(mockSearchJql);

    let unmount = render(() => <FreshDashboard />).unmount;
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(mockSearchJql).toHaveBeenCalledTimes(1);

      // Logout within 20 s (at +5 s) resets lastJiraFetchStartedAt to 0 and tears down
      // coordinators without triggering a spurious Jira fetch during logout.
      await vi.advanceTimersByTimeAsync(5_000);
      triggerAuthCleared();
      await vi.advanceTimersByTimeAsync(0);
      expect(mockSearchJql).toHaveBeenCalledTimes(1);

      // Re-mount for the newly logged-in session and trigger the first post-login poll
      // within 20 s (mount with Jira disabled first so the deferred lastRefreshAt effect
      // itself is what exercises the reset lastJiraFetchStartedAt timestamp).
      unmount();
      freshConfig.updateJiraConfig({ enabled: false });
      unmount = render(() => <FreshDashboard />).unmount;
      await vi.advanceTimersByTimeAsync(0);
      expect(mockSearchJql).toHaveBeenCalledTimes(1);

      freshConfig.updateJiraConfig({ enabled: true });
      setLastRefreshAt(new Date());
      await vi.advanceTimersByTimeAsync(0);

      expect(mockSearchJql).toHaveBeenCalledTimes(2);
    } finally {
      unmount();
    }
  });

  it("retries Jira fetch on the first poll within 20 s if the initial mount fetch failed, and re-fetches on manual Refresh within 20 s", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-01T12:00:00Z"));

    const mockSearchJql = vi
      .fn()
      .mockRejectedValueOnce(new Error("Transient network failure"))
      .mockResolvedValue({
        issues: [],
        maxResults: 100,
        startAt: 0,
      });

    const { DashboardPage: FreshDashboard, setLastRefreshAt } = await setupJiraDedupeMocks(mockSearchJql);

    const { unmount, getByRole } = render(() => <FreshDashboard />);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(mockSearchJql).toHaveBeenCalledTimes(1);

      // First poll completes 5 s later -> retries because the mount fetch failed
      await vi.advanceTimersByTimeAsync(5_000);
      setLastRefreshAt(new Date());
      await vi.advanceTimersByTimeAsync(0);
      expect(mockSearchJql).toHaveBeenCalledTimes(2);

      // User clicks manual Refresh 3 s later (within 20 s of the successful retry) -> not suppressed
      await vi.advanceTimersByTimeAsync(3_000);
      const refreshBtn = getByRole("button", { name: /Refresh data/i });
      fireEvent.click(refreshBtn);
      await vi.advanceTimersByTimeAsync(0);
      expect(mockSearchJql).toHaveBeenCalledTimes(3);
    } finally {
      unmount();
    }
  });

  const makeJiraIssue = (id: string, key: string, summary: string) => ({
    id,
    key,
    fields: {
      summary,
      status: { name: "To Do", statusCategory: { key: "new", name: "To Do" } },
      priority: { name: "High", id: "2" },
      assignee: { displayName: "Test User" },
      project: { key: "PROJ", name: "Project" },
      updated: "2026-11-01T12:00:00.000+0000",
      created: "2026-11-01T10:00:00.000+0000",
      issuetype: { name: "Bug", subtask: false },
    },
  });

  it("shows a loading skeleton when the Jira tab is first opened, then its content", async () => {
    const mockSearchJql = vi.fn().mockResolvedValue({
      issues: [makeJiraIssue("101", "PROJ-1", "Assigned Issue")],
      maxResults: 100,
      startAt: 0,
    });

    const { DashboardPage: FreshDashboard, freshView } = await setupJiraDedupeMocks(mockSearchJql);
    freshView.setAllExpanded("jiraAssigned", true);

    const { unmount, getByRole, queryByRole, findByText } = render(() => <FreshDashboard />);
    try {
      expect(queryByRole("status", { name: "Loading Jira issues" })).toBeNull();

      fireEvent.click(getByRole("tab", { name: /Jira/ }));
      expect(getByRole("status", { name: "Loading Jira issues" })).toBeDefined();

      expect(await findByText("Assigned Issue", {}, { timeout: 3000 })).toBeDefined();
      expect(queryByRole("status", { name: "Loading Jira issues" })).toBeNull();
    } finally {
      unmount();
    }
  });

  it("loads the unopened Jira tab in the background when Jira is enabled", async () => {
    const loadJiraTab = vi.fn(() => ({ default: () => null }));
    vi.doMock(JIRA_TAB_PATH, loadJiraTab);
    const { DashboardPage: FreshDashboard } = await setupJiraDedupeMocks(vi.fn().mockResolvedValue({ issues: [] }));

    const { unmount } = render(() => <FreshDashboard />);
    try {
      await vi.waitFor(() => expect(loadJiraTab).toHaveBeenCalledTimes(1), { timeout: 3000 });
    } finally {
      unmount();
    }
  });

  it("does not load the Jira tab when Jira is disabled", async () => {
    const loadJiraTab = vi.fn(() => ({ default: () => null }));
    vi.doMock(JIRA_TAB_PATH, loadJiraTab);
    const { DashboardPage: FreshDashboard, freshConfig } = await setupJiraDedupeMocks(vi.fn());
    freshConfig.updateJiraConfig({ enabled: false });

    const { unmount } = render(() => <FreshDashboard />);
    try {
      await vi.dynamicImportSettled();
      expect(loadJiraTab).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });

  it("keeps the dashboard usable when the background load of the Jira tab fails", async () => {
    vi.doMock(JIRA_TAB_PATH, () => {
      throw new Error("chunk unavailable");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { DashboardPage: FreshDashboard } = await setupJiraDedupeMocks(vi.fn().mockResolvedValue({ issues: [] }));

    const { unmount, getByRole } = render(() => <FreshDashboard />);
    try {
      await vi.waitFor(
        () => expect(warn).toHaveBeenCalledWith("[dashboard] Jira tab chunk preload failed"),
        { timeout: 3000 },
      );
      expect(getByRole("tab", { name: /^Issues/ })).toBeDefined();
    } finally {
      unmount();
      warn.mockRestore();
    }
  });

  it("discards stale-scope issues and re-runs fetchJiraAssigned for the new scope when scope changes while a Jira fetch is in flight", async () => {
    let resolveFirstFetch!: (value: { issues: unknown[]; maxResults: number; startAt: number }) => void;
    let resolveSecondFetch!: (value: { issues: unknown[]; maxResults: number; startAt: number }) => void;
    const mockSearchJql = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstFetch = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecondFetch = resolve;
          }),
      );

    const { DashboardPage: FreshDashboard, freshView } = await setupJiraDedupeMocks(mockSearchJql);
    freshView.updateViewState({ lastActiveTab: "jiraAssigned" });
    freshView.setAllExpanded("jiraAssigned", true);

    const { unmount, queryByText, findByRole } = render(() => <FreshDashboard />);
    try {
      // The tab's own spinner (not the chunk skeleton) proves the tab is mounted for the checks below
      await findByRole("status", { name: "Loading Jira issues..." }, { timeout: 3000 });

      // Mount fetch is in flight for default "assigned" scope
      expect(mockSearchJql).toHaveBeenCalledTimes(1);
      expect(mockSearchJql.mock.calls[0][0]).toContain("assignee = currentUser()");

      // User switches scope to "reported" while the "assigned" fetch is still in flight
      freshView.setTabFilter("jiraAssigned", "scope", "reported");

      // Resolve the initial "assigned" fetch with a stale issue -> discarded and triggers a rerun for "reported"
      resolveFirstFetch({
        issues: [makeJiraIssue("101", "PROJ-1", "Stale Assigned Issue")],
        maxResults: 100,
        startAt: 0,
      });
      await new Promise((r) => setTimeout(r, 0));

      expect(mockSearchJql).toHaveBeenCalledTimes(2);
      expect(mockSearchJql.mock.calls[1][0]).toContain("reporter = currentUser()");
      expect(queryByText("Stale Assigned Issue")).toBeNull();

      // Resolve the "reported" fetch -> renders only the reported scope's issue
      resolveSecondFetch({
        issues: [makeJiraIssue("102", "PROJ-2", "Fresh Reported Issue")],
        maxResults: 100,
        startAt: 0,
      });
      await new Promise((r) => setTimeout(r, 0));

      expect(queryByText("Stale Assigned Issue")).toBeNull();
      expect(queryByText("Fresh Reported Issue")).not.toBeNull();
    } finally {
      unmount();
    }
  });

  it("clears jiraLoading if a pending scope-change rerun finds jiraClient() is null", async () => {
    let resolveFirstFetch!: (value: { issues: unknown[]; maxResults: number; startAt: number }) => void;
    const mockSearchJql = vi.fn().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirstFetch = resolve;
        }),
    );

    const { DashboardPage: FreshDashboard, freshConfig, freshView } = await setupJiraDedupeMocks(mockSearchJql);
    freshView.updateViewState({ lastActiveTab: "jiraAssigned" });
    freshView.setAllExpanded("jiraAssigned", true);

    const { unmount, queryByRole, findByRole } = render(() => <FreshDashboard />);
    try {
      expect(mockSearchJql).toHaveBeenCalledTimes(1);
      await findByRole("status", { name: "Loading Jira issues..." }, { timeout: 3000 });

      // Switch scope while in-flight, and switch authMethod to "token" (no email -> createJiraClient returns null)
      freshView.setTabFilter("jiraAssigned", "scope", "reported");
      freshConfig.updateJiraConfig({
        enabled: true,
        siteUrl: "https://test.atlassian.net",
        siteName: "Test Site",
        authMethod: "token",
      });

      resolveFirstFetch({
        issues: [],
        maxResults: 100,
        startAt: 0,
      });
      await new Promise((r) => setTimeout(r, 0));

      expect(mockSearchJql).toHaveBeenCalledTimes(1);
      expect(queryByRole("status")).toBeNull();
    } finally {
      unmount();
    }
  });

  it("calls loadEmojiMap on mount and lazily mounts CustomTabModal on first open with close and reopen support", async () => {
    const mockSearchJql = vi.fn().mockResolvedValue({
      issues: [],
      maxResults: 100,
      startAt: 0,
    });

    const {
      DashboardPage: FreshDashboard,
      freshConfig,
      mockLoadEmojiMap,
      mockCustomTabModalMount,
    } = await setupJiraDedupeMocks(mockSearchJql);

    freshConfig.updateConfig({
      selectedRepos: [{ owner: "octocat", name: "Hello-World", fullName: "octocat/Hello-World" }],
      customTabs: [
        {
          id: "team-prs",
          name: "Team PRs",
          baseType: "pullRequests",
          orgScope: ["octocat"],
          repoScope: [],
          filterPreset: {},
          exclusive: false,
        },
      ],
    });

    const { unmount, getByRole, queryByText, findByText, queryByTestId } = render(() => <FreshDashboard />);
    try {
      // loadEmojiMap is triggered once during onMount
      expect(mockLoadEmojiMap).toHaveBeenCalledTimes(1);

      // CustomTabModal is gated behind customTabModalEverOpened() and not mounted initially
      expect(mockCustomTabModalMount).not.toHaveBeenCalled();
      expect(queryByTestId("custom-tab-modal")).toBeNull();
      expect(queryByText("New Custom Tab")).toBeNull();

      // Clicking "+" in TabBar sets showCustomTabModal(true) -> customTabModalEverOpened(true) and lazily mounts modal
      fireEvent.click(getByRole("button", { name: /add custom tab/i }));
      expect(await findByText("New Custom Tab")).toBeDefined();
      expect(mockCustomTabModalMount).toHaveBeenCalledTimes(1);
      expect(queryByTestId("custom-tab-modal")).not.toBeNull();

      // Closing modal keeps it mounted (customTabModalEverOpened stays true) while setting open=false
      fireEvent.click(getByRole("button", { name: "Close Modal" }));
      expect(queryByText("New Custom Tab")).toBeNull();
      expect(queryByTestId("custom-tab-modal")).not.toBeNull();
      expect(mockCustomTabModalMount).toHaveBeenCalledTimes(1);

      // Reopening via custom tab Edit button in TabBar opens modal in edit mode without remounting
      fireEvent.click(getByRole("button", { name: /Edit Team PRs/i }));
      expect(await findByText("Edit Custom Tab: Team PRs")).toBeDefined();
      expect(mockCustomTabModalMount).toHaveBeenCalledTimes(1);

      // Closing resets editingTabId so reopening via "+" opens in create mode
      fireEvent.click(getByRole("button", { name: "Close Modal" }));
      expect(queryByText("Edit Custom Tab: Team PRs")).toBeNull();

      fireEvent.click(getByRole("button", { name: /add custom tab/i }));
      expect(await findByText("New Custom Tab")).toBeDefined();
    } finally {
      unmount();
    }
  });
});

// ── Merge queue controller wiring ─────────────────────────────────────────────

describe("DashboardPage — merge queue controller", () => {
  const CONTROLLER_PATH = "../../../src/app/lib/merge-queue-controller";
  const refreshData = (pullRequests: PullRequest[]): DashboardData => ({ issues: [], pullRequests, workflowRuns: [], errors: [] });

  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
    vi.doUnmock(CONTROLLER_PATH);
    vi.resetModules();
  });

  /** `loadModule` stands in for the chunk download; it runs on each import() attempt. */
  async function setup(loadModule?: () => Promise<void>) {
    vi.resetModules();
    const authClearCallbacks: (() => void)[] = [];
    const onFullRefresh = vi.fn();
    const destroy = vi.fn();
    const createMergeQueueController = vi.fn((_deps: MergeQueueControllerDeps) => ({ onFullRefresh, destroy }));
    let fetchAll: () => Promise<DashboardData> = () => Promise.reject(new Error("not mounted"));
    let onTargeted: (data: DashboardData, repos: string[], epoch: number) => void = () => {};
    const fetchAllData = vi.fn().mockResolvedValue(refreshData([]));

    vi.doMock("@solidjs/router", () => ({ useNavigate: () => vi.fn() }));
    vi.doMock("../../../src/app/stores/auth", () => ({
      clearAuth: vi.fn(),
      expireToken: vi.fn(),
      token: () => "fake-token",
      user: () => ({ login: "octocat", avatar_url: "", name: "Octocat" }),
      isAuthenticated: () => true,
      onAuthCleared: (cb: () => void) => { authClearCallbacks.push(cb); },
      DEP_META_STORAGE_KEY: "github-tracker:dep-meta",
      jiraAuth: () => null,
      isJiraAuthenticated: () => false,
      setJiraAuth: vi.fn(),
      clearJiraAuth: vi.fn(),
      ensureJiraTokenValid: vi.fn().mockResolvedValue(false),
      identityEpoch: () => 0,
    }));
    vi.doMock("../../../src/app/lib/dashboard-snapshot", () => ({
      loadSnapshot: vi.fn().mockResolvedValue(null),
      writeSnapshot: vi.fn().mockResolvedValue(false),
      clearSnapshotIfLogin: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("../../../src/app/services/github", () => ({
      getCoreRateLimit: () => null,
      getGraphqlRateLimit: () => null,
      getClient: () => null,
      fetchRateLimitDetails: vi.fn().mockResolvedValue(null),
      updateGraphqlRateLimit: vi.fn(),
      onApiRequest: vi.fn(),
    }));
    vi.doMock("../../../src/app/services/poll", () => ({
      fetchAllData,
      createPollCoordinator: (_interval: unknown, fetch: () => Promise<DashboardData>) => {
        fetchAll = fetch;
        return { isRefreshing: () => false, lastRefreshAt: () => null, manualRefresh: vi.fn(), destroy: vi.fn() };
      },
      createHotPollCoordinator: () => ({ destroy: vi.fn() }),
      createEventsPollCoordinator: (_u: unknown, _r: unknown, _f: unknown, onData: typeof onTargeted) => {
        onTargeted = onData;
        return { destroy: vi.fn() };
      },
      rebuildHotSets: vi.fn(),
      seedHotSetsFromTargeted: vi.fn(),
      clearHotSets: vi.fn(),
      getHotPollGeneration: () => 0,
      StaleIdentityError: class StaleIdentityError extends Error {},
    }));
    const chunkReload = { lazyWithReload: () => () => null, withManagedChunkImport: vi.fn() };
    chunkReload.withManagedChunkImport.mockImplementation(async (loader: () => Promise<unknown>) => {
      await loadModule?.();
      return loader();
    });
    vi.doMock("../../../src/app/lib/chunk-reload", () => chunkReload);
    vi.doMock(CONTROLLER_PATH, () => ({ createMergeQueueController }));

    const store = await import("../../../src/app/stores/merge-queue");
    const view = await import("../../../src/app/stores/view");
    const configStore = await import("../../../src/app/stores/config");
    const { default: Page } = await import("../../../src/app/components/dashboard/DashboardPage");
    view.resetViewState();
    configStore.resetConfig();
    return {
      Page, store, view, configStore, onFullRefresh, destroy, createMergeQueueController, chunkReload,
      poll: async (pullRequests: PullRequest[]) => {
        fetchAllData.mockResolvedValue(refreshData(pullRequests));
        await fetchAll();
      },
      targeted: (pullRequests: PullRequest[]) => onTargeted(refreshData(pullRequests), ["acme/widgets"], 0),
      signOut: () => { for (const cb of authClearCallbacks) cb(); },
    };
  }

  const settle = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

  it("creates the controller once and refreshes it after each dashboard refresh", async () => {
    const t = await setup();
    const { unmount } = render(() => <t.Page />);
    await vi.waitFor(() => expect(t.createMergeQueueController).toHaveBeenCalledTimes(1));
    expect(t.onFullRefresh).not.toHaveBeenCalled();
    await t.poll([makePullRequest({ id: 1 })]);
    expect(t.onFullRefresh).toHaveBeenCalledTimes(1);
    await settle();
    await t.poll([makePullRequest({ id: 1 })]);
    expect(t.onFullRefresh).toHaveBeenCalledTimes(2);
    unmount();
    expect(t.destroy).toHaveBeenCalledTimes(1);
  });

  it("refreshes once when loading finishes after the data arrived", async () => {
    let finish!: () => void;
    const t = await setup(() => new Promise<void>((resolve) => { finish = resolve; }));
    const { unmount } = render(() => <t.Page />);
    await t.poll([makePullRequest({ id: 1 })]);
    expect(t.onFullRefresh).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(t.onFullRefresh).toHaveBeenCalledTimes(1));
    unmount();
  });

  it("refreshes when the events poll adds an unknown pull request, not when it updates a known one", async () => {
    const t = await setup();
    const { unmount } = render(() => <t.Page />);
    await vi.waitFor(() => expect(t.createMergeQueueController).toHaveBeenCalled());
    const known = { id: 1, repoFullName: "acme/widgets" };
    await t.poll([makePullRequest(known)]);
    t.onFullRefresh.mockClear();
    t.targeted([makePullRequest({ ...known, title: "Renamed" })]);
    expect(t.onFullRefresh).not.toHaveBeenCalled();
    t.targeted([makePullRequest({ id: 2, repoFullName: "acme/widgets" })]);
    expect(t.onFullRefresh).toHaveBeenCalledTimes(1);
    t.onFullRefresh.mockClear();
    // Removing a PR (e.g. repo deselected or PR closed) also triggers a refresh.
    t.targeted([makePullRequest({ id: 2, repoFullName: "acme/widgets", state: "CLOSED" })]);
    expect(t.onFullRefresh).toHaveBeenCalledTimes(1);
    unmount();
  });

  it.each(["unmount", "sign-out"])("creates nothing when the chunk arrives after %s", async (how) => {
    let finish!: () => void;
    const t = await setup(() => new Promise<void>((resolve) => { finish = resolve; }));
    const { unmount } = render(() => <t.Page />);
    if (how === "unmount") unmount();
    else t.signOut();
    finish();
    await settle();
    await settle();
    expect(t.createMergeQueueController).not.toHaveBeenCalled();
    expect(t.store.mergeQueueState.loadFailed).toBe(false);
    if (how === "sign-out") unmount();
  });

  it("marks the load as failed and retries it on the next refresh", async () => {
    let attempts = 0;
    const t = await setup(() => (++attempts === 1 ? Promise.reject(new Error("chunk missing")) : Promise.resolve()));
    const { unmount } = render(() => <t.Page />);
    await vi.waitFor(() => expect(t.store.mergeQueueState.loadFailed).toBe(true));
    expect(warn).toHaveBeenCalled();
    expect(attempts).toBe(1);
    await t.poll([makePullRequest({ id: 1 })]);
    await vi.waitFor(() => expect(t.onFullRefresh).toHaveBeenCalledTimes(1));
    expect(attempts).toBe(2);
    unmount();
  });

  it("treats an undefined module as a failed load", async () => {
    const t = await setup();
    t.chunkReload.withManagedChunkImport.mockResolvedValue(undefined);
    const { unmount } = render(() => <t.Page />);
    await vi.waitFor(() => expect(t.store.mergeQueueState.loadFailed).toBe(true));
    unmount();
  });

  it("clears the store and destroys the controller on sign-out", async () => {
    const t = await setup();
    const { unmount } = render(() => <t.Page />);
    await vi.waitFor(() => expect(t.createMergeQueueController).toHaveBeenCalled());
    t.store.commitMergeQueueState({ queues: [], members: {}, watchedPrIds: { 1: true }, unreadableQueueIds: {}, updatedAt: 1, loadFailed: false });
    t.signOut();
    expect(t.store.mergeQueueState.updatedAt).toBeNull();
    expect(t.store.mergeQueueState.watchedPrIds).toEqual({});
    expect(t.destroy).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("gives the controller deduplicated repos and pinned pull requests", async () => {
    const t = await setup();
    const repo = (name: string) => ({ owner: "acme", name, fullName: `acme/${name}` });
    t.configStore.updateConfig({ selectedRepos: [repo("widgets")], upstreamRepos: [repo("widgets"), repo("gears")], enableTracking: true });
    t.view.updateViewState({
      trackedItems: [makeTrackedItem({ id: 7, type: "pullRequest" }), makeTrackedItem({ id: 8, type: "issue" })],
    });
    const { unmount } = render(() => <t.Page />);
    await vi.waitFor(() => expect(t.createMergeQueueController).toHaveBeenCalled());
    const deps = t.createMergeQueueController.mock.calls[0][0];
    expect(deps.getRepos().map((r) => r.fullName)).toEqual(["acme/widgets", "acme/gears"]);
    expect([...deps.getPinnedPrIds()]).toEqual([7]);
    expect(deps.getLogin()).toBe("octocat");
    expect(deps.getIntervalSec()).toBe(30);
    t.configStore.updateConfig({ enableTracking: false });
    expect(deps.getPinnedPrIds().size).toBe(0);
    unmount();
  });
});
