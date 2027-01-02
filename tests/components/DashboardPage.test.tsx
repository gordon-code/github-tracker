import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createSignal } from "solid-js";
import { render, screen, waitFor, fireEvent } from "@solidjs/testing-library";
import userEvent from "@testing-library/user-event";
import { makeIssue, makePullRequest, makeWorkflowRun, makeSecondaryRateLimitError } from "../helpers/index";
import type { DashboardData } from "../../src/app/services/poll";
import type { HotPRStatusUpdate, HotWorkflowRunUpdate } from "../../src/app/services/api";
import { GRAPHQL_BODY_FETCH_TIMEOUT_MS } from "../../src/app/services/api";
import { APPROVE_PR_MUTATION, MARK_PR_READY_MUTATION } from "../../src/shared/validation";

const mockLocationReplace = vi.fn();

// DashboardPage no longer uses useNavigate — it calls window.location.replace("/login").
// Mock window.location so we can assert on the replace call.
Object.defineProperty(window, "location", {
  configurable: true,
  writable: true,
  value: { replace: mockLocationReplace, href: "" },
});

// Header (rendered inside DashboardPage) uses useNavigate — provide a stub so
// the real router context is not required in unit tests.
vi.mock("@solidjs/router", () => ({
  useNavigate: () => vi.fn(),
}));

// Mock auth store — capture onAuthCleared callbacks so qa-4 can invoke them
let mockIdentityEpochValue = 0;
let mockUserValue: { login: string; avatar_url: string; name: string | null } | null = {
  login: "testuser",
  avatar_url: "",
  name: "Test User",
};
const authClearCallbacks: (() => void)[] = [];
vi.mock("../../src/app/stores/auth", () => ({
  clearAuth: vi.fn(),
  expireToken: vi.fn(),
  token: () => "fake-token",
  user: () => mockUserValue,
  isAuthenticated: () => true,
  onAuthCleared: vi.fn((cb: () => void) => {
    authClearCallbacks.push(() => {
      mockIdentityEpochValue++;
      cb();
    });
  }),
  DASHBOARD_STORAGE_KEY: "github-tracker:dashboard",
  DEP_META_STORAGE_KEY: "github-tracker:dep-meta",
  jiraAuth: vi.fn(() => null),
  isJiraAuthenticated: vi.fn(() => false),
  setJiraAuth: vi.fn(),
  clearJiraAuth: vi.fn(),
  ensureJiraTokenValid: vi.fn().mockResolvedValue(false),
  identityEpoch: () => mockIdentityEpochValue,
}));

vi.mock("../../src/app/lib/dashboard-snapshot", () => ({
  loadSnapshot: vi.fn().mockResolvedValue(null),
  writeSnapshot: vi.fn(),
  flushSnapshot: vi.fn().mockResolvedValue(undefined),
  clearSnapshot: vi.fn().mockResolvedValue(undefined),
  clearSnapshotIfLogin: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../src/app/services/jira-client", () => ({
  JiraClient: vi.fn(),
  JiraProxyClient: vi.fn(),
  JiraApiError: class JiraApiError extends Error {
    status: number;
    constructor(status: number, _body: unknown, message: string) {
      super(message);
      this.status = status;
    }
  },
  DEFAULT_FIELDS: ["summary", "status", "priority", "assignee", "project", "updated", "issuetype", "created"],
}));

vi.mock("../../src/app/services/jira-keys", () => ({
  detectAndLookupJiraKeys: vi.fn().mockResolvedValue(new Map()),
  clearJiraKeyCache: vi.fn(),
}));

// Mock github service (used by Header + DashboardPage org sync + approvePullRequest)
vi.mock("../../src/app/services/github", () => ({
  getCoreRateLimit: () => null,
  getGraphqlRateLimit: () => null,
  getClient: vi.fn(() => null),
  updateGraphqlRateLimit: vi.fn(),
}));

// Mock notifications lib
vi.mock("../../src/app/lib/notifications", () => ({
  detectNewItems: vi.fn(() => []),
  dispatchNotifications: vi.fn(),
  setNotifierGate: vi.fn(),
  markSeen: vi.fn(),
  isNotificationsInitialized: vi.fn(() => false),
  _resetNotificationState: vi.fn(),
}));

// Mock errors lib — return empty by default
vi.mock("../../src/app/lib/errors", () => ({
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

// Mock github-status lib with reactive signal so DashboardPage effects react to outage transitions
const [mockApiOutage, setMockApiOutage] = createSignal(false);
vi.mock("../../src/app/services/github-status", () => ({
  getGitHubStatus: vi.fn(() => null),
  isGitHubApiOutage: () => mockApiOutage(),
  fetchGitHubStatus: vi.fn(() => Promise.resolve()),
}));

// Its merge queue requests would add to the GraphQL calls counted here.
vi.mock("../../src/app/lib/merge-queue-controller", () => ({
  createMergeQueueController: () => ({ onFullRefresh: vi.fn(), destroy: vi.fn() }),
}));

// capturedFetchAll is populated by the createPollCoordinator mock each time
// the module is reset and DashboardPage re-mounts, creating a fresh coordinator.
let capturedFetchAll: (() => Promise<DashboardData>) | null = null;
let capturedOnOutagePaused: (() => void) | null = null;
// capturedOnHotData is populated by the createHotPollCoordinator mock
let capturedOnHotData: ((
  prUpdates: Map<number, HotPRStatusUpdate>,
  runUpdates: Map<number, HotWorkflowRunUpdate>,
  generation: number,
  epoch: number,
) => void) | null = null;
// capturedOnTargetedData is populated by the createEventsPollCoordinator mock
let capturedOnTargetedData: ((data: DashboardData, affectedRepos: string[], epoch: number) => void) | null = null;

// DashboardPage and pollService are imported dynamically after each vi.resetModules()
// so the module-level _coordinator variable is always fresh (null) per test.
let DashboardPage: typeof import("../../src/app/components/dashboard/DashboardPage").default;
let _resetHasFetchedFresh: typeof import("../../src/app/components/dashboard/DashboardPage")._resetHasFetchedFresh;
let DEP_BODY_FAILURE_COOLDOWN_MS: typeof import("../../src/app/components/dashboard/DashboardPage").DEP_BODY_FAILURE_COOLDOWN_MS;
let pollService: typeof import("../../src/app/services/poll");
let authStore: typeof import("../../src/app/stores/auth");
let viewStore: typeof import("../../src/app/stores/view");
let configStore: typeof import("../../src/app/stores/config");
let githubService: typeof import("../../src/app/services/github");
let errorsLib: typeof import("../../src/app/lib/errors");
let snapshotLib: typeof import("../../src/app/lib/dashboard-snapshot");
let notificationsLib: typeof import("../../src/app/lib/notifications");

beforeEach(async () => {
  localStorage.clear?.();
  mockIdentityEpochValue = 0;
  mockUserValue = { login: "testuser", avatar_url: "", name: "Test User" };
  // Reset module registry so DashboardPage's module-level _coordinator starts as null
  vi.resetModules();
  // Mutate in place (not reassign) to preserve the reference captured by vi.mock
  authClearCallbacks.length = 0;

  // Re-register mocks for the fresh module instances.
  // vi.doMock (not vi.mock) is the correct API for dynamic re-registration
  // after vi.resetModules(). vi.mock inside beforeEach is hoisted and will
  // become a hard error in a future Vitest version.
  vi.doMock("../../src/app/stores/auth", () => ({
    clearAuth: vi.fn(),
    expireToken: vi.fn(),
    token: () => "fake-token",
    user: () => mockUserValue,
    isAuthenticated: () => true,
    onAuthCleared: vi.fn((cb: () => void) => {
      authClearCallbacks.push(() => {
        mockIdentityEpochValue++;
        cb();
      });
    }),
    DASHBOARD_STORAGE_KEY: "github-tracker:dashboard",
    DEP_META_STORAGE_KEY: "github-tracker:dep-meta",
    jiraAuth: vi.fn(() => null),
    isJiraAuthenticated: vi.fn(() => false),
    setJiraAuth: vi.fn(),
    clearJiraAuth: vi.fn(),
    ensureJiraTokenValid: vi.fn().mockResolvedValue(false),
    identityEpoch: () => mockIdentityEpochValue,
  }));

  vi.doMock("../../src/app/services/poll", () => ({
    fetchAllData: vi.fn().mockResolvedValue({
      issues: [],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    }),
    createPollCoordinator: vi.fn().mockImplementation(
      (_getInterval: unknown, fetchAll: () => Promise<DashboardData>, options?: { onOutagePaused?: () => void }) => {
        capturedFetchAll = fetchAll;
        capturedOnOutagePaused = options?.onOutagePaused ?? null;
        // Invoke immediately so the dashboard fetches on mount.
        // .catch prevents unhandled rejection when auth error tests reject.
        void fetchAll().catch(() => {});
        return {
          isRefreshing: () => false,
          lastRefreshAt: () => null,
          manualRefresh: vi.fn(),
          markExternalRefresh: vi.fn(),
          destroy: vi.fn(),
        };
      }
    ),
    createHotPollCoordinator: vi.fn().mockImplementation(
      (_getInterval: unknown, onHotData: typeof capturedOnHotData) => {
        capturedOnHotData = onHotData;
        return { destroy: vi.fn() };
      }
    ),
    createEventsPollCoordinator: vi.fn().mockImplementation(
      (_getUsername: unknown, _trackedRepoNames: unknown, _isFullRefreshing: unknown, onTargetedData: typeof capturedOnTargetedData) => {
        capturedOnTargetedData = onTargetedData;
        return { destroy: vi.fn() };
      }
    ),
    rebuildHotSets: vi.fn(),
    seedHotSetsFromTargeted: vi.fn(),
    clearHotSets: vi.fn(),
    getHotPollGeneration: vi.fn().mockReturnValue(0),
    StaleIdentityError: class StaleIdentityError extends Error {
      constructor() {
        super("Stale identity");
        this.name = "StaleIdentityError";
      }
    },
  }));

  // Re-import with fresh module instances
  const dashboardModule = await import("../../src/app/components/dashboard/DashboardPage");
  DashboardPage = dashboardModule.default;
  _resetHasFetchedFresh = dashboardModule._resetHasFetchedFresh;
  DEP_BODY_FAILURE_COOLDOWN_MS = dashboardModule.DEP_BODY_FAILURE_COOLDOWN_MS;
  pollService = await import("../../src/app/services/poll");
  authStore = await import("../../src/app/stores/auth");
  viewStore = await import("../../src/app/stores/view");
  configStore = await import("../../src/app/stores/config");
  githubService = await import("../../src/app/services/github");
  errorsLib = await import("../../src/app/lib/errors");
  snapshotLib = await import("../../src/app/lib/dashboard-snapshot");
  notificationsLib = await import("../../src/app/lib/notifications");

  mockLocationReplace.mockClear();
  setMockApiOutage(false);
  capturedFetchAll = null;
  capturedOnOutagePaused = null;
  capturedOnHotData = null;
  capturedOnTargetedData = null;
  vi.mocked(authStore.clearAuth).mockClear();
  vi.mocked(authStore.expireToken).mockClear();
  vi.mocked(githubService.getClient).mockReset();
  vi.mocked(githubService.getClient).mockReturnValue(null);
  vi.mocked(errorsLib.pushError).mockClear();
  vi.mocked(errorsLib.pushNotification).mockClear();
  vi.mocked(errorsLib.dismissNotificationBySource).mockClear();
  vi.mocked(errorsLib.getNotifications).mockReturnValue([]);
  vi.mocked(snapshotLib.loadSnapshot).mockReset().mockResolvedValue(null);
  vi.mocked(snapshotLib.writeSnapshot).mockReset().mockResolvedValue(true);
  vi.mocked(snapshotLib.flushSnapshot).mockReset().mockResolvedValue(undefined);
  vi.mocked(snapshotLib.clearSnapshot).mockReset().mockResolvedValue(undefined);
  vi.mocked(notificationsLib.detectNewItems)
    .mockReset()
    .mockReturnValue({ issues: [], pullRequests: [], workflowRuns: [] });
  vi.mocked(notificationsLib.dispatchNotifications).mockReset();
  vi.mocked(pollService.fetchAllData).mockResolvedValue({
    issues: [],
    pullRequests: [],
    workflowRuns: [],
    errors: [],
  });
  // Reset view store to defaults
  viewStore.resetViewState();
  // Reset config store to defaults — prevents enableTracking, selectedRepos, etc. from leaking between tests
  configStore.resetConfig();
}, 30_000);

describe("DashboardPage — tab switching", () => {
  it("renders IssuesTab by default", () => {
    render(() => <DashboardPage />);
    // IssuesTab renders a SortDropdown with aria-label="Sort by"
    screen.getByLabelText("Sort by");
  });

  it("switches to PullRequestsTab when Pull Requests tab is clicked", async () => {
    const user = userEvent.setup();
    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    // PullRequestsTab tab is now active
    const prButton = screen.getByText("Pull Requests").closest("button");
    expect(prButton?.getAttribute("aria-selected")).toBe("true");
  });

  it("switches to ActionsTab when Actions tab is clicked", async () => {
    const user = userEvent.setup();
    render(() => <DashboardPage />);
    await user.click(screen.getByText("Actions"));
    // ActionsTab renders a "Show PR runs" checkbox — unique to that tab
    screen.getByText("Show PR runs");
    const actionsButton = screen.getByText("Actions").closest("button");
    expect(actionsButton?.getAttribute("aria-selected")).toBe("true");
  });

  it("Issues tab button has aria-selected=true on initial render", () => {
    render(() => <DashboardPage />);
    const issuesButton = screen.getByText("Issues").closest("button");
    expect(issuesButton?.getAttribute("aria-selected")).toBe("true");
  });

  it("clicking a tab removes aria-selected from previous tab", async () => {
    const user = userEvent.setup();
    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    const issuesButton = screen.getByText("Issues").closest("button");
    expect(issuesButton?.getAttribute("aria-selected")).toBe("false");
  });
});

describe("DashboardPage — footer", () => {
  it("renders Source, Guide, Privacy, and the v0.1.0+abcdef1 release link in the footer", () => {
    render(() => <DashboardPage />);

    const versionLink = screen.getByRole("link", { name: "v0.1.0+abcdef1" });
    expect(versionLink.getAttribute("href")).toBe(
      "https://github.com/gordon-code/github-tracker/releases",
    );
    expect(versionLink.getAttribute("target")).toBe("_blank");
    expect(versionLink.getAttribute("rel")).toBe("noopener noreferrer");

    const sourceLink = screen.getByRole("link", { name: "Source" });
    expect(sourceLink.getAttribute("href")).toBe("https://github.com/gordon-code/github-tracker");
    expect(sourceLink.getAttribute("target")).toBe("_blank");
    expect(sourceLink.getAttribute("rel")).toBe("noopener noreferrer");

    const guideLink = screen.getByRole("link", { name: "Guide" });
    expect(guideLink.getAttribute("href")).toBe(
      "https://github.com/gordon-code/github-tracker/blob/main/docs/USER_GUIDE.md",
    );
    expect(guideLink.getAttribute("target")).toBe("_blank");
    expect(guideLink.getAttribute("rel")).toBe("noopener noreferrer");

    const privacyLink = screen.getByRole("link", { name: "Privacy" });
    expect(privacyLink.getAttribute("href")).toBe("/privacy");
    expect(privacyLink.getAttribute("rel")).toBe("external");
  });
});

describe("DashboardPage — clock tick", () => {
  it("creates a 60s interval to keep relative time displays fresh", () => {
    const spy = vi.spyOn(globalThis, "setInterval");
    render(() => <DashboardPage />);
    expect(spy.mock.calls.some(([, ms]) => ms === 60_000)).toBe(true);
    spy.mockRestore();
  });

  it("clears the clock interval on unmount", () => {
    const setSpy = vi.spyOn(globalThis, "setInterval");
    const clearSpy = vi.spyOn(globalThis, "clearInterval");
    const { unmount } = render(() => <DashboardPage />);
    const clockCallIdx = setSpy.mock.calls.findIndex(([, ms]) => ms === 60_000);
    expect(clockCallIdx).not.toBe(-1);
    const clockIntervalId = setSpy.mock.results[clockCallIdx].value;
    unmount();
    expect(clearSpy).toHaveBeenCalledWith(clockIntervalId);
    setSpy.mockRestore();
    clearSpy.mockRestore();
  });
});

describe("DashboardPage — tab badge counts", () => {
  it("decrements issue badge on ignore and increments on un-ignore", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({ id: 1, title: "Issue A" }),
        makeIssue({ id: 2, title: "Issue B" }),
      ],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("2");
    });

    // Ignore one item — badge should decrement to 1
    viewStore.ignoreItem({ id: 1, type: "issue", repo: "owner/repo", title: "Issue A", ignoredAt: Date.now() });
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("1");
    });

    // Un-ignore — badge should increment back to 2
    viewStore.unignoreItem(1);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("2");
    });
  });

  it("decrements PR badge on ignore", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({ id: 10, title: "PR A" }),
        makePullRequest({ id: 11, title: "PR B" }),
        makePullRequest({ id: 12, title: "PR C" }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Pull Requests/ }).textContent?.replace(/\D+/g, "")).toBe("3");
    });

    viewStore.ignoreItem({ id: 10, type: "pullRequest", repo: "owner/repo", title: "PR A", ignoredAt: Date.now() });
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Pull Requests/ }).textContent?.replace(/\D+/g, "")).toBe("2");
    });

    // Un-ignore — badge should increment back to 3
    viewStore.unignoreItem(10);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Pull Requests/ }).textContent?.replace(/\D+/g, "")).toBe("3");
    });
  });

  it("decrements Actions badge on ignore and increments on un-ignore", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [],
      workflowRuns: [
        makeWorkflowRun({ id: 20, isPrRun: false }),
        makeWorkflowRun({ id: 21, isPrRun: false }),
      ],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Actions/ }).textContent?.replace(/\D+/g, "")).toBe("2");
    });

    viewStore.ignoreItem({ id: 20, type: "workflowRun", repo: "owner/repo", title: "CI", ignoredAt: Date.now() });
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Actions/ }).textContent?.replace(/\D+/g, "")).toBe("1");
    });

    // Un-ignore — badge should increment back to 2
    viewStore.unignoreItem(20);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Actions/ }).textContent?.replace(/\D+/g, "")).toBe("2");
    });
  });

  it("excludes PR-triggered runs from badge count by default", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [],
      workflowRuns: [
        makeWorkflowRun({ id: 20, isPrRun: false }),
        makeWorkflowRun({ id: 21, isPrRun: true }),
        makeWorkflowRun({ id: 22, isPrRun: true }),
      ],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Actions/ }).textContent?.replace(/\D+/g, "")).toBe("1");
    });
  });

  it("includes PR-triggered runs in badge count when showPrRuns is enabled", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [],
      workflowRuns: [
        makeWorkflowRun({ id: 20, isPrRun: false }),
        makeWorkflowRun({ id: 21, isPrRun: true }),
        makeWorkflowRun({ id: 22, isPrRun: true }),
      ],
      errors: [],
    });

    render(() => <DashboardPage />);
    // Default: showPrRuns=false — badge shows 1
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Actions/ }).textContent?.replace(/\D+/g, "")).toBe("1");
    });

    // Toggle on — badge should update to 3
    viewStore.updateViewState({ showPrRuns: true });
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Actions/ }).textContent?.replace(/\D+/g, "")).toBe("3");
    });
  });

  it("combines showPrRuns and ignore exclusions for Actions badge", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [],
      workflowRuns: [
        makeWorkflowRun({ id: 20, isPrRun: false }),
        makeWorkflowRun({ id: 21, isPrRun: true }),
        makeWorkflowRun({ id: 22, isPrRun: true }),
      ],
      errors: [],
    });
    viewStore.updateViewState({ showPrRuns: true });

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Actions/ }).textContent?.replace(/\D+/g, "")).toBe("3");
    });

    // Ignore one PR-triggered run — badge should drop to 2
    viewStore.ignoreItem({ id: 21, type: "workflowRun", repo: "owner/repo", title: "CI", ignoredAt: Date.now() });
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Actions/ }).textContent?.replace(/\D+/g, "")).toBe("2");
    });
  });

  it("filters badge counts by globalFilter repo", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({ id: 1, title: "Issue A", repoFullName: "org/alpha" }),
        makeIssue({ id: 2, title: "Issue B", repoFullName: "org/beta" }),
        makeIssue({ id: 3, title: "Issue C", repoFullName: "org/alpha" }),
      ],
      pullRequests: [
        makePullRequest({ id: 10, repoFullName: "org/alpha" }),
        makePullRequest({ id: 11, repoFullName: "org/beta" }),
      ],
      workflowRuns: [
        makeWorkflowRun({ id: 20, repoFullName: "org/alpha" }),
        makeWorkflowRun({ id: 21, repoFullName: "org/beta" }),
        makeWorkflowRun({ id: 22, repoFullName: "org/beta" }),
      ],
      errors: [],
    });
    // Set filter BEFORE render to avoid Kobalte Select onChange cascade in happy-dom
    viewStore.updateViewState({
      globalFilter: { org: null, repo: "org/alpha" },
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("2");
      expect(screen.getByRole("tab", { name: /Pull Requests/ }).textContent?.replace(/\D+/g, "")).toBe("1");
      expect(screen.getByRole("tab", { name: /Actions/ }).textContent?.replace(/\D+/g, "")).toBe("1");
    });
  });

  it("filters badge counts by globalFilter org only", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({ id: 1, repoFullName: "alpha/one" }),
        makeIssue({ id: 2, repoFullName: "beta/two" }),
        makeIssue({ id: 3, repoFullName: "alpha/three" }),
      ],
      pullRequests: [
        makePullRequest({ id: 10, repoFullName: "alpha/one" }),
        makePullRequest({ id: 11, repoFullName: "beta/two" }),
      ],
      workflowRuns: [
        makeWorkflowRun({ id: 20, repoFullName: "beta/two" }),
        makeWorkflowRun({ id: 21, repoFullName: "alpha/one" }),
      ],
      errors: [],
    });
    viewStore.updateViewState({
      globalFilter: { org: "alpha", repo: null },
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("2");
      expect(screen.getByRole("tab", { name: /Pull Requests/ }).textContent?.replace(/\D+/g, "")).toBe("1");
      expect(screen.getByRole("tab", { name: /Actions/ }).textContent?.replace(/\D+/g, "")).toBe("1");
    });
  });
});

describe("DashboardPage — data flow", () => {
  const selectRepos = (...fullNames: string[]): void => {
    configStore.updateConfig({
      selectedRepos: fullNames.map((fullName) => {
        const [owner, name] = fullName.split("/");
        return { owner, name, fullName };
      }),
    });
  };

  it("keeps previously loaded items when a secondary rate limit interrupts a refresh", async () => {
    selectRepos("owner/repo");
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({ id: 1, title: "Loaded issue alpha" }),
        makeIssue({ id: 2, title: "Loaded issue beta" }),
      ],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      screen.getByText("2 issues");
    });

    // The interrupted refresh only got as far as issue 2 (updated) and a new issue 3.
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({ id: 2, title: "Loaded issue beta (updated)" }),
        makeIssue({ id: 3, title: "New issue gamma" }),
      ],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
      rateLimitInterrupted: { graphql: true, rest: false },
    });
    await capturedFetchAll?.();

    await waitFor(() => {
      screen.getByText("3 issues");
    });

    // A clean refresh afterwards replaces the list as usual.
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [makeIssue({ id: 3, title: "New issue gamma" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await capturedFetchAll?.();

    await waitFor(() => {
      screen.getByText("1 issue");
    });
  });

  it("keeps previous workflow runs only for repos the REST-interrupted refresh skipped, and replaces issues", async () => {
    const user = userEvent.setup();
    selectRepos("owner/repo", "owner/other");
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [makeIssue({ id: 1, title: "Issue one" }), makeIssue({ id: 2, title: "Issue two" })],
      pullRequests: [],
      workflowRuns: [
        makeWorkflowRun({ id: 20, name: "CI pipeline", workflowId: 100 }),
        makeWorkflowRun({ id: 21, name: "Deploy job", workflowId: 101, repoFullName: "owner/other" }),
      ],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("2");
    });
    await user.click(screen.getByText("Actions"));
    await user.click(await screen.findByText("owner/repo"));
    await user.click(await screen.findByText("owner/other"));
    await waitFor(() => {
      expect(screen.getAllByText("CI pipeline").length).toBeGreaterThan(0);
      expect(screen.getAllByText("Deploy job").length).toBeGreaterThan(0);
    });

    // REST was cut short: owner/repo returned a new run set, owner/other was skipped.
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [makeIssue({ id: 3, title: "Issue three" })],
      pullRequests: [],
      workflowRuns: [makeWorkflowRun({ id: 22, name: "Lint job", workflowId: 102 })],
      errors: [],
      rateLimitInterrupted: { graphql: false, rest: true },
    });
    await capturedFetchAll?.();

    await waitFor(() => {
      expect(screen.getAllByText("Lint job").length).toBeGreaterThan(0);
      // owner/repo's fetched runs are authoritative, so its old run is dropped.
      expect(screen.queryByText("CI pipeline")).toBeNull();
      // owner/other returned nothing, so its previous run is kept.
      expect(screen.getAllByText("Deploy job").length).toBeGreaterThan(0);
      // Issues were not interrupted, so they are replaced rather than merged (2 -> 1).
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("1");
    });
  });

  it("drops previously loaded items from repos that are no longer polled when merging an interrupted refresh", async () => {
    selectRepos("owner/repo", "owner/gone");
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({ id: 1, title: "Kept issue" }),
        makeIssue({ id: 2, title: "Deselected issue", repoFullName: "owner/gone" }),
      ],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("2");
    });

    selectRepos("owner/repo");
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [makeIssue({ id: 3, title: "New issue" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
      rateLimitInterrupted: { graphql: true, rest: false },
    });
    await capturedFetchAll?.();

    await waitFor(() => {
      // Issue 1 (still polled) is kept, issue 2 (deselected repo) is dropped, issue 3 is new.
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("2");
    });
  });

  it("stops keeping previous items after 3 interrupted refreshes in a row", async () => {
    selectRepos("owner/repo");
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [makeIssue({ id: 1, title: "Issue one" }), makeIssue({ id: 2, title: "Issue two" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("2");
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [makeIssue({ id: 3, title: "Issue three" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
      rateLimitInterrupted: { graphql: true, rest: false },
    });
    for (let i = 0; i < 3; i++) await capturedFetchAll?.();
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("3");
    });

    // The 4th consecutive interrupted refresh shows only what was fetched.
    await capturedFetchAll?.();
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("1");
    });
  });

  it("applies deselected-repo filtering and the 4th-interruption cap even when an interrupted refresh returns no items", async () => {
    selectRepos("owner/repo", "owner/gone");
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({ id: 1, title: "Still polled" }),
        makeIssue({ id: 2, title: "From deselected repo", repoFullName: "owner/gone" }),
      ],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("2");
    });

    // Deselect owner/gone, then return an all-empty rate-limited response.
    selectRepos("owner/repo");
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [],
      workflowRuns: [],
      errors: [{ repo: "light-batch-1/1", statusCode: 403, message: "secondary rate limit", retryable: false, secondaryRateLimit: true }],
      rateLimitInterrupted: { graphql: true, rest: false },
    });
    await capturedFetchAll?.();
    await waitFor(() => {
      // owner/gone is dropped immediately; owner/repo is kept for up to 3 interruptions.
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("1");
    });

    // 2nd and 3rd consecutive all-empty interruptions still keep owner/repo's issue.
    await capturedFetchAll?.();
    await capturedFetchAll?.();
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("1");
    });

    // 4th consecutive all-empty interruption expires stale data instead of keeping it indefinitely.
    await capturedFetchAll?.();
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("0");
    });
  });

  it("keeps stale dashboard data on an all-empty response when a non-rate-limit error occurs alongside a cross-scope rate limit", async () => {
    selectRepos("owner/repo");
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [makeIssue({ id: 1, title: "Loaded issue" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("1");
    });

    // REST was rate-limited while GraphQL failed with a 502 returning no issues/PRs.
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [],
      workflowRuns: [],
      errors: [
        { repo: "light-batch-1/1", statusCode: 502, message: "Bad Gateway", retryable: true },
        { repo: "workflow-runs", statusCode: 403, message: "secondary rate limit", retryable: false, secondaryRateLimit: true },
      ],
      rateLimitInterrupted: { graphql: false, rest: true },
    });
    await capturedFetchAll?.();
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("1");
    });
  });

  it("does not prune open tracked items when a clean recovery refresh follows an all-empty rate-limited refresh", async () => {
    selectRepos("owner/repo");
    configStore.updateConfig({ enableTracking: true });
    viewStore.updateViewState({
      trackedItems: [
        {
          id: 1,
          type: "issue",
          source: "github",
          repoFullName: "owner/repo",
          number: 1,
          title: "Open tracked issue",
          htmlUrl: "https://github.com/owner/repo/issues/1",
          addedAt: Date.now(),
        },
      ],
    });

    // Cold-start all-empty interrupted refresh followed by a clean recovery returning Issue #1.
    vi.mocked(pollService.fetchAllData).mockResolvedValueOnce({
      issues: [],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
      rateLimitInterrupted: { graphql: true, rest: false },
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("0");
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValueOnce({
      issues: [makeIssue({ id: 1, title: "Open tracked issue" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await capturedFetchAll?.();
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("1");
    });
    expect(viewStore.viewState.trackedItems.map((t) => t.id)).toEqual([1]);
  });

  it("does not overwrite loaded issues during phase-1 progressive render when PRs are empty", async () => {
    selectRepos("owner/repo");
    vi.mocked(pollService.fetchAllData).mockResolvedValueOnce({
      issues: [
        makeIssue({ id: 1, title: "Existing issue one" }),
        makeIssue({ id: 2, title: "Existing issue two" }),
      ],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("2");
    });

    // Next refresh fires phase-1 with only a truncated issue list before finishing rate-limited.
    vi.mocked(pollService.fetchAllData).mockImplementationOnce(async (onLightData) => {
      const partial = [makeIssue({ id: 2, title: "Existing issue two" })];
      onLightData?.({
        issues: partial,
        pullRequests: [],
        workflowRuns: [],
        errors: [],
      });
      return {
        issues: partial,
        pullRequests: [],
        workflowRuns: [],
        errors: [],
        rateLimitInterrupted: { graphql: true, rest: false },
      };
    });

    await capturedFetchAll?.();
    await waitFor(() => {
      // Issue 1 must still be preserved by the phase-2 merge instead of truncated by phase-1.
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("2");
    });
  });

  it("replaces workflow runs but keeps previous issues when only the GraphQL scope was interrupted", async () => {
    const user = userEvent.setup();
    selectRepos("owner/repo");
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [makeIssue({ id: 1, title: "Issue one" }), makeIssue({ id: 2, title: "Issue two" })],
      pullRequests: [],
      workflowRuns: [
        makeWorkflowRun({ id: 20, name: "CI pipeline", workflowId: 100 }),
        makeWorkflowRun({ id: 21, name: "Deploy job", workflowId: 101 }),
      ],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("2");
    });
    await user.click(screen.getByText("Actions"));
    await user.click(await screen.findByText("owner/repo"));
    await waitFor(() => {
      expect(screen.getAllByText("CI pipeline").length).toBeGreaterThan(0);
    });

    // GraphQL was cut short; REST completed with a different set of runs.
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [makeIssue({ id: 3, title: "Issue three" })],
      pullRequests: [],
      workflowRuns: [makeWorkflowRun({ id: 22, name: "Lint job", workflowId: 102 })],
      errors: [],
      rateLimitInterrupted: { graphql: true, rest: false },
    });
    await capturedFetchAll?.();

    await waitFor(() => {
      expect(screen.getAllByText("Lint job").length).toBeGreaterThan(0);
      // Runs come from the completed REST fetch, so earlier runs are dropped, not merged.
      expect(screen.queryByText("CI pipeline")).toBeNull();
      expect(screen.queryByText("Deploy job")).toBeNull();
      // Issues were interrupted, so previous ones are kept (2 + 1 new).
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent?.replace(/\D+/g, "")).toBe("3");
    });
  });

  it("passes fetched issues to IssuesTab", async () => {
    const issues = [
      makeIssue({ id: 1, title: "Fetched issue alpha" }),
      makeIssue({ id: 2, title: "Fetched issue beta" }),
    ];
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues,
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      // Repo group header visible (groups start collapsed — verify data reached the tab)
      screen.getByText("owner/repo");
      screen.getByText("2 issues");
    });
  });

  it("passes fetched pull requests to PullRequestsTab", async () => {
    const user = userEvent.setup();
    const pullRequests = [
      makePullRequest({ id: 10, title: "Fetched PR one" }),
      makePullRequest({ id: 11, title: "Fetched PR two" }),
    ];
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests,
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => {
      // Repo group header visible (groups start collapsed — verify data reached the tab)
      screen.getByText("owner/repo");
      screen.getByText("2 PRs");
    });
  });

  it("passes fetched workflow runs to ActionsTab", async () => {
    const user = userEvent.setup();
    const workflowRuns = [
      makeWorkflowRun({ id: 20, name: "CI pipeline", workflowId: 100 }),
      makeWorkflowRun({ id: 21, name: "Deploy job", workflowId: 101 }),
    ];
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [],
      workflowRuns,
      errors: [],
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Actions"));
    await waitFor(() => {
      // ActionsTab shows repo group header (collapsed by default)
      expect(screen.getByText("owner/repo")).toBeTruthy();
    });
    // Expand the repo group to see workflow cards
    await user.click(screen.getByText("owner/repo"));
    await waitFor(() => {
      // Workflow cards visible after expansion
      expect(screen.getAllByText("CI pipeline").length).toBeGreaterThan(0);
      expect(screen.getAllByText("Deploy job").length).toBeGreaterThan(0);
    });
  });

  it("shows loading state while initial fetch is in progress", () => {
    // Override coordinator to NOT immediately invoke fetchAll (loading stays true)
    vi.mocked(pollService.createPollCoordinator).mockReturnValue({
      isRefreshing: () => true,
      lastRefreshAt: () => null,
      manualRefresh: vi.fn(),
      markExternalRefresh: vi.fn(),
      destroy: vi.fn(),
    });
    // fetchAllData never resolves
    vi.mocked(pollService.fetchAllData).mockReturnValue(new Promise(() => {}));

    render(() => <DashboardPage />);
    // IssuesTab loading skeleton uses role="status"
    screen.getByRole("status");
  });

});

describe("DashboardPage — auth error handling", () => {
  // pollFetch re-throws after handling auth errors; suppress the expected
  // unhandled rejection noise that escapes via `void fetchAll()` in the mock.
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it("does not call expireToken, clearAuth, or redirect directly on 401 error (handled centrally in github.ts hook)", async () => {
    const err401 = Object.assign(new Error("Unauthorized"), { status: 401 });
    vi.mocked(pollService.fetchAllData).mockRejectedValue(err401);

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(pollService.fetchAllData).toHaveBeenCalled();
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(authStore.expireToken).not.toHaveBeenCalled();
    expect(authStore.clearAuth).not.toHaveBeenCalled();
    expect(mockLocationReplace).not.toHaveBeenCalled();
  });

  it("does not call expireToken or clearAuth for non-401 errors", async () => {
    const err500 = Object.assign(new Error("Server Error"), { status: 500 });
    vi.mocked(pollService.fetchAllData).mockRejectedValue(err500);

    render(() => <DashboardPage />);
    // Flush all pending microtasks so the rejected promise settles
    await Promise.resolve();
    await Promise.resolve();
    expect(authStore.expireToken).not.toHaveBeenCalled();
    expect(authStore.clearAuth).not.toHaveBeenCalled();
    expect(mockLocationReplace).not.toHaveBeenCalledWith("/login");
  });
});

describe("DashboardPage — onAuthCleared integration", () => {
  it("onAuthCleared callback destroys coordinator and resets data", async () => {
    const issues = [makeIssue({ id: 1, title: "Should be cleared" })];
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues,
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    // Track the coordinator mock returned by createPollCoordinator
    const mockDestroy = vi.fn();
    vi.mocked(pollService.createPollCoordinator).mockImplementation(
      (_getInterval: unknown, fetchAll: () => Promise<DashboardData>) => {
        capturedFetchAll = fetchAll;
        void fetchAll().catch(() => {});
        return {
          isRefreshing: () => false,
          lastRefreshAt: () => null,
          manualRefresh: vi.fn(),
          markExternalRefresh: vi.fn(),
          destroy: mockDestroy,
        };
      }
    );

    render(() => <DashboardPage />);
    await waitFor(() => {
      // Repo group header visible (collapsed — verify data reached the tab)
      screen.getByText("owner/repo");
      screen.getByText("1 issue");
    });

    // DashboardPage registered an onAuthCleared callback at module scope.
    // Invoking it simulates what clearAuth() does on logout.
    expect(authClearCallbacks.length).toBeGreaterThan(0);
    for (const cb of authClearCallbacks) cb();

    // The coordinator's destroy() should have been called
    expect(mockDestroy).toHaveBeenCalled();

    // Dashboard data should be cleared — no stale repo groups visible
    await waitFor(() => {
      expect(screen.queryByText("1 issue")).toBeNull();
    });
  });
});

describe("DashboardPage — scroll preservation on poll refresh", () => {
  // With keyed reconcile(items, { key: "id", merge: true }) and repo groups keyed
  // by repoFullName, store writes update items in place without replacing DOM
  // nodes, so scroll position is preserved without compensation. These tests assert
  // that repo group and row DOM nodes survive both full-poll and targeted refreshes.
  it("preserves issue row and repo group DOM nodes when a poll refresh returns fresh arrays", async () => {
    viewStore.setAllExpanded("issues", true);
    let pollCount = 0;
    vi.mocked(pollService.fetchAllData).mockImplementation(() => {
      pollCount++;
      return Promise.resolve({
        issues: [
          makeIssue({
            id: 1,
            number: 1,
            title: "Scroll test issue",
            repoFullName: "owner/repo",
            comments: pollCount,
          }),
        ],
        pullRequests: [],
        workflowRuns: [],
        errors: [],
      });
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      screen.getByText("Scroll test issue");
    });

    const groupNodeBefore = document.querySelector('[data-repo-group="owner/repo"]');
    const rowNodeBefore = screen.getByText("Scroll test issue").closest('[role="listitem"]');
    expect(groupNodeBefore).not.toBeNull();
    expect(rowNodeBefore).not.toBeNull();

    if (capturedFetchAll) {
      await capturedFetchAll();
    }

    const groupNodeAfter = document.querySelector('[data-repo-group="owner/repo"]');
    const rowNodeAfter = screen.getByText("Scroll test issue").closest('[role="listitem"]');
    expect(groupNodeAfter).toBe(groupNodeBefore);
    expect(rowNodeAfter).toBe(rowNodeBefore);
  });

  it("preserves issue row and repo group DOM nodes across a targeted refresh", async () => {
    viewStore.setAllExpanded("issues", true);
    vi.mocked(pollService.fetchAllData).mockImplementation(() =>
      Promise.resolve({
        issues: [
          makeIssue({ id: 1, number: 1, title: "Targeted issue", repoFullName: "owner/repo", comments: 1 }),
          makeIssue({ id: 2, number: 2, title: "Unaffected issue", repoFullName: "owner/other", comments: 1 }),
        ],
        pullRequests: [],
        workflowRuns: [],
        errors: [],
      }),
    );

    render(() => <DashboardPage />);
    await waitFor(() => {
      screen.getByText("Targeted issue");
      screen.getByText("Unaffected issue");
    });

    const targetedRowBefore = screen.getByText("Targeted issue").closest('[role="listitem"]');
    const unaffectedRowBefore = screen.getByText("Unaffected issue").closest('[role="listitem"]');
    expect(targetedRowBefore).not.toBeNull();
    expect(unaffectedRowBefore).not.toBeNull();

    expect(capturedOnTargetedData).not.toBeNull();
    capturedOnTargetedData!(
      {
        issues: [
          makeIssue({ id: 1, number: 1, title: "Targeted issue", repoFullName: "owner/repo", comments: 5 }),
        ],
        pullRequests: [],
        workflowRuns: [],
        errors: [],
      },
      ["owner/repo"],
      mockIdentityEpochValue,
    );

    const targetedRowAfter = screen.getByText("Targeted issue").closest('[role="listitem"]');
    const unaffectedRowAfter = screen.getByText("Unaffected issue").closest('[role="listitem"]');
    expect(targetedRowAfter).toBe(targetedRowBefore);
    expect(unaffectedRowAfter).toBe(unaffectedRowBefore);
  });
});

describe("DashboardPage — onHotData integration", () => {
  it("applies hot poll PR status updates to the store", async () => {
    const testPR = makePullRequest({
      id: 42,
      checkStatus: "pending",
      state: "OPEN",
      reviewDecision: null,
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [testPR],
      workflowRuns: [],
      errors: [],
    });
    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(capturedOnHotData).not.toBeNull();
    });

    // Verify initial state shows pending (collapsed summary shows "1 PR" with pending count)
    const user = userEvent.setup();
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => {
      screen.getByText("1 PR");
    });

    // Simulate hot poll returning a status update (generation=0 matches default mock)
    const prUpdates = new Map([[42, {
      state: "OPEN" as const,
      checkStatus: "success" as const,
      mergeStateStatus: "CLEAN",
      reviewDecision: "APPROVED" as const,
    }]]);
    capturedOnHotData!(prUpdates, new Map(), 0, mockIdentityEpochValue);

    // Expand the repo to verify the StatusDot updated
    await user.click(screen.getByText("owner/repo"));
    await waitFor(() => {
      expect(screen.getByLabelText("All checks passed")).toBeTruthy();
    });
  });

  it("updates autoMergeMethod, headSha, viewerReviewRequested, viewerLatestReviewState, and reviewerLogins via real onHotData callback", async () => {
    const initialSha = "1111111111111111111111111111111111111111";
    const updatedSha = "2222222222222222222222222222222222222222";
    const teamRequestedPR = makePullRequest({
      id: 49,
      number: 49,
      title: "Team review PR",
      repoFullName: "owner/repo",
      userLogin: "otheruser",
      state: "OPEN",
      draft: false,
      enriched: true,
      nodeId: "PR_kwDOtest0049",
      headSha: initialSha,
      checkStatus: "pending",
      reviewDecision: null,
      autoMergeMethod: null,
      viewerReviewRequested: true,
      viewerLatestReviewState: null,
      reviewerLogins: [],
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [teamRequestedPR],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(capturedOnHotData).not.toBeNull();
    });

    const user = userEvent.setup();
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => screen.getByText("owner/repo"));
    await user.click(screen.getByText("owner/repo"));

    // Hot poll 1: sets autoMergeMethod: "SQUASH", updates headSha, and preserves team viewerReviewRequested: true
    capturedOnHotData!(
      new Map([[49, {
        state: "OPEN" as const,
        checkStatus: "success" as const,
        mergeStateStatus: "BLOCKED",
        reviewDecision: "REVIEW_REQUIRED" as const,
        headSha: updatedSha,
        autoMergeMethod: "SQUASH" as const,
        viewerReviewRequested: false,
        viewerLatestReviewState: null,
      }]]),
      new Map(),
      0,
      mockIdentityEpochValue
    );

    await waitFor(() => {
      expect(screen.getByTestId("auto-merge-badge")).toBeTruthy();
      expect(screen.getByText("Review needed")).toBeTruthy();
      expect(screen.getByLabelText("Approve #49 Team review PR")).toBeTruthy();
    });

    // Hot poll 2: viewer approves -> viewerLatestReviewState: "APPROVED" clears viewerReviewRequested and hides Approve button
    capturedOnHotData!(
      new Map([[49, {
        state: "OPEN" as const,
        checkStatus: "success" as const,
        mergeStateStatus: "CLEAN",
        reviewDecision: "APPROVED" as const,
        headSha: updatedSha,
        autoMergeMethod: "SQUASH" as const,
        viewerReviewRequested: false,
        viewerLatestReviewState: "APPROVED" as const,
      }]]),
      new Map(),
      0,
      mockIdentityEpochValue
    );

    await waitFor(() => {
      expect(screen.getByText("Approved")).toBeTruthy();
      expect(screen.queryByLabelText("Approve #49 Team review PR")).toBeNull();
    });
  });

  it("discards stale hot poll updates when generation mismatches", async () => {
    const testPR = makePullRequest({
      id: 43,
      checkStatus: "running",
      state: "OPEN",
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [testPR],
      workflowRuns: [],
      errors: [],
    });
    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(capturedOnHotData).not.toBeNull();
    });

    const user = userEvent.setup();
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => {
      screen.getByText("1 PR");
    });

    // Expand repo to see StatusDot
    await user.click(screen.getByText("owner/repo"));
    await waitFor(() => {
      expect(screen.getByLabelText("Checks in progress")).toBeTruthy();
    });

    // Send update with stale generation (999 !== mock default of 0)
    const prUpdates = new Map([[43, {
      state: "OPEN" as const,
      checkStatus: "success" as const,
      mergeStateStatus: "CLEAN",
      reviewDecision: null,
    }]]);
    capturedOnHotData!(prUpdates, new Map(), 999, mockIdentityEpochValue);

    // PR should still show pending — stale update was discarded
    expect(screen.getByLabelText("Checks in progress")).toBeTruthy();
    expect(screen.queryByLabelText("All checks passed")).toBeNull();
  });

  it("applies hot poll workflow run updates via onHotData", async () => {
    // Verify the run-update path of the onHotData callback by confirming
    // the store mutation. The PR-update test above already validates the
    // produce() mechanism; this test covers the parallel run-update loop.
    const testRun = makeWorkflowRun({
      id: 100,
      status: "in_progress",
      conclusion: null,
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [],
      workflowRuns: [testRun],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(capturedOnHotData).not.toBeNull();
    });

    // Switch to Actions tab — the run appears in a collapsed repo group
    const user = userEvent.setup();
    await user.click(screen.getByText("Actions"));
    await waitFor(() => {
      // Collapsed summary shows "1 workflow"
      expect(screen.getByText(/1 workflow/)).toBeTruthy();
    });

    // Simulate hot poll completing the run
    const runUpdates = new Map([[100, {
      id: 100,
      status: "completed",
      conclusion: "success",
      updatedAt: "2026-03-29T12:00:00Z",
      completedAt: "2026-03-29T12:00:00Z",
    }]]);
    capturedOnHotData!(new Map(), runUpdates, 0, mockIdentityEpochValue);

    // The store was mutated — the collapsed summary still shows "1 workflow"
    // (the run count doesn't change, only the status), confirming the
    // callback executed without error. The PR test above fully validates
    // the produce() mechanism; this confirms the run path is wired.
    expect(screen.getByText(/1 workflow/)).toBeTruthy();
  });

  it("splices terminal (MERGED) PR from store via capturedOnHotData", async () => {
    const testPR = makePullRequest({
      id: 99,
      checkStatus: "pending",
      state: "OPEN",
      reviewDecision: null,
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [testPR],
      workflowRuns: [],
      errors: [],
    });
    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(capturedOnHotData).not.toBeNull();
    });

    const user = userEvent.setup();
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => {
      screen.getByText("1 PR");
    });

    const prUpdates = new Map([[99, {
      state: "MERGED" as const,
      checkStatus: "success" as const,
      mergeStateStatus: "CLEAN",
      reviewDecision: null,
    }]]);
    capturedOnHotData!(prUpdates, new Map(), 0, mockIdentityEpochValue);

    await waitFor(() => {
      expect(screen.queryByText("1 PR")).toBeNull();
    });
  });
});

describe("DashboardPage — tracked tab", () => {
  it("renders Tracked tab when enableTracking is true", () => {
    configStore.updateConfig({ enableTracking: true });
    render(() => <DashboardPage />);
    expect(screen.getByText("Tracked")).toBeTruthy();
  });

  it("does not render Tracked tab when enableTracking is false", () => {
    configStore.updateConfig({ enableTracking: false });
    render(() => <DashboardPage />);
    expect(screen.queryByText("Tracked")).toBeNull();
  });

  it("Tracked tab badge shows count equal to trackedItems length", async () => {
    configStore.updateConfig({ enableTracking: true });
    viewStore.updateViewState({
      trackedItems: [{
        id: 42,
        number: 7,
        type: "issue" as const,
        source: "github" as const,
        repoFullName: "owner/repo",
        title: "Tracked issue",
        addedAt: Date.now(),
      }],
    });
    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Tracked/ }).textContent?.replace(/\D+/g, "")).toBe("1");
    });
  });

  function mockClosedPin(id: number) {
    const graphql = vi.fn().mockResolvedValue({ r0: { item: { databaseId: id, state: "CLOSED" } } });
    vi.mocked(githubService.getClient).mockReturnValue({ graphql } as unknown as ReturnType<typeof githubService.getClient>);
    return graphql;
  }

  it("prunes a verified closed issue missing from monitor-all", async () => {
    const lookup = mockClosedPin(999);
    render(() => <DashboardPage />);
    configStore.updateConfig({
      enableTracking: true,
      selectedRepos: [{ owner: "org", name: "repo", fullName: "org/repo" }],
      monitoredRepos: [{ owner: "org", name: "repo", fullName: "org/repo" }],
    });
    viewStore.updateViewState({
      trackedItems: [{
        id: 999,
        number: 99,
        type: "issue" as const,
        source: "github" as const,
        repoFullName: "org/repo",
        title: "Will be pruned",
        addedAt: Date.now(),
      }],
    });
    _resetHasFetchedFresh(true);

    // Even a complete monitor-all search can miss an open issue.
    if (capturedFetchAll) {
      vi.mocked(pollService.fetchAllData).mockResolvedValue({
        issues: [],
        pullRequests: [],
        workflowRuns: [],
        errors: [],
      });
      await capturedFetchAll();
    }

    expect(lookup).toHaveBeenCalledOnce();
    expect(viewStore.viewState.trackedItems.length).toBe(0);
  });

  it("does not prune tracked items after a refresh interrupted by a secondary rate limit", async () => {
    // Item 998 is absent only because its search chunk was skipped — no error entries.
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
      rateLimitInterrupted: { graphql: true, rest: false },
    });
    render(() => <DashboardPage />);
    // Let the initial (interrupted) fetch land before tracking anything.
    await waitFor(() => {
      expect(pollService.fetchAllData).toHaveBeenCalledTimes(1);
    });
    await capturedFetchAll?.();
    configStore.updateConfig({
      enableTracking: true,
      selectedRepos: [{ owner: "org", name: "repo", fullName: "org/repo" }],
    });
    viewStore.updateViewState({
      trackedItems: [{
        id: 998,
        number: 98,
        type: "issue" as const,
        source: "github" as const,
        repoFullName: "org/repo",
        title: "Skipped by the rate limit",
        addedAt: Date.now(),
      }],
    });
    _resetHasFetchedFresh(true);
    await capturedFetchAll?.();

    expect(viewStore.viewState.trackedItems.map((t) => t.id)).toEqual([998]);
  });

  it("does not prune tracked items while search results are truncated, and prunes again once they are complete", async () => {
    const lookup = mockClosedPin(997);
    const data = { issues: [], pullRequests: [], workflowRuns: [], errors: [] };
    vi.mocked(pollService.fetchAllData).mockResolvedValue({ ...data, resultsTruncated: true });
    render(() => <DashboardPage />);
    await capturedFetchAll?.();
    configStore.updateConfig({
      enableTracking: true,
      selectedRepos: [{ owner: "org", name: "repo", fullName: "org/repo" }],
    });
    viewStore.updateViewState({
      trackedItems: [{
        id: 997,
        number: 97,
        type: "issue" as const,
        source: "github" as const,
        repoFullName: "org/repo",
        title: "Beyond the search window",
        addedAt: Date.now(),
      }],
    });
    await capturedFetchAll?.();
    expect(viewStore.viewState.trackedItems.map((t) => t.id)).toEqual([997]);
    expect(lookup).not.toHaveBeenCalled();

    vi.mocked(pollService.fetchAllData).mockResolvedValue(data);
    await capturedFetchAll?.();
    await waitFor(() => {
      expect(viewStore.viewState.trackedItems).toHaveLength(0);
    });
  });

  it("preserves tracked items from deselected repos", async () => {
    render(() => <DashboardPage />);
    configStore.updateConfig({
      enableTracking: true,
      selectedRepos: [{ owner: "org", name: "other-repo", fullName: "org/other-repo" }],
    });
    viewStore.updateViewState({
      trackedItems: [{
        id: 888,
        number: 88,
        type: "issue" as const,
        source: "github" as const,
        repoFullName: "org/deselected-repo",
        title: "Should be kept",
        addedAt: Date.now(),
      }],
    });
    _resetHasFetchedFresh(true);

    if (capturedFetchAll) {
      vi.mocked(pollService.fetchAllData).mockResolvedValue({
        issues: [],
        pullRequests: [],
        workflowRuns: [],
        errors: [],
      });
      await capturedFetchAll();
    }

    // Item from deselected repo should NOT be pruned
    await waitFor(() => {
      expect(viewStore.viewState.trackedItems.length).toBe(1);
      expect(viewStore.viewState.trackedItems[0].id).toBe(888);
    });
  });

  describe("reselecting a repo", () => {
    const kept = { owner: "org", name: "kept", fullName: "org/kept" };
    const reselected = { owner: "org", name: "reselected", fullName: "org/reselected" };
    const trackedIds = () => viewStore.viewState.trackedItems.map((t) => t.id);

    // Mounts with only org/kept selected while an item from org/reselected is still tracked.
    async function mountWithRepoDeselected(): Promise<void> {
      mockClosedPin(889);
      configStore.updateConfig({ enableTracking: true, selectedRepos: [kept] });
      viewStore.updateViewState({
        trackedItems: [{
          id: 889,
          number: 89,
          type: "issue" as const,
          source: "github" as const,
          repoFullName: "org/reselected",
          title: "Open in a deselected repo",
          addedAt: Date.now(),
        }],
      });
      render(() => <DashboardPage />);
      await capturedFetchAll!();
      expect(trackedIds()).toEqual([889]);
    }

    it("does not prune its tracked items before a refresh has fetched it, and prunes again afterwards", async () => {
      await mountWithRepoDeselected();

      configStore.updateConfig({ selectedRepos: [kept, reselected] });
      expect(trackedIds()).toEqual([889]);

      // The next refresh includes the repo and verifies the item is closed.
      await capturedFetchAll!();
      expect(trackedIds()).toEqual([]);
    });

    it("does not prune its tracked items when a refresh started before the reselection lands", async () => {
      await mountWithRepoDeselected();

      let resolveFetch!: (data: DashboardData) => void;
      vi.mocked(pollService.fetchAllData).mockReturnValueOnce(
        new Promise((resolve) => { resolveFetch = resolve; }),
      );
      const inFlight = capturedFetchAll!();
      configStore.updateConfig({ selectedRepos: [kept, reselected] });
      resolveFetch({ issues: [], pullRequests: [], workflowRuns: [], errors: [] });
      await inFlight;

      expect(trackedIds()).toEqual([889]);
    });
  });

  it("keeps a restored partial snapshot marked partial when it is persisted again", async () => {
    vi.mocked(pollService.fetchAllData).mockReturnValue(new Promise(() => {}));
    vi.mocked(snapshotLib.loadSnapshot).mockResolvedValue({
      _v: 1,
      login: "testuser",
      savedAt: Date.now(),
      issues: [makeIssue({ id: 1, repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      lastRefreshedAt: new Date(),
      fetchHadErrors: true,
    });
    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Issues/ }).textContent).toContain("1");
    });

    capturedOnTargetedData!({ issues: [], pullRequests: [], workflowRuns: [], errors: [] }, ["org/repo"], 0);

    const lastCall = vi.mocked(snapshotLib.writeSnapshot).mock.calls.at(-1);
    expect(lastCall?.[0]).toEqual(expect.objectContaining({ fetchHadErrors: true }));
    expect(lastCall?.[0]).not.toHaveProperty("cleanRefreshScope");
    expect(lastCall?.[1]).toBe("testuser");
    expect(lastCall?.[2]).toBe("debounced");
  });

  describe("unified clean-refresh pruning guards", () => {
    const REPO_A = { owner: "org", name: "repo-a", fullName: "org/repo-a" };
    const REPO_B = { owner: "org", name: "repo-b", fullName: "org/repo-b" };
    const TRACKED_USER = {
      login: "octocat",
      avatarUrl: "https://avatars.githubusercontent.com/u/583231",
      name: null,
      type: "user" as const,
    };
    const empty: DashboardData = { issues: [], pullRequests: [], workflowRuns: [], errors: [] };
    const trackedIds = () => viewStore.viewState.trackedItems.map((t) => t.id);

    const pin = {
      id: 555, number: 55, type: "issue" as const, source: "github" as const,
      repoFullName: REPO_A.fullName, title: "Someone else's issue", addedAt: 1,
    };

    it("keeps an open pin when monitor-all is turned off and verifies closure on later refreshes", async () => {
      configStore.updateConfig({ enableTracking: true, selectedRepos: [REPO_A], monitoredRepos: [REPO_A] });
      vi.mocked(pollService.fetchAllData).mockResolvedValue({
        ...empty, issues: [makeIssue({ ...pin, userLogin: "other", assigneeLogins: [] })],
      });
      render(() => <DashboardPage />);
      await capturedFetchAll!();
      viewStore.trackItem(pin);

      configStore.setMonitoredRepo(REPO_A, false);
      vi.mocked(pollService.fetchAllData).mockResolvedValue(empty);
      const graphql = vi.fn()
        .mockResolvedValueOnce({ r0: { item: { databaseId: pin.id, state: "OPEN" } } })
        .mockRejectedValueOnce(new Error("Unavailable"))
        .mockResolvedValueOnce({ r0: { item: { databaseId: pin.id, state: "CLOSED" } } });
      vi.mocked(githubService.getClient).mockReturnValue({ graphql } as unknown as ReturnType<typeof githubService.getClient>);
      await capturedFetchAll!();
      expect(trackedIds()).toEqual([pin.id]);
      await capturedFetchAll!();
      expect(trackedIds()).toEqual([pin.id]);
      await capturedFetchAll!();
      expect(trackedIds()).toEqual([]);
      expect(graphql).toHaveBeenCalledTimes(3);
    });

    it("keeps an open issue omitted by monitor-all after its repository is archived", async () => {
      configStore.updateConfig({ enableTracking: true, selectedRepos: [REPO_A], monitoredRepos: [REPO_A] });
      render(() => <DashboardPage />);
      await capturedFetchAll!();
      viewStore.trackItem(pin);
      const lookup = mockClosedPin(pin.id).mockResolvedValueOnce({ r0: { item: { databaseId: pin.id, state: "OPEN" } } });
      await capturedFetchAll!();
      expect(trackedIds()).toEqual([pin.id]);
      expect(lookup).toHaveBeenCalledOnce();
    });

    it.each([0, -1000])("keeps a replacement pin during lookup with a %i ms clock change", async (offset) => {
      configStore.updateConfig({ enableTracking: true, selectedRepos: [REPO_A] });
      render(() => <DashboardPage />);
      await capturedFetchAll!();
      const addedAt = Date.now();
      viewStore.trackItem({ ...pin, addedAt });
      const pending = Promise.withResolvers<unknown>();
      const lookup = mockClosedPin(pin.id).mockReturnValueOnce(pending.promise);
      const refresh = capturedFetchAll!();
      await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
      viewStore.untrackItem(pin.id, pin.type);
      viewStore.trackItem({ ...pin, addedAt: addedAt + offset });
      pending.resolve({ r0: { item: { databaseId: pin.id, state: "CLOSED" } } });
      await refresh;
      expect(trackedIds()).toEqual([pin.id]);
    });

    it("only prunes the PR pin that was checked by the hot poll", async () => {
      configStore.updateConfig({ enableTracking: true, selectedRepos: [REPO_A] });
      render(() => <DashboardPage />);
      await capturedFetchAll!();
      const first = { ...pin, type: "pullRequest" as const };
      viewStore.trackItem(first);
      viewStore.trackItem({ ...first, id: 556, number: 56 });
      const options = vi.mocked(pollService.createHotPollCoordinator).mock.calls.at(-1)![2]!;
      options.onStart!(new Set([555, 556]), new Set());
      viewStore.untrackItem(first.id, first.type);
      viewStore.trackItem(first);
      const merged = { state: "MERGED", checkStatus: "success", mergeStateStatus: "CLEAN", reviewDecision: null } as const;
      capturedOnHotData!(new Map([[555, merged], [556, merged]]), new Map(), 0, mockIdentityEpochValue);
      expect(trackedIds()).toEqual([555]);
    });

    it.each(["full", "targeted"])("checks a transferred issue at the location seen by a %s refresh", async (kind) => {
      configStore.updateConfig({ enableTracking: true, selectedRepos: [REPO_A, REPO_B] });
      render(() => <DashboardPage />);
      await capturedFetchAll!();
      viewStore.trackItem(pin);
      const lookup = mockClosedPin(pin.id);
      const moved = { ...pin, repoFullName: REPO_B.fullName, number: 88 };
      const live = { ...empty, issues: [makeIssue(moved)] };
      if (kind === "targeted") {
        capturedOnTargetedData!(live, [REPO_B.fullName], mockIdentityEpochValue);
      } else {
        vi.mocked(pollService.fetchAllData).mockResolvedValue(live);
        await capturedFetchAll!();
      }
      expect(lookup).not.toHaveBeenCalled();
      expect(viewStore.viewState.trackedItems[0]).toMatchObject(moved);
      vi.mocked(pollService.fetchAllData).mockResolvedValue(empty);
      await capturedFetchAll!();
      expect(lookup.mock.calls[0][0]).toContain('repository(owner: "org", name: "repo-b")');
      expect(lookup.mock.calls[0][0]).toContain("issue(number: 88)");
      expect(trackedIds()).toEqual([]);
    });

    it("sends no lookup when every pin appears in the refresh", async () => {
      configStore.updateConfig({ enableTracking: true, selectedRepos: [REPO_A] });
      vi.mocked(pollService.fetchAllData).mockResolvedValue({ ...empty, issues: [makeIssue(pin)] });
      render(() => <DashboardPage />);
      await capturedFetchAll!();
      viewStore.trackItem(pin);
      const lookup = mockClosedPin(pin.id);
      await capturedFetchAll!();
      expect(lookup).not.toHaveBeenCalled();
      expect(trackedIds()).toEqual([pin.id]);
    });

    it.each([
      { reason: "independent failure", status: 503, calls: 2 },
      { reason: "exhausted quota", status: 200, calls: 1 },
      { reason: "authentication failure", status: 401, calls: 1 },
      { reason: "secondary rate limit", status: 429, calls: 1 },
      { reason: "primary rate limit", status: 403, calls: 1 },
    ])("handles the next lookup batch after $reason", async ({ status, calls }) => {
      configStore.updateConfig({ enableTracking: true, selectedRepos: [REPO_A] });
      render(() => <DashboardPage />);
      await capturedFetchAll!();
      const pins = Array.from({ length: 51 }, (_, i) => ({ ...pin, id: i + 1, number: i + 1 }));
      viewStore.updateViewState({ trackedItems: pins });
      const lookup = mockClosedPin(51);
      if (status === 200) {
        lookup.mockResolvedValueOnce({ rateLimit: { remaining: 0, limit: 5000, resetAt: new Date(Date.now() + 60000).toISOString() } });
      } else {
        const headers = status === 403 ? { "x-ratelimit-remaining": "0" } : {};
        lookup.mockRejectedValueOnce(Object.assign(new Error("Lookup failed"), { status, headers }));
      }
      await capturedFetchAll!();
      expect(lookup).toHaveBeenCalledTimes(calls);
      expect(trackedIds()).toEqual(pins.slice(0, calls === 2 ? 50 : 51).map((p) => p.id));
    });

    it("rechecks the scope when a missing pin lookup finishes", async () => {
      configStore.updateConfig({ enableTracking: true, selectedRepos: [REPO_A] });
      render(() => <DashboardPage />);
      await capturedFetchAll!();
      viewStore.trackItem(pin);
      const pending = Promise.withResolvers<unknown>();
      const graphql = mockClosedPin(pin.id).mockReturnValueOnce(pending.promise);
      const refresh = capturedFetchAll!();
      await vi.waitFor(() => expect(graphql).toHaveBeenCalledOnce());
      configStore.updateConfig({ selectedRepos: [REPO_A, REPO_B] });
      pending.resolve({ r0: { item: { databaseId: pin.id, state: "CLOSED" } } });
      await refresh;
      expect(trackedIds()).toEqual([pin.id]);
    });

    it("checks up to 200 missing pins in four batches and only removes matching closed or merged items", async () => {
      configStore.updateConfig({ enableTracking: true, selectedRepos: [REPO_A] });
      render(() => <DashboardPage />);
      await capturedFetchAll!();
      const pins = Array.from({ length: 200 }, (_, i) => ({
        ...pin, id: i + 1, number: i + 1, type: i === 0 ? "pullRequest" as const : "issue" as const,
      }));
      viewStore.updateViewState({ trackedItems: pins });
      const graphql = vi.fn()
        .mockResolvedValueOnce({
          r0: { item: { databaseId: 1, state: "MERGED" } },
          r1: { item: { databaseId: 999, state: "CLOSED" } },
          r2: null,
        })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ r49: { item: { databaseId: 200, state: "CLOSED" } } });
      vi.mocked(githubService.getClient).mockReturnValue({ graphql } as unknown as ReturnType<typeof githubService.getClient>);
      await capturedFetchAll!();
      expect(graphql).toHaveBeenCalledTimes(4);
      expect(graphql.mock.calls[0][0]).toContain('repository(owner: "org", name: "repo-a")');
      expect(graphql.mock.calls[0][0]).toContain("pullRequest(number: 1)");
      expect(graphql.mock.calls[3][0]).toContain("issue(number: 200)");
      expect(trackedIds()).toEqual(pins.slice(1, -1).map((p) => p.id));
    });

    it("prunes a closed pin when a manually selected upstream repo differs in case", async () => {
      configStore.updateConfig({ enableTracking: true, upstreamRepos: [REPO_A] });
      render(() => <DashboardPage />);
      await capturedFetchAll!();
      viewStore.trackItem({ ...pin, repoFullName: "Org/Repo-A" });
      mockClosedPin(pin.id);
      await capturedFetchAll!();
      expect(trackedIds()).toEqual([]);
    });

    it.each([
      { label: "selects a new repo", imported: { selectedRepos: [REPO_B] }, pinRepo: REPO_B },
      { label: "adds an upstream repo", imported: { upstreamRepos: [REPO_B] }, pinRepo: REPO_B },
      { label: "tracks a new user", imported: { trackedUsers: [TRACKED_USER] }, pinRepo: REPO_A },
      { label: "monitors an already selected repo", imported: { monitoredRepos: [REPO_A] }, pinRepo: REPO_A },
      {
        label: "changes a tracked user to a bot",
        initial: { trackedUsers: [TRACKED_USER] },
        imported: { trackedUsers: [{ ...TRACKED_USER, type: "bot" as const }] },
        pinRepo: REPO_A,
      },
    ])("keeps an imported pin until the new scope is fetched when import $label", async ({ initial, imported, pinRepo }) => {
      mockClosedPin(pin.id);
      const importedPin = { ...pin, repoFullName: pinRepo.fullName, title: "Imported pin", addedAt: Date.now() - 10_000 };
      configStore.updateConfig({ enableTracking: true, selectedRepos: [REPO_A], ...initial });
      const { unmount } = render(() => <DashboardPage />);
      await capturedFetchAll?.();
      unmount();

      configStore.setConfig({ ...configStore.config, ...imported });
      viewStore.applyImportedViewState({ trackedItems: [importedPin] });
      expect(trackedIds()).toEqual([555]);

      let resolveFetch!: (data: DashboardData) => void;
      vi.mocked(pollService.fetchAllData).mockReturnValue(
        new Promise<DashboardData>((resolve) => { resolveFetch = resolve; }),
      );
      render(() => <DashboardPage />);
      expect(trackedIds()).toEqual([555]);

      resolveFetch({ ...empty, issues: [makeIssue({ id: 555, repoFullName: pinRepo.fullName, title: "Imported pin" })] });
      await waitFor(() => {
        expect(screen.getByRole("tab", { name: /^Issues/ }).textContent?.replace(/\D+/g, "")).toBe("1");
      });
      expect(trackedIds()).toEqual([555]);

      // The next clean refresh can confirm closure in the new scope.
      vi.mocked(pollService.fetchAllData).mockResolvedValue(empty);
      await capturedFetchAll?.();
      expect(trackedIds()).toEqual([]);
    });

    it.each([
      { change: "adds the pinned repo", imported: { selectedRepos: [REPO_A, REPO_B] }, pinRepo: REPO_B },
      { change: "adds another repo", imported: { selectedRepos: [REPO_A, REPO_B] }, pinRepo: REPO_A },
      {
        change: "replaces another repo just before the result is applied",
        initial: { selectedRepos: [REPO_A, { owner: "org", name: "old", fullName: "org/old" }] },
        imported: { selectedRepos: [REPO_A, REPO_B] },
        pinRepo: REPO_A,
        resolved: true,
      },
      { change: "monitors the pinned repo", imported: { monitoredRepos: [REPO_A] }, pinRepo: REPO_A },
      {
        change: "changes a user to a bot",
        imported: { trackedUsers: [{ ...TRACKED_USER, type: "bot" as const }] },
        pinRepo: REPO_A,
      },
    ])("keeps a pin when an import $change during a refresh", async ({ initial, imported, pinRepo, resolved }) => {
      configStore.updateConfig({ enableTracking: true, selectedRepos: [REPO_A], trackedUsers: [TRACKED_USER], ...initial });
      render(() => <DashboardPage />);
      await capturedFetchAll!();

      mockClosedPin(556);
      const pending = Promise.withResolvers<DashboardData>();
      vi.mocked(pollService.fetchAllData).mockReturnValueOnce(pending.promise);
      const inFlight = capturedFetchAll!();
      if (resolved) pending.resolve(empty);
      configStore.setConfig({ ...configStore.config, ...imported });
      viewStore.applyImportedViewState({
        trackedItems: [{
          id: 556,
          number: 56,
          type: "issue",
          source: "github",
          repoFullName: pinRepo.fullName,
          title: "Imported pin",
          // An import preserves the original pin time, before the pending refresh.
          addedAt: Date.now() - 10_000,
        }],
      });
      expect(trackedIds()).toEqual([556]);
      if (!resolved) pending.resolve(empty);
      await inFlight;
      expect(trackedIds()).toEqual([556]);

      await capturedFetchAll!();
      expect(trackedIds()).toEqual([]);
    });

    it("does not prune an item newly tracked after a clean refresh (e.g. synced from another tab or mid-refresh)", async () => {
      configStore.updateConfig({ enableTracking: true, selectedRepos: [REPO_A] });
      render(() => <DashboardPage />);
      await capturedFetchAll?.();

      // Newly tracked item appears after the clean refresh completed — must not be pruned.
      const futureAddedAt = Date.now() + 60_000;
      viewStore.updateViewState({
        trackedItems: [{
          id: 557,
          number: 57,
          type: "issue" as const,
          source: "github" as const,
          repoFullName: REPO_A.fullName,
          title: "Tracked in another tab",
          addedAt: futureAddedAt,
        }],
      });
      expect(trackedIds()).toEqual([557]);

      // A refresh that started BEFORE item.addedAt also must not prune it.
      vi.mocked(pollService.fetchAllData).mockResolvedValue(empty);
      await capturedFetchAll?.();
      expect(trackedIds()).toEqual([557]);
    });

    it("does not prune open pins when delayed cold-start snapshot hydration lands after an all-empty rate-limited fetch", async () => {
      configStore.updateConfig({ enableTracking: true, selectedRepos: [REPO_A] });
      viewStore.updateViewState({
        trackedItems: [{
          id: 558,
          number: 58,
          type: "issue" as const,
          source: "github" as const,
          repoFullName: REPO_A.fullName,
          title: "Open pin during rate limit",
          addedAt: Date.now() - 10_000,
        }],
      });
      let resolveSnapshot!: (snap: Awaited<ReturnType<typeof snapshotLib.loadSnapshot>>) => void;
      vi.mocked(snapshotLib.loadSnapshot).mockReturnValue(
        new Promise((resolve) => { resolveSnapshot = resolve; }),
      );
      vi.mocked(pollService.fetchAllData).mockResolvedValue({
        ...empty,
        rateLimitInterrupted: { graphql: true, rest: false },
      });

      render(() => <DashboardPage />);
      await capturedFetchAll?.();
      expect(trackedIds()).toEqual([558]);

      // Delayed clean cached snapshot arrives with another issue (558 absent) —
      // hydrates for display without pruning 558.
      resolveSnapshot({
        _v: 1,
        login: "testuser",
        savedAt: Date.now() - 5_000,
        issues: [makeIssue({ id: 599, repoFullName: REPO_A.fullName, title: "Cached issue" })],
        pullRequests: [],
        workflowRuns: [],
        lastRefreshedAt: new Date(Date.now() - 5_000),
        cleanRefreshScope: {
          repos: [REPO_A.fullName],
          searchKey: JSON.stringify(["testuser", [], []]),
          startedAt: Date.now() - 5_000,
        },
      });
      await waitFor(() => {
        expect(screen.getByRole("tab", { name: /^Issues/ }).textContent?.replace(/\D+/g, "")).toBe("1");
      });
      expect(trackedIds()).toEqual([558]);
    });

    it("clears cleanRefreshScope during progressive light render so partial data cannot persist as clean", async () => {
      configStore.updateConfig({ enableTracking: true, selectedRepos: [REPO_A] });
      render(() => <DashboardPage />);
      // First clean empty refresh populates cleanRefreshScope while issues/PRs stay empty.
      await capturedFetchAll?.();

      let resolveFullFetch!: (data: DashboardData) => void;
      vi.mocked(pollService.fetchAllData).mockImplementationOnce((onLightData) => {
        onLightData?.({
          issues: [makeIssue({ id: 559, repoFullName: REPO_A.fullName })],
          pullRequests: [],
          workflowRuns: [],
          errors: [],
        });
        return new Promise<DashboardData>((resolve) => { resolveFullFetch = resolve; });
      });

      const inFlight = capturedFetchAll?.();
      // Targeted data triggers a snapshot write between light render and full fetch completion.
      capturedOnTargetedData!({ ...empty }, [REPO_A.fullName], 0);
      const midCall = vi.mocked(snapshotLib.writeSnapshot).mock.calls.at(-1);
      expect(midCall?.[0]).not.toHaveProperty("cleanRefreshScope");

      resolveFullFetch(empty);
      await inFlight;
    });

    it("invalidates an in-flight pollFetch across Dashboard -> Settings -> Dashboard navigation", async () => {
      configStore.updateConfig({ enableTracking: true, selectedRepos: [REPO_A] });
      viewStore.updateViewState({
        trackedItems: [{
          id: 560,
          number: 60,
          type: "issue" as const,
          source: "github" as const,
          repoFullName: REPO_A.fullName,
          title: "Open after remount",
          addedAt: Date.now() - 10_000,
        }],
      });

      let resolveStaleFetch!: (data: DashboardData) => void;
      vi.mocked(pollService.fetchAllData).mockReturnValue(
        new Promise<DashboardData>((resolve) => { resolveStaleFetch = resolve; }),
      );
      const { unmount } = render(() => <DashboardPage />);
      const stalePoll = capturedFetchAll!().catch(() => {});

      // User navigates to Settings (unmounts Dashboard) and returns to Dashboard.
      unmount();
      vi.mocked(pollService.fetchAllData).mockResolvedValue({
        ...empty,
        issues: [makeIssue({ id: 560, repoFullName: REPO_A.fullName, title: "Open after remount" })],
      });
      render(() => <DashboardPage />);
      await capturedFetchAll!();
      expect(trackedIds()).toEqual([560]);

      // The pre-navigation fetch now resolves with empty issues — must be ignored.
      resolveStaleFetch(empty);
      await stalePoll;
      expect(trackedIds()).toEqual([560]);
    });
  });

  it("does not prune tracked items when hasFetchedFresh is false (cold start)", async () => {
    render(() => <DashboardPage />);
    configStore.updateConfig({
      enableTracking: true,
      selectedRepos: [{ owner: "org", name: "repo", fullName: "org/repo" }],
    });
    viewStore.updateViewState({
      trackedItems: [{
        id: 777,
        number: 77,
        type: "issue" as const,
        source: "github" as const,
        repoFullName: "org/repo",
        title: "Should survive cold start",
        addedAt: Date.now(),
      }],
    });
    // hasFetchedFresh stays false (its initial state) — do NOT call _resetHasFetchedFresh(true)
    // Do NOT trigger a poll (which would set hasFetchedFresh=true internally).
    // The prune effect should not fire against stale cached data.

    // Allow reactive effects to settle
    await waitFor(() => {
      // Item should NOT be pruned — hasFetchedFresh is false
      expect(viewStore.viewState.trackedItems.length).toBe(1);
      expect(viewStore.viewState.trackedItems[0].id).toBe(777);
    });
  });

  it("prunes tracked items from upstream repos", async () => {
    mockClosedPin(666);
    render(() => <DashboardPage />);
    configStore.updateConfig({
      enableTracking: true,
      selectedRepos: [],
      upstreamRepos: [{ owner: "ext", name: "upstream", fullName: "ext/upstream" }],
    });
    viewStore.updateViewState({
      trackedItems: [{
        id: 666,
        number: 66,
        type: "issue" as const,
        source: "github" as const,
        repoFullName: "ext/upstream",
        title: "Upstream item closed",
        addedAt: Date.now(),
      }],
    });
    _resetHasFetchedFresh(true);

    if (capturedFetchAll) {
      vi.mocked(pollService.fetchAllData).mockResolvedValue({
        issues: [],
        pullRequests: [],
        workflowRuns: [],
        errors: [],
      });
      await capturedFetchAll();
    }

    await waitFor(() => {
      expect(viewStore.viewState.trackedItems.length).toBe(0);
    });
  });

  it("resolveInitialTab falls back to issues when tracked tab disabled", () => {
    viewStore.updateViewState({ lastActiveTab: "tracked" });
    configStore.updateConfig({ rememberLastTab: true, enableTracking: false });
    render(() => <DashboardPage />);
    // Should show Issues content, not Tracked content
    expect(screen.queryByText("No tracked items")).toBeNull();
  });

  it("redirects away from tracked tab when tracking disabled at runtime", async () => {
    configStore.updateConfig({ enableTracking: true });
    render(() => <DashboardPage />);

    // Switch to tracked tab
    const trackedTab = screen.getByText("Tracked");
    fireEvent.click(trackedTab);

    await waitFor(() => {
      expect(viewStore.viewState.lastActiveTab).toBe("tracked");
    });

    // Disable tracking — should redirect to issues
    configStore.updateConfig({ enableTracking: false });

    await waitFor(() => {
      expect(viewStore.viewState.lastActiveTab).toBe("issues");
    });
  });
});

// ── Exclusivity / isItemVisibleOnTab ─────────────────────────────────────────
//
// `isItemVisibleOnTab` and `exclusiveOwnership` are private to DashboardPage.
// We test them indirectly by verifying that tab badge counts reflect the
// exclusive ownership rules: items claimed by an exclusive custom tab are
// hidden from builtin tabs (and vice versa — visible only on the owning tab).

describe("DashboardPage — exclusive custom tabs", () => {
  it("exclusive issues tab removes claimed items from the builtin Issues badge", async () => {
    // Add an exclusive issues custom tab scoped to the fixture's default owner
    configStore.addCustomTab({
      id: "excl01",
      name: "My Issues",
      baseType: "issues",
      orgScope: ["owner"],
      repoScope: [],
      filterPreset: {},
      exclusive: true,
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({ id: 1, title: "Issue A" }),
        makeIssue({ id: 2, title: "Issue B" }),
      ],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      // Both issues are claimed by the exclusive tab — builtin Issues badge = 0
      const issuesTab = screen.getByRole("tab", { name: /^Issues/ });
      expect(issuesTab.textContent?.replace(/\D+/g, "")).toBe("0");
    });
  });

  it("exclusive custom tab shows the claimed items in its own badge", async () => {
    configStore.addCustomTab({
      id: "excl02",
      name: "Exclusive PRs",
      baseType: "pullRequests",
      orgScope: ["owner"],
      repoScope: [],
      filterPreset: {},
      exclusive: true,
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({ id: 10, title: "PR A" }),
        makePullRequest({ id: 11, title: "PR B" }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      // The custom tab badge shows the 2 claimed PRs
      const customTab = screen.getByRole("tab", { name: /Exclusive PRs/ });
      expect(customTab.textContent?.replace(/\D+/g, "")).toBe("2");
      // The builtin Pull Requests badge is 0 (all claimed)
      const prTab = screen.getByRole("tab", { name: /^Pull Requests/ });
      expect(prTab.textContent?.replace(/\D+/g, "")).toBe("0");
    });
  });

  it("non-exclusive custom tab does not remove items from builtin tabs", async () => {
    configStore.addCustomTab({
      id: "nonexcl01",
      name: "My View",
      baseType: "issues",
      orgScope: [],
      repoScope: [],
      filterPreset: {},
      exclusive: false,
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({ id: 1, title: "Issue A" }),
        makeIssue({ id: 2, title: "Issue B" }),
      ],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      // Non-exclusive tab: builtin Issues badge still shows all items
      const issuesTab = screen.getByRole("tab", { name: /^Issues/ });
      expect(issuesTab.textContent?.replace(/\D+/g, "")).toBe("2");
    });
  });

  it("first exclusive tab wins when two exclusive tabs claim the same item", async () => {
    // Two exclusive issues tabs — first one registered should win
    configStore.addCustomTab({
      id: "first01",
      name: "First Exclusive",
      baseType: "issues",
      orgScope: ["owner"],
      repoScope: [],
      filterPreset: {},
      exclusive: true,
    });
    configStore.addCustomTab({
      id: "second01",
      name: "Second Exclusive",
      baseType: "issues",
      orgScope: ["owner"],
      repoScope: [],
      filterPreset: {},
      exclusive: true,
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({ id: 1, title: "Issue A" }),
      ],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      // First exclusive tab claims the item — count = 1
      const firstTab = screen.getByRole("tab", { name: /First Exclusive/ });
      expect(firstTab.textContent?.replace(/\D+/g, "")).toBe("1");
      // Second exclusive tab gets 0 — item already claimed
      const secondTab = screen.getByRole("tab", { name: /Second Exclusive/ });
      expect(secondTab.textContent?.replace(/\D+/g, "")).toBe("0");
    });
  });

  it("exclusive actions tab removes runs from builtin Actions badge", async () => {
    configStore.addCustomTab({
      id: "exclact01",
      name: "My Actions",
      baseType: "actions",
      orgScope: ["owner"],
      repoScope: [],
      filterPreset: {},
      exclusive: true,
    });
    viewStore.updateViewState({ showPrRuns: false });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [],
      workflowRuns: [
        makeWorkflowRun({ id: 20, isPrRun: false }),
        makeWorkflowRun({ id: 21, isPrRun: false }),
      ],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      // Exclusive actions tab claims both runs — builtin Actions badge = 0
      const actionsTab = screen.getByRole("tab", { name: /^Actions/ });
      expect(actionsTab.textContent?.replace(/\D+/g, "")).toBe("0");
      // Custom tab shows 2
      const customTab = screen.getByRole("tab", { name: /My Actions/ });
      expect(customTab.textContent?.replace(/\D+/g, "")).toBe("2");
    });
  });

  it("exclusive issues tab does not affect PRs or Actions tabs", async () => {
    // An exclusive ISSUES tab must not hide PRs or runs from their builtin tabs
    configStore.addCustomTab({
      id: "exclissues",
      name: "Issues Only",
      baseType: "issues",
      orgScope: [],
      repoScope: [],
      filterPreset: {},
      exclusive: true,
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [makeIssue({ id: 1, title: "Claimed" })],
      pullRequests: [makePullRequest({ id: 10, title: "PR A" })],
      workflowRuns: [makeWorkflowRun({ id: 20, isPrRun: false })],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      // PR and Actions tabs unaffected — still show their items
      const prTab = screen.getByRole("tab", { name: /^Pull Requests/ });
      expect(prTab.textContent?.replace(/\D+/g, "")).toBe("1");
      const actionsTab = screen.getByRole("tab", { name: /^Actions/ });
      expect(actionsTab.textContent?.replace(/\D+/g, "")).toBe("1");
    });
  });
});

// ── Custom tab scoping (orgScope / repoScope) ────────────────────────────────

describe("DashboardPage — custom tab scoping", () => {
  it("orgScope restricts custom tab badge to issues from matching org only", async () => {
    configStore.addCustomTab({
      id: "orgscope01",
      name: "My Org Issues",
      baseType: "issues",
      orgScope: ["myorg"],
      repoScope: [],
      filterPreset: { scope: "all" },
      exclusive: false,
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({ id: 1, title: "In-scope", repoFullName: "myorg/repo-a" }),
        makeIssue({ id: 2, title: "Out-of-scope", repoFullName: "other/repo-b" }),
        makeIssue({ id: 3, title: "Also in-scope", repoFullName: "myorg/repo-c" }),
      ],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      const customTab = screen.getByRole("tab", { name: /My Org Issues/ });
      expect(customTab.textContent?.replace(/\D+/g, "")).toBe("2");
    });
  });

  it("repoScope restricts custom tab badge to issues from matching repo only", async () => {
    configStore.addCustomTab({
      id: "reposcope01",
      name: "Repo A Issues",
      baseType: "issues",
      orgScope: [],
      repoScope: [{ owner: "myorg", name: "repo-a", fullName: "myorg/repo-a" }],
      filterPreset: { scope: "all" },
      exclusive: false,
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({ id: 10, title: "Repo A issue", repoFullName: "myorg/repo-a" }),
        makeIssue({ id: 11, title: "Repo B issue", repoFullName: "myorg/repo-b" }),
      ],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      const customTab = screen.getByRole("tab", { name: /Repo A Issues/ });
      expect(customTab.textContent?.replace(/\D+/g, "")).toBe("1");
    });
  });

  it("orgScope is case-insensitive", async () => {
    configStore.addCustomTab({
      id: "orgcase01",
      name: "Case Test",
      baseType: "issues",
      orgScope: ["MyOrg"],
      repoScope: [],
      filterPreset: { scope: "all" },
      exclusive: false,
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [makeIssue({ id: 20, title: "Lowercase org", repoFullName: "myorg/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      const customTab = screen.getByRole("tab", { name: /Case Test/ });
      expect(customTab.textContent?.replace(/\D+/g, "")).toBe("1");
    });
  });

  it("orgScope and repoScope use OR semantics — item matching either is included", async () => {
    configStore.addCustomTab({
      id: "orscope01",
      name: "OR Scope Test",
      baseType: "issues",
      orgScope: ["testorg"],
      repoScope: [{ owner: "other", name: "specific-repo", fullName: "other/specific-repo" }],
      filterPreset: { scope: "all" },
      exclusive: false,
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({ id: 40, title: "Matches orgScope", repoFullName: "testorg/any-repo" }),
        makeIssue({ id: 41, title: "Matches repoScope", repoFullName: "other/specific-repo" }),
        makeIssue({ id: 42, title: "Matches neither", repoFullName: "unrelated/repo" }),
      ],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      const customTab = screen.getByRole("tab", { name: /OR Scope Test/ });
      // Both the orgScope match (id 40) and repoScope match (id 41) should be counted
      expect(customTab.textContent?.replace(/\D+/g, "")).toBe("2");
    });
  });

  it("exclusive scoped tab removes only matched items from builtin tab", async () => {
    configStore.addCustomTab({
      id: "exclscope01",
      name: "Exclusive Org",
      baseType: "issues",
      orgScope: ["myorg"],
      repoScope: [],
      filterPreset: { scope: "all" },
      exclusive: true,
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({ id: 30, title: "myorg issue", repoFullName: "myorg/repo" }),
        makeIssue({ id: 31, title: "other issue", repoFullName: "other/repo" }),
      ],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      const issuesTab = screen.getByRole("tab", { name: /^Issues/ });
      expect(issuesTab.textContent?.replace(/\D+/g, "")).toBe("1");
      const customTab = screen.getByRole("tab", { name: /Exclusive Org/ });
      expect(customTab.textContent?.replace(/\D+/g, "")).toBe("1");
    });
  });

  it("a tab with empty orgScope and repoScope matches no items and shows the unscoped icon", async () => {
    configStore.addCustomTab({
      id: "unscoped01",
      name: "Unscoped Tab",
      baseType: "issues",
      orgScope: [],
      repoScope: [],
      filterPreset: { scope: "all" },
      exclusive: false,
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({ id: 60, title: "Some issue", repoFullName: "owner/repo" }),
      ],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      // Empty scope now matches nothing — not "all repos" as it did previously.
      const customTab = screen.getByRole("tab", { name: /Unscoped Tab/ });
      expect(customTab.textContent?.replace(/\D+/g, "")).toBe("0");
      // The builtin Issues tab is unaffected — it still shows the item.
      const issuesTab = screen.getByRole("tab", { name: /^Issues/ });
      expect(issuesTab.textContent?.replace(/\D+/g, "")).toBe("1");
      expect(screen.getByLabelText("Unscoped tab")).toBeDefined();
    });
  });
});

// ── resolveInitialTab stale custom tab fallback ──────────────────────────────

describe("DashboardPage — resolveInitialTab stale custom tab fallback", () => {
  it("falls back to issues when lastActiveTab is a nonexistent custom tab ID", () => {
    viewStore.updateViewState({ lastActiveTab: "stale-tab-id" });
    configStore.updateConfig({ rememberLastTab: true });

    render(() => <DashboardPage />);

    const issuesButton = screen.getByRole("tab", { name: /^Issues/ });
    expect(issuesButton.getAttribute("aria-selected")).toBe("true");
  });

  it("uses a valid custom tab ID from lastActiveTab when the tab still exists", () => {
    configStore.addCustomTab({
      id: "valid-custom",
      name: "Valid Tab",
      baseType: "issues",
      orgScope: [],
      repoScope: [],
      filterPreset: {},
      exclusive: false,
    });
    viewStore.updateViewState({ lastActiveTab: "valid-custom" });
    configStore.updateConfig({ rememberLastTab: true });

    render(() => <DashboardPage />);

    const customTabButton = screen.getByRole("tab", { name: /Valid Tab/ });
    expect(customTabButton.getAttribute("aria-selected")).toBe("true");
  });
});

// ── Runtime redirect when active custom tab is deleted ───────────────────────

describe("DashboardPage — runtime redirect when active custom tab is deleted", () => {
  it("redirects to issues when the active custom tab is removed from config", async () => {
    configStore.addCustomTab({
      id: "deleteme",
      name: "Delete Me Tab",
      baseType: "issues",
      orgScope: [],
      repoScope: [],
      filterPreset: {},
      exclusive: false,
    });

    render(() => <DashboardPage />);

    const customTabButton = screen.getByRole("tab", { name: /Delete Me Tab/ });
    fireEvent.click(customTabButton);

    await waitFor(() => {
      expect(viewStore.viewState.lastActiveTab).toBe("deleteme");
    });

    configStore.removeCustomTab("deleteme");

    await waitFor(() => {
      expect(viewStore.viewState.lastActiveTab).toBe("issues");
    });
  });
});

// ── Orphaned view state cleanup ──────────────────────────────────────────────

describe("DashboardPage — orphaned view state cleanup", () => {
  it("removes customTabFilters, expandedRepos, and expandDefault keys when a custom tab is deleted", async () => {
    configStore.addCustomTab({
      id: "orphan01",
      name: "Orphan Tab",
      baseType: "issues",
      orgScope: [],
      repoScope: [],
      filterPreset: {},
      exclusive: false,
    });
    viewStore.setCustomTabFilter("orphan01", "role", "author");
    viewStore.setAllExpanded("orphan01", true);
    viewStore.toggleExpandedRepo("orphan01", "myorg/repo");

    render(() => <DashboardPage />);

    await waitFor(() => {
      expect(viewStore.viewState.customTabFilters["orphan01"]).toBeDefined();
      expect(viewStore.viewState.expandDefault["orphan01"]).toBe(true);
    });

    configStore.removeCustomTab("orphan01");

    await waitFor(() => {
      expect(viewStore.viewState.customTabFilters["orphan01"]).toBeUndefined();
      expect(viewStore.viewState.expandedRepos["orphan01"]).toBeUndefined();
      expect(viewStore.viewState.expandDefault["orphan01"]).toBeUndefined();
    });
  });

  it("prunes stale customTabFilters and expandDefault entries at mount time for unknown tab IDs", async () => {
    viewStore.setCustomTabFilter("ghost-tab", "role", "assignee");
    viewStore.setAllExpanded("ghost-tab", true);
    expect(viewStore.viewState.expandDefault["ghost-tab"]).toBe(true);

    render(() => <DashboardPage />);

    await waitFor(() => {
      expect(viewStore.viewState.customTabFilters["ghost-tab"]).toBeUndefined();
      expect(viewStore.viewState.expandDefault["ghost-tab"]).toBeUndefined();
    });
  });

  it("prunes a stale tab whose only footprint is an expandDefault entry at mount time", async () => {
    // A divergent persisted blob can carry an expandDefault entry for a tab with no
    // matching expandedRepos/customTabFilters key — the cleanup must still discover it
    // via the expandDefault key set alone.
    viewStore.updateViewState({ expandDefault: { jiraAssigned: true, "ghost-default": true } });
    expect(viewStore.viewState.expandDefault["ghost-default"]).toBe(true);

    render(() => <DashboardPage />);

    await waitFor(() => {
      expect(viewStore.viewState.expandDefault["ghost-default"]).toBeUndefined();
    });
  });
});

// ── tabCounts badge reflects filterPreset ─────────────────────────────────────

describe("DashboardPage — tabCounts applies filterPreset", () => {
  it("role:author preset reduces badge count to only authored issues", async () => {
    configStore.addCustomTab({
      id: "authored",
      name: "My Authored",
      baseType: "issues",
      orgScope: [],
      repoScope: [],
      filterPreset: { scope: "all", role: "author" },
      exclusive: false,
    });

    // 3 issues: 2 by "octocat" (makeIssue default), 1 by "someone"
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({ id: 1, title: "Issue A" }),
        makeIssue({ id: 2, title: "Issue B" }),
        makeIssue({ id: 3, title: "Issue C", userLogin: "someone" }),
      ],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      // Builtin Issues tab shows all 3 (no role filter applied to builtin tabs)
      const issuesTab = screen.getByRole("tab", { name: /^Issues/ });
      expect(issuesTab.textContent?.replace(/\D+/g, "")).toBe("3");
      // Custom tab with role:author — login is "" in test env, so 0 match
      // (no issue has userLogin matching "")
      const customTab = screen.getByRole("tab", { name: /My Authored/ });
      const customCount = parseInt(customTab.textContent?.replace(/\D+/g, "") || "0", 10);
      // In test env user login is "testuser" (auth mock), no issue has userLogin="testuser",
      // so _self resolves to "testuser" but no issue surfacedBy includes "testuser"
      // and role:author checks userLogin === login — no match → count = 0
      expect(customCount).toBe(0);
    });
  });

  it("user:_self sentinel resolves to authenticated user login for badge count", async () => {
    // The auth mock returns user().login === "testuser"
    configStore.addCustomTab({
      id: "selfuser",
      name: "My Items",
      baseType: "issues",
      orgScope: ["owner"],
      repoScope: [],
      filterPreset: { scope: "all", user: "_self" },
      exclusive: false,
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        // surfacedBy includes testuser — should be counted
        makeIssue({ id: 50, title: "Surfaced by self", surfacedBy: ["testuser"] }),
        // surfacedBy does not include testuser — should NOT be counted
        makeIssue({ id: 51, title: "Surfaced by other", surfacedBy: ["octocat"] }),
        // surfacedBy includes testuser alongside others — should be counted
        makeIssue({ id: 52, title: "Surfaced by self and others", surfacedBy: ["octocat", "testuser"] }),
      ],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      const customTab = screen.getByRole("tab", { name: /My Items/ });
      // Only issues 50 and 52 have testuser in surfacedBy
      expect(customTab.textContent?.replace(/\D+/g, "")).toBe("2");
    });
  });

  it("conclusion:failure preset reduces badge count to only failed runs", async () => {
    configStore.addCustomTab({
      id: "failures",
      name: "Failed Runs",
      baseType: "actions",
      orgScope: ["owner"],
      repoScope: [],
      filterPreset: { conclusion: "failure" },
      exclusive: false,
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [],
      workflowRuns: [
        makeWorkflowRun({ id: 10, conclusion: "failure", isPrRun: false }),
        makeWorkflowRun({ id: 11, conclusion: "success", isPrRun: false }),
        makeWorkflowRun({ id: 12, conclusion: "failure", isPrRun: false }),
      ],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      // Only 2 failure runs counted
      const customTab = screen.getByRole("tab", { name: /Failed Runs/ });
      expect(customTab.textContent?.replace(/\D+/g, "")).toBe("2");
    });
  });

  it("conclusion:waiting and conclusion:pending presets count matching workflow runs accurately on actions custom tabs", async () => {
    configStore.addCustomTab({
      id: "waitingruns",
      name: "Waiting Runs",
      baseType: "actions",
      orgScope: ["owner"],
      repoScope: [],
      filterPreset: { conclusion: "waiting" },
      exclusive: false,
    });
    configStore.addCustomTab({
      id: "pendingruns",
      name: "Pending Runs",
      baseType: "actions",
      orgScope: ["owner"],
      repoScope: [],
      filterPreset: { conclusion: "pending" },
      exclusive: false,
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [],
      workflowRuns: [
        makeWorkflowRun({ id: 20, status: "waiting", conclusion: null, isPrRun: false }),
        makeWorkflowRun({ id: 21, status: "completed", conclusion: "action_required", isPrRun: false }),
        makeWorkflowRun({ id: 22, status: "queued", conclusion: null, isPrRun: false }),
        makeWorkflowRun({ id: 23, status: "pending", conclusion: null, isPrRun: false }),
        makeWorkflowRun({ id: 24, status: "requested", conclusion: null, isPrRun: false }),
        makeWorkflowRun({ id: 25, status: "in_progress", conclusion: null, isPrRun: false }),
        makeWorkflowRun({ id: 26, status: "completed", conclusion: "success", isPrRun: false }),
        makeWorkflowRun({ id: 27, status: "action_required", conclusion: null, isPrRun: false }),
      ],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      const waitingTab = screen.getByRole("tab", { name: /Waiting Runs/ });
      expect(waitingTab.textContent?.replace(/\D+/g, "")).toBe("3");
      const pendingTab = screen.getByRole("tab", { name: /Pending Runs/ });
      expect(pendingTab.textContent?.replace(/\D+/g, "")).toBe("3");
    });
  });

  describe("Jira auth guard", () => {
    const account = (cloudId: string) => ({
      cloudId,
      accessToken: `token-${cloudId}`,
      sealedRefreshToken: "sealed",
      expiresAt: Date.now() + 3600000,
      siteUrl: `https://${cloudId}.atlassian.net`,
      siteName: cloudId,
    });
    const jiraIssue = (key: string) => ({
      key, id: key, self: `https://x.atlassian.net/rest/api/3/issue/${key}`,
      fields: {
        summary: `Summary ${key}`,
        status: { id: "1", name: "To Do", statusCategory: { id: 1, key: "new", name: "To Do" } },
        priority: null, assignee: null,
        project: { id: "1", key: "P", name: "P" },
      },
    });

    it.each([
      ["succeeds", () => Promise.resolve({ issues: [jiraIssue("OLD-1")] })],
      ["reports a changed connection", () => Promise.reject(new Error("Jira auth cleared during token refresh"))],
    ])("fetches again for a new connection when the old one's request %s", async (_label, oldResponse) => {
      let current = account("old");
      vi.mocked(authStore.isJiraAuthenticated).mockReturnValue(true);
      vi.mocked(authStore.jiraAuth).mockImplementation(() => current);
      const jiraClientMod = await import("../../src/app/services/jira-client");
      const searchJql = vi.fn()
        .mockImplementationOnce(() => {
          current = account("new");
          return oldResponse();
        })
        .mockResolvedValue({ issues: [jiraIssue("NEW-1")] });
      vi.mocked(jiraClientMod.JiraClient).mockImplementation(function () {
        return { searchJql, bulkFetch: vi.fn().mockResolvedValue({ issues: [] }), getIssue: vi.fn() } as any;
      } as any);
      configStore.updateJiraConfig({ enabled: true, siteUrl: "https://new.atlassian.net", siteName: "new", authMethod: "oauth" });
      viewStore.updateViewState({ lastActiveTab: "jiraAssigned" });

      render(() => <DashboardPage />);

      await waitFor(() => expect(searchJql).toHaveBeenCalledTimes(2));
      await screen.findAllByText(/NEW-1/, {}, { timeout: 3000 });
      expect(screen.queryByText(/OLD-1/)).toBeNull();
      expect(authStore.clearJiraAuth).not.toHaveBeenCalled();
    });

    it("does not write Jira issues when auth becomes invalid during fetch", async () => {
      let authenticated = true;
      vi.mocked(authStore.isJiraAuthenticated).mockImplementation(() => authenticated);
      vi.mocked(authStore.jiraAuth).mockReturnValue({
        cloudId: "test-cloud-id",
        accessToken: "test-access-token",
        sealedRefreshToken: "sealed",
        expiresAt: Date.now() + 3600000,
        siteUrl: "https://test.atlassian.net",
        siteName: "Test Site",
      });
      vi.mocked(authStore.ensureJiraTokenValid).mockResolvedValue(true);

      const jiraClientMod = await import("../../src/app/services/jira-client");
      const mockSearchJql = vi.fn().mockImplementation(async () => {
        authenticated = false;
        return {
          issues: [{
            key: "STALE-1", id: "1", self: "https://test.atlassian.net/rest/api/3/issue/1",
            fields: {
              summary: "Stale issue from previous user",
              status: { id: "1", name: "To Do", statusCategory: { id: 1, key: "new", name: "To Do" } },
              priority: null, assignee: null,
              project: { id: "1", key: "STALE", name: "Stale Project" },
            },
          }],
          total: 1, maxResults: 100, startAt: 0,
        };
      });
      vi.mocked(jiraClientMod.JiraClient).mockImplementation(function () {
        return { searchJql: mockSearchJql, bulkFetch: vi.fn().mockResolvedValue({ issues: [] }), getIssue: vi.fn() } as any;
      } as any);

      configStore.updateJiraConfig({ enabled: true, siteUrl: "https://test.atlassian.net", siteName: "Test Site", authMethod: "oauth" });

      render(() => <DashboardPage />);
      await new Promise((r) => setTimeout(r, 200));

      expect(screen.queryByText("STALE-1")).toBeNull();
      expect(screen.queryByText("Stale issue from previous user")).toBeNull();
    });

    it("prunes more than 100 tracked Jira items in batches of 100", async () => {
      vi.mocked(authStore.isJiraAuthenticated).mockReturnValue(true);
      vi.mocked(authStore.jiraAuth).mockReturnValue({
        cloudId: "test-cloud-id",
        accessToken: "test-access-token",
        sealedRefreshToken: "sealed",
        expiresAt: Date.now() + 3600000,
        siteUrl: "https://test.atlassian.net",
        siteName: "Test Site",
      });
      const jiraClientMod = await import("../../src/app/services/jira-client");
      const fields = { status: { statusCategory: { key: "new" } } };
      // Only PROJ-150 is gone
      const bulkFetch = vi.fn((keys: string[]) =>
        Promise.resolve({ issues: keys.filter((key) => key !== "PROJ-150").map((key) => ({ key, fields })) }));
      vi.mocked(jiraClientMod.JiraClient).mockImplementation(function () {
        return { searchJql: vi.fn().mockResolvedValue({ issues: [] }), bulkFetch, getIssue: vi.fn() } as any;
      } as any);
      configStore.updateConfig({ enableTracking: true });
      configStore.updateJiraConfig({ enabled: true, siteUrl: "https://test.atlassian.net", siteName: "Test Site", authMethod: "oauth" });
      const keys = Array.from({ length: 150 }, (_, i) => `PROJ-${i + 1}`);
      viewStore.updateViewState({
        trackedItems: keys.map((jiraKey, i) => ({
          id: i + 1, type: "jiraIssue" as const, source: "jira" as const, repoFullName: "", title: jiraKey, addedAt: 1, jiraKey,
        })),
      });

      render(() => <DashboardPage />);

      await waitFor(() => expect(viewStore.viewState.trackedItems.length).toBe(149));
      expect(bulkFetch.mock.calls.map(([batch]) => batch)).toEqual([keys.slice(0, 100), keys.slice(100)]);
    });
  });
});

describe("DashboardPage — events poll targeted merge", () => {
  it("preserves tracked-user-only items from affected repos", async () => {
    const trackedUserIssue = makeIssue({ id: 99, title: "Tracked user only", repoFullName: "org/repo", surfacedBy: ["other-user"] });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [trackedUserIssue, makeIssue({ id: 1, title: "My issue", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => { screen.getByText("org/repo"); });

    const targetedData: DashboardData = {
      issues: [makeIssue({ id: 1, title: "My issue updated", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    };
    capturedOnTargetedData?.(targetedData, ["org/repo"], mockIdentityEpochValue);

    await waitFor(() => {
      screen.getByText("2 issues");
    });
  });

  it("merges surfacedBy annotations via union for issues", async () => {
    const sharedIssue = makeIssue({ id: 50, title: "Shared", repoFullName: "org/repo", surfacedBy: ["primary", "tracked-user"] });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [sharedIssue],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => { screen.getByText("org/repo"); });

    const targetedIssue = makeIssue({ id: 50, title: "Shared updated", repoFullName: "org/repo", surfacedBy: ["primary"] });
    const targetedData: DashboardData = {
      issues: [targetedIssue],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    };
    capturedOnTargetedData?.(targetedData, ["org/repo"], mockIdentityEpochValue);

    await waitFor(() => {
      screen.getByText("1 issue");
    });

    // handleTargetedData mutates data items in-place before merging into the store
    expect(targetedIssue.surfacedBy).toEqual(expect.arrayContaining(["primary", "tracked-user"]));
    expect(targetedIssue.surfacedBy).toHaveLength(2);
  });

  it("merges surfacedBy annotations via union for pull requests", async () => {
    const sharedPR = makePullRequest({ id: 60, repoFullName: "org/repo", surfacedBy: ["primary", "tracked-user"] });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [sharedPR],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(capturedOnTargetedData).not.toBeNull());

    const targetedPR = makePullRequest({ id: 60, repoFullName: "org/repo", surfacedBy: ["primary"] });
    const targetedData: DashboardData = {
      issues: [],
      pullRequests: [targetedPR],
      workflowRuns: [],
      errors: [],
    };
    capturedOnTargetedData?.(targetedData, ["org/repo"], mockIdentityEpochValue);

    // handleTargetedData mutates data items in-place before merging into the store
    expect(targetedPR.surfacedBy).toEqual(expect.arrayContaining(["primary", "tracked-user"]));
    expect(targetedPR.surfacedBy).toHaveLength(2);
  });

  it("calls detectNewItems and dispatchNotifications after targeted merge", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(capturedOnTargetedData).not.toBeNull());

    const notifLib = await import("../../src/app/lib/notifications");
    vi.mocked(notifLib.detectNewItems).mockClear();
    vi.mocked(notifLib.dispatchNotifications).mockClear();

    const targetedData: DashboardData = {
      issues: [makeIssue({ id: 200, title: "New via events", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    };
    capturedOnTargetedData?.(targetedData, ["org/repo"], mockIdentityEpochValue);

    expect(vi.mocked(notifLib.detectNewItems)).toHaveBeenCalledWith(targetedData);
    expect(vi.mocked(notifLib.dispatchNotifications)).toHaveBeenCalled();
  });

  it("calls seedHotSetsFromTargeted after targeted merge", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(capturedOnTargetedData).not.toBeNull());

    vi.mocked(pollService.seedHotSetsFromTargeted).mockClear();

    const targetedData: DashboardData = {
      issues: [],
      pullRequests: [makePullRequest({ id: 300, repoFullName: "org/repo" })],
      workflowRuns: [],
      errors: [],
    };
    capturedOnTargetedData?.(targetedData, ["org/repo"], mockIdentityEpochValue);

    expect(vi.mocked(pollService.seedHotSetsFromTargeted)).toHaveBeenCalledWith(targetedData);
  });

  it("does not update lastRefreshedAt after targeted merge (MCP relay exclusion)", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [makeIssue({ id: 1, repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => { screen.getByText("org/repo"); });

    // The targeted merge callback does NOT call setDashboardData with a new
    // lastRefreshedAt — it uses produce() which only modifies issues/PRs/runs.
    // This means the MCP relay effect (which tracks lastRefreshedAt) won't fire.
    // We verify this by checking that rebuildHotSets is NOT called (it's only
    // called on full refresh, not targeted merge).
    vi.mocked(pollService.rebuildHotSets).mockClear();

    const targetedData: DashboardData = {
      issues: [makeIssue({ id: 1, title: "Updated", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    };
    capturedOnTargetedData?.(targetedData, ["org/repo"], mockIdentityEpochValue);

    // seedHotSetsFromTargeted is called (additive), NOT rebuildHotSets (full replacement)
    expect(vi.mocked(pollService.rebuildHotSets)).not.toHaveBeenCalled();
    expect(vi.mocked(pollService.seedHotSetsFromTargeted)).toHaveBeenCalledWith(targetedData);
  });
});

describe("DashboardPage — events poll targeted merge", () => {
  it("preserves tracked-user-only items from affected repos", async () => {
    const trackedUserIssue = makeIssue({ id: 99, title: "Tracked user only", repoFullName: "org/repo", surfacedBy: ["other-user"] });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [trackedUserIssue, makeIssue({ id: 1, title: "My issue", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => { screen.getByText("org/repo"); });

    const targetedData: DashboardData = {
      issues: [makeIssue({ id: 1, title: "My issue updated", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    };
    capturedOnTargetedData?.(targetedData, ["org/repo"], mockIdentityEpochValue);

    await waitFor(() => {
      screen.getByText("2 issues");
    });
  });

  it("merges surfacedBy annotations via union for issues", async () => {
    const sharedIssue = makeIssue({ id: 50, title: "Shared", repoFullName: "org/repo", surfacedBy: ["primary", "tracked-user"] });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [sharedIssue],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => { screen.getByText("org/repo"); });

    const targetedIssue = makeIssue({ id: 50, title: "Shared updated", repoFullName: "org/repo", surfacedBy: ["primary"] });
    const targetedData: DashboardData = {
      issues: [targetedIssue],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    };
    capturedOnTargetedData?.(targetedData, ["org/repo"], mockIdentityEpochValue);

    await waitFor(() => {
      screen.getByText("1 issue");
    });

    // handleTargetedData mutates data items in-place before merging into the store
    expect(targetedIssue.surfacedBy).toEqual(expect.arrayContaining(["primary", "tracked-user"]));
    expect(targetedIssue.surfacedBy).toHaveLength(2);
  });

  it("merges surfacedBy annotations via union for pull requests", async () => {
    const sharedPR = makePullRequest({ id: 60, repoFullName: "org/repo", surfacedBy: ["primary", "tracked-user"] });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [sharedPR],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(capturedOnTargetedData).not.toBeNull());

    const targetedPR = makePullRequest({ id: 60, repoFullName: "org/repo", surfacedBy: ["primary"] });
    const targetedData: DashboardData = {
      issues: [],
      pullRequests: [targetedPR],
      workflowRuns: [],
      errors: [],
    };
    capturedOnTargetedData?.(targetedData, ["org/repo"], mockIdentityEpochValue);

    // handleTargetedData mutates data items in-place before merging into the store
    expect(targetedPR.surfacedBy).toEqual(expect.arrayContaining(["primary", "tracked-user"]));
    expect(targetedPR.surfacedBy).toHaveLength(2);
  });

  it("calls detectNewItems and dispatchNotifications after targeted merge", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(capturedOnTargetedData).not.toBeNull());

    const notifLib = await import("../../src/app/lib/notifications");
    vi.mocked(notifLib.detectNewItems).mockClear();
    vi.mocked(notifLib.dispatchNotifications).mockClear();

    const targetedData: DashboardData = {
      issues: [makeIssue({ id: 200, title: "New via events", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    };
    capturedOnTargetedData?.(targetedData, ["org/repo"], mockIdentityEpochValue);

    expect(vi.mocked(notifLib.detectNewItems)).toHaveBeenCalledWith(targetedData);
    expect(vi.mocked(notifLib.dispatchNotifications)).toHaveBeenCalled();
  });

  it("calls seedHotSetsFromTargeted after targeted merge", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(capturedOnTargetedData).not.toBeNull());

    vi.mocked(pollService.seedHotSetsFromTargeted).mockClear();

    const targetedData: DashboardData = {
      issues: [],
      pullRequests: [makePullRequest({ id: 300, repoFullName: "org/repo" })],
      workflowRuns: [],
      errors: [],
    };
    capturedOnTargetedData?.(targetedData, ["org/repo"], mockIdentityEpochValue);

    expect(vi.mocked(pollService.seedHotSetsFromTargeted)).toHaveBeenCalledWith(targetedData);
  });

  it("does not update lastRefreshedAt after targeted merge (MCP relay exclusion)", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [makeIssue({ id: 1, repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => { screen.getByText("org/repo"); });

    // The targeted merge callback does NOT call setDashboardData with a new
    // lastRefreshedAt — it uses produce() which only modifies issues/PRs/runs.
    // This means the MCP relay effect (which tracks lastRefreshedAt) won't fire.
    // We verify this by checking that rebuildHotSets is NOT called (it's only
    // called on full refresh, not targeted merge).
    vi.mocked(pollService.rebuildHotSets).mockClear();

    const targetedData: DashboardData = {
      issues: [makeIssue({ id: 1, title: "Updated", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    };
    capturedOnTargetedData?.(targetedData, ["org/repo"], mockIdentityEpochValue);

    // seedHotSetsFromTargeted is called (additive), NOT rebuildHotSets (full replacement)
    expect(vi.mocked(pollService.rebuildHotSets)).not.toHaveBeenCalled();
    expect(vi.mocked(pollService.seedHotSetsFromTargeted)).toHaveBeenCalledWith(targetedData);
  });

  it("preserves prior enrichment in handleTargetedData when targeted PR arrives with enriched: false", async () => {
    const enrichedPR = makePullRequest({
      id: 61,
      repoFullName: "org/repo",
      enriched: true,
      autoMergeMethod: "SQUASH",
      viewerReviewRequested: true,
      viewerLatestReviewState: "CHANGES_REQUESTED",
      checkStatus: "success",
      headSha: "1111111111111111111111111111111111111111",
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [enrichedPR],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(capturedOnTargetedData).not.toBeNull());

    const unenrichedTargetedPR = makePullRequest({
      id: 61,
      repoFullName: "org/repo",
      enriched: false,
      autoMergeMethod: null,
      viewerReviewRequested: false,
      viewerLatestReviewState: null,
      checkStatus: null,
      headSha: "",
    });
    const targetedData: DashboardData = {
      issues: [],
      pullRequests: [unenrichedTargetedPR],
      workflowRuns: [],
      errors: [],
    };
    capturedOnTargetedData?.(targetedData, ["org/repo"], mockIdentityEpochValue);

    expect(unenrichedTargetedPR.enriched).toBe(true);
    expect(unenrichedTargetedPR.autoMergeMethod).toBe("SQUASH");
    expect(unenrichedTargetedPR.viewerReviewRequested).toBe(true);
    expect(unenrichedTargetedPR.viewerLatestReviewState).toBe("CHANGES_REQUESTED");
    expect(unenrichedTargetedPR.checkStatus).toBe("success");
    expect(unenrichedTargetedPR.headSha).toBe("1111111111111111111111111111111111111111");
  });
});

describe("DashboardPage — dependency pre-exclusivity", () => {
  it("excludes dep bot PRs from the Pull Requests tab", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({ id: 1, title: "Bump lodash from 4.0 to 5.0", userLogin: "dependabot[bot]" }),
        makePullRequest({ id: 2, title: "Normal feature PR", userLogin: "developer" }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      const prTab = screen.getByRole("tab", { name: /Pull Requests/ });
      expect(prTab.textContent?.replace(/\D+/g, "")).toBe("1");
    });
  });

  it("shows the Dependencies tab when dep bot PRs exist", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({ id: 1, title: "Bump lodash from 4.0 to 5.0", userLogin: "dependabot[bot]" }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Dependencies/ })).toBeTruthy();
    });
  });

  it("does not show the Dependencies tab when config.dependencies.enabled is false", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({ id: 1, title: "Bump lodash from 4.0 to 5.0", userLogin: "dependabot[bot]" }),
      ],
      workflowRuns: [],
      errors: [],
    });

    configStore.updateConfig({ dependencies: { enabled: false, rebaseLabel: "rebase", excludedOrgs: [], excludedRepos: [] } });

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.queryByRole("tab", { name: /Dependencies/ })).toBeNull();
    });
  });

  it("does not show the Dependencies tab when no dep PRs exist", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({ id: 1, title: "Normal feature PR", userLogin: "developer" }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.queryByRole("tab", { name: /Dependencies/ })).toBeNull();
    });
  });

  it("dep PRs appear on Pull Requests tab when dependencies feature is disabled", async () => {
    configStore.updateConfig({ dependencies: { enabled: false, rebaseLabel: "rebase", excludedOrgs: [], excludedRepos: [] } });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({ id: 1, title: "Bump lodash from 4.0 to 5.0", userLogin: "dependabot[bot]" }),
        makePullRequest({ id: 2, title: "Normal feature PR", userLogin: "developer" }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      const prTab = screen.getByRole("tab", { name: /Pull Requests/ });
      expect(prTab.textContent?.replace(/\D+/g, "")).toBe("2");
    });
  });

  it("Dependencies tab count reflects dep PR count (excluding ignored)", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({ id: 1, title: "Bump lodash from 4.0 to 5.0", userLogin: "dependabot[bot]" }),
        makePullRequest({ id: 2, title: "Bump react from 17 to 18", userLogin: "dependabot[bot]" }),
        makePullRequest({ id: 3, title: "Normal feature PR", userLogin: "developer" }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      const depsTab = screen.getByRole("tab", { name: /Dependencies/ });
      expect(depsTab.textContent?.replace(/\D+/g, "")).toBe("2");
    });

    viewStore.ignoreItem({ id: 1, type: "pullRequest", repo: "owner/repo", title: "Bump lodash", ignoredAt: Date.now() });
    await waitFor(() => {
      const depsTab = screen.getByRole("tab", { name: /Dependencies/ });
      expect(depsTab.textContent?.replace(/\D+/g, "")).toBe("1");
    });
  });

  it("dep PRs are excluded from exclusive custom tab ownership", async () => {
    configStore.addCustomTab({
      id: "custom-prs",
      name: "Custom PRs",
      baseType: "pullRequests",
      exclusive: true,
      orgScope: [],
      repoScope: [{ owner: "owner", name: "repo", fullName: "owner/repo" }],
      filterPreset: {},
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({ id: 1, title: "Bump lodash from 4.0 to 5.0", userLogin: "dependabot[bot]", repoFullName: "owner/repo" }),
        makePullRequest({ id: 2, title: "Normal feature PR", userLogin: "developer", repoFullName: "owner/repo" }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      const customTab = screen.getByRole("tab", { name: /Custom PRs/ });
      expect(customTab.textContent?.replace(/\D+/g, "")).toBe("1");
    });
  });

  it("excludes dep PRs from visiblePullRequests even when no exclusive custom tabs exist", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({ id: 1, title: "Bump lodash from 4.0 to 5.0", userLogin: "dependabot[bot]" }),
        makePullRequest({ id: 2, title: "Normal feature PR", userLogin: "developer" }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      const prTab = screen.getByRole("tab", { name: /Pull Requests/ });
      expect(prTab.textContent?.replace(/\D+/g, "")).toBe("1");
      const depsTab = screen.getByRole("tab", { name: /Dependencies/ });
      expect(depsTab.textContent?.replace(/\D+/g, "")).toBe("1");
    });
  });

  it("PersonalSummaryStrip PR counts exclude dep bot PRs via pre-exclusivity", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({
          id: 1,
          title: "Bump lodash from 4.0 to 5.0",
          userLogin: "dependabot[bot]",
          checkStatus: "success",
          reviewDecision: "APPROVED",
          draft: false,
        }),
        makePullRequest({
          id: 2,
          title: "My feature PR",
          userLogin: "testuser",
          checkStatus: "success",
          reviewDecision: "APPROVED",
          draft: false,
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      const readyToMerge = screen.getByText(/ready to merge/);
      expect(readyToMerge.textContent).toMatch(/^1\s/);
    });
  });
});

// ── Dependencies tab — repo/org exclusion filtering ──────────────────────────

describe("DashboardPage — dependency exclusions", () => {
  it("excludedRepos hides that repo's dependency PR from the Dependencies tab", async () => {
    configStore.updateConfig({
      dependencies: {
        ...configStore.config.dependencies,
        excludedRepos: [{ owner: "owner", name: "excluded-repo", fullName: "owner/excluded-repo" }],
      },
    });

    const user = userEvent.setup();

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({
          repoFullName: "owner/excluded-repo",
          title: "Bump lodash from 4.1 to 4.2",
          userLogin: "dependabot[bot]",
          headRef: "dependabot/npm_and_yarn/lodash-4.2",
        }),
        makePullRequest({
          repoFullName: "owner/other-repo",
          title: "Bump axios from 0.27 to 1.0",
          userLogin: "dependabot[bot]",
          headRef: "dependabot/npm_and_yarn/axios-1.0.0",
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      const depsTab = screen.getByRole("tab", { name: /Dependencies/ });
      expect(depsTab.textContent?.replace(/\D+/g, "")).toBe("1");
    });

    await user.click(screen.getByRole("tab", { name: /Dependencies/ }));
    await waitFor(() => {
      expect(screen.getByText("axios: 0.27 → 1.0")).toBeDefined();
      expect(screen.queryByText("lodash: 4.1 → 4.2")).toBeNull();
    });
  });

  it("excluded repo's dependency PR does not leak into the Pull Requests tab (exclusivity preserved)", async () => {
    configStore.updateConfig({
      dependencies: {
        ...configStore.config.dependencies,
        excludedRepos: [{ owner: "owner", name: "excluded-repo", fullName: "owner/excluded-repo" }],
      },
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({
          repoFullName: "owner/excluded-repo",
          title: "Bump lodash from 4.1 to 4.2",
          userLogin: "dependabot[bot]",
          headRef: "dependabot/npm_and_yarn/lodash-4.2",
        }),
        makePullRequest({
          repoFullName: "owner/other-repo",
          title: "Bump axios from 0.27 to 1.0",
          userLogin: "dependabot[bot]",
          headRef: "dependabot/npm_and_yarn/axios-1.0.0",
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      const prTab = screen.getByRole("tab", { name: /^Pull Requests/ });
      expect(prTab.textContent?.replace(/\D+/g, "")).toBe("0");
    });
  });

  it("excludedOrgs hides that org's repo's dependency PR from the Dependencies tab", async () => {
    configStore.updateConfig({
      dependencies: {
        ...configStore.config.dependencies,
        excludedOrgs: ["excluded-org"],
      },
    });

    const user = userEvent.setup();

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({
          repoFullName: "excluded-org/repo-a",
          title: "Bump lodash from 4.1 to 4.2",
          userLogin: "dependabot[bot]",
          headRef: "dependabot/npm_and_yarn/lodash-4.2",
        }),
        makePullRequest({
          repoFullName: "other-org/repo-b",
          title: "Bump axios from 0.27 to 1.0",
          userLogin: "dependabot[bot]",
          headRef: "dependabot/npm_and_yarn/axios-1.0.0",
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      const depsTab = screen.getByRole("tab", { name: /Dependencies/ });
      expect(depsTab.textContent?.replace(/\D+/g, "")).toBe("1");
    });

    await user.click(screen.getByRole("tab", { name: /Dependencies/ }));
    await waitFor(() => {
      expect(screen.getByText("axios: 0.27 → 1.0")).toBeDefined();
      expect(screen.queryByText("lodash: 4.1 → 4.2")).toBeNull();
    });
  });

  it("excludedOrgs repo's dependency PR does not leak into the Pull Requests tab (exclusivity preserved)", async () => {
    configStore.updateConfig({
      dependencies: {
        ...configStore.config.dependencies,
        excludedOrgs: ["excluded-org"],
      },
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({
          repoFullName: "excluded-org/repo-a",
          title: "Bump lodash from 4.1 to 4.2",
          userLogin: "dependabot[bot]",
          headRef: "dependabot/npm_and_yarn/lodash-4.2",
        }),
        makePullRequest({
          repoFullName: "other-org/repo-b",
          title: "Bump axios from 0.27 to 1.0",
          userLogin: "dependabot[bot]",
          headRef: "dependabot/npm_and_yarn/axios-1.0.0",
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      const prTab = screen.getByRole("tab", { name: /^Pull Requests/ });
      expect(prTab.textContent?.replace(/\D+/g, "")).toBe("0");
    });
  });

  it("excluded repo's Dependency Dashboard issue is skipped for abandoned-package detection", async () => {
    configStore.updateConfig({
      dependencies: {
        ...configStore.config.dependencies,
        excludedRepos: [{ owner: "owner", name: "excluded-repo", fullName: "owner/excluded-repo" }],
      },
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({
          title: "Dependency Dashboard",
          userLogin: "renovate[bot]",
          nodeId: "DASH_excluded",
          repoFullName: "owner/excluded-repo",
          state: "OPEN",
        }),
        makeIssue({
          title: "Dependency Dashboard",
          userLogin: "renovate[bot]",
          nodeId: "DASH_other",
          repoFullName: "owner/other-repo",
          state: "OPEN",
        }),
      ],
      pullRequests: [
        makePullRequest({
          repoFullName: "owner/excluded-repo",
          title: "Bump lodash from 4.1 to 4.2",
          userLogin: "dependabot[bot]",
          headRef: "dependabot/npm_and_yarn/lodash-4.2",
        }),
        makePullRequest({
          repoFullName: "owner/other-repo",
          title: "Bump axios from 0.27 to 1.0",
          userLogin: "dependabot[bot]",
          headRef: "dependabot/npm_and_yarn/axios-1.0.0",
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    const graphqlSpy = vi.fn().mockResolvedValue({ nodes: [], rateLimit: null });
    vi.mocked(githubService.getClient).mockReturnValue({ graphql: graphqlSpy } as unknown as ReturnType<typeof githubService.getClient>);

    vi.mocked(pollService.createPollCoordinator).mockImplementation((_getInterval, fetchAll) => {
      const [lastRefreshAt, setLastRefreshAt] = createSignal<Date | null>(null);
      void fetchAll().then(() => setLastRefreshAt(new Date())).catch(() => {});
      return { isRefreshing: () => false, lastRefreshAt, manualRefresh: vi.fn(), markExternalRefresh: vi.fn(), destroy: vi.fn() };
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalled());

    const [, variables] = graphqlSpy.mock.calls[0] as [string, { ids: string[] }];
    expect(variables.ids).toContain("DASH_other");
    expect(variables.ids).not.toContain("DASH_excluded");
  });

  it("depMeta cache entry for an excluded-but-still-tracked PR survives pruning", async () => {
    const EXCLUDED_REPO = { owner: "owner", name: "excluded-repo", fullName: "owner/excluded-repo" };
    const RENOVATE_BODY = [
      "| Package | Update | Change |",
      "|---|---|---|",
      "| some-pkg | minor | `1.0.0` → `1.1.0` |",
    ].join("\n");

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({
          id: 100,
          nodeId: "PR_A",
          repoFullName: EXCLUDED_REPO.fullName,
          title: "Update dependency some-pkg",
          userLogin: "dependabot[bot]",
          headRef: "dependabot/npm_and_yarn/some-pkg",
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    const graphqlSpy = vi.fn().mockResolvedValue({
      nodes: [{ databaseId: 100, body: RENOVATE_BODY }],
      rateLimit: null,
    });
    vi.mocked(githubService.getClient).mockReturnValue({ graphql: graphqlSpy } as unknown as ReturnType<typeof githubService.getClient>);

    render(() => <DashboardPage />);
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      const raw = localStorage.getItem("github-tracker:dep-meta");
      expect(raw && JSON.parse(raw)).toHaveProperty("100");
    });

    // Exclude the repo, then poll again with a second PR needing its own body
    // fetch — this re-runs the effect (and its prune step) without which the
    // prune logic never executes again.
    configStore.updateConfig({
      dependencies: { ...configStore.config.dependencies, excludedRepos: [EXCLUDED_REPO] },
    });
    graphqlSpy.mockResolvedValue({
      nodes: [{ databaseId: 200, body: RENOVATE_BODY }],
      rateLimit: null,
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({
          id: 100,
          nodeId: "PR_A",
          repoFullName: EXCLUDED_REPO.fullName,
          title: "Update dependency some-pkg",
          userLogin: "dependabot[bot]",
          headRef: "dependabot/npm_and_yarn/some-pkg",
        }),
        makePullRequest({
          id: 200,
          nodeId: "PR_B",
          repoFullName: "owner/other-repo",
          title: "Update dependency other-pkg",
          userLogin: "dependabot[bot]",
          headRef: "dependabot/npm_and_yarn/other-pkg",
        }),
      ],
      workflowRuns: [],
      errors: [],
    });
    if (capturedFetchAll) await capturedFetchAll();

    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(2));
    await waitFor(() => {
      const raw = localStorage.getItem("github-tracker:dep-meta");
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      // PR-A (id 100) is excluded from the visible set but must survive
      // pruning — the prune step keys off the unfiltered dependency set.
      expect(parsed).toHaveProperty("100");
      expect(parsed).toHaveProperty("200");
    });
  });
});

describe("DashboardPage — pruneJiraCustomOrder on refresh", () => {
  // Draining the microtask queue deterministically (no real-time sleep) —
  // same pattern as flushPromises() in tests/services/poll.test.ts and
  // tests/services/events-poll.test.ts. fetchJiraAssigned() has no
  // intervening `await` between the searchJql resolution and the
  // scope/truncation-gated prune call, so a handful of microtask ticks is
  // enough to guarantee that code has run before we assert on the result.
  async function flushPromises(): Promise<void> {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }

  // Shared mock scaffolding for all three tests below: each needs jiraAuth,
  // isJiraAuthenticated, and JiraClient to behave differently from the
  // default mocks configured in the outer beforeEach, which requires a
  // fully isolated module reload (vi.resetModules() + vi.doMock() + fresh
  // dynamic imports). The only thing that varies between tests is the
  // searchJql mock's resolved value.
  async function setupPruneTestMocks(mockSearchJql: ReturnType<typeof vi.fn>) {
    vi.resetModules();
    authClearCallbacks.length = 0;

    vi.doMock("../../src/app/stores/auth", () => ({
      clearAuth: vi.fn(),
      expireToken: vi.fn(),
      token: () => "fake-token",
      user: () => ({ login: "testuser", avatar_url: "", name: "Test User" }),
      isAuthenticated: () => true,
      onAuthCleared: vi.fn((cb: () => void) => { authClearCallbacks.push(cb); }),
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
      identityEpoch: () => 0,
    }));

    const MockJiraClient = vi.fn(function (this: Record<string, unknown>) {
      this.searchJql = mockSearchJql;
      this.bulkFetch = vi.fn().mockResolvedValue({ issues: [], errors: [] });
    });
    vi.doMock("../../src/app/services/jira-client", () => ({
      JiraClient: MockJiraClient,
      JiraProxyClient: vi.fn(),
      JiraApiError: class JiraApiError extends Error {
        status: number;
        constructor(status: number, _body: unknown, message: string) {
          super(message);
          this.status = status;
        }
      },
      DEFAULT_FIELDS: ["summary", "status", "priority", "assignee", "project", "updated", "issuetype", "created"],
    }));

    vi.doMock("../../src/app/services/poll", () => ({
      fetchAllData: vi.fn().mockResolvedValue({
        issues: [], pullRequests: [], workflowRuns: [], errors: [],
      }),
      createPollCoordinator: vi.fn().mockImplementation(
        (_getInterval: unknown, fetchAll: () => Promise<DashboardData>) => {
          void fetchAll().catch(() => {});
          return { isRefreshing: () => false, lastRefreshAt: () => null, manualRefresh: vi.fn(), markExternalRefresh: vi.fn(), destroy: vi.fn() };
        }
      ),
      createHotPollCoordinator: vi.fn().mockImplementation(() => ({ destroy: vi.fn() })),
      createEventsPollCoordinator: vi.fn().mockImplementation(() => ({ destroy: vi.fn() })),
      rebuildHotSets: vi.fn(),
      seedHotSetsFromTargeted: vi.fn(),
      clearHotSets: vi.fn(),
      getHotPollGeneration: vi.fn().mockReturnValue(0),
    }));

    // Fresh imports after mock registration
    const freshView = await import("../../src/app/stores/view");
    const freshConfig = await import("../../src/app/stores/config");
    const freshDash = await import("../../src/app/components/dashboard/DashboardPage");

    freshView.resetViewState();
    freshConfig.resetConfig();
    freshConfig.updateJiraConfig({ enabled: true, siteUrl: "https://test.atlassian.net", siteName: "Test Site", authMethod: "oauth" });

    return { freshView, freshConfig, freshDash };
  }

  it("prunes jiraCustomOrder entries absent from assigned-scope results", async () => {
    const mockSearchJql = vi.fn().mockResolvedValue({
      issues: [
        {
          id: "1001", key: "PROJ-1", self: "https://test.atlassian.net/rest/api/3/issue/1001",
          fields: {
            summary: "First issue", status: { id: "1", name: "To Do", statusCategory: { id: 2, key: "new" as const, name: "To Do" } },
            priority: { id: "3", name: "Medium" }, assignee: null,
            project: { id: "10000", key: "PROJ", name: "Project" },
          },
        },
        {
          id: "1003", key: "PROJ-3", self: "https://test.atlassian.net/rest/api/3/issue/1003",
          fields: {
            summary: "Third issue", status: { id: "1", name: "To Do", statusCategory: { id: 2, key: "new" as const, name: "To Do" } },
            priority: { id: "3", name: "Medium" }, assignee: null,
            project: { id: "10000", key: "PROJ", name: "Project" },
          },
        },
      ],
      // No nextPageToken: this is the complete result set — safe to prune.
      maxResults: 100, startAt: 0,
    });

    const { freshView, freshDash } = await setupPruneTestMocks(mockSearchJql);
    freshView.setJiraCustomOrder(["PROJ-1", "PROJ-2", "PROJ-3"]);

    render(() => <freshDash.default />);

    await waitFor(() => {
      expect(freshView.viewState.jiraCustomOrder).toEqual(["PROJ-1", "PROJ-3"]);
    }, { timeout: 3000 });
  });

  it("does NOT prune jiraCustomOrder when a non-assigned scope is active", async () => {
    // This is the primary regression test for the scope gate at
    // DashboardPage.tsx (`if (scope === JIRA_CUSTOM_ORDER_SCOPE)`). It mounts
    // the real <DashboardPage /> and lets the real fetchJiraAssigned() run,
    // activating scope "reported" before mount and returning Jira results
    // that deliberately share NO keys with the existing jiraCustomOrder. If
    // the gate were ever inverted or removed, the real prune call would wipe
    // jiraCustomOrder down to [] here.
    const mockSearchJql = vi.fn().mockResolvedValue({
      issues: [
        {
          id: "2001", key: "OTHER-1", self: "https://test.atlassian.net/rest/api/3/issue/2001",
          fields: {
            summary: "Reported issue", status: { id: "1", name: "To Do", statusCategory: { id: 2, key: "new" as const, name: "To Do" } },
            priority: { id: "3", name: "Medium" }, assignee: null,
            project: { id: "20000", key: "OTHER", name: "Other Project" },
          },
        },
      ],
      maxResults: 100, startAt: 0,
    });

    const { freshView, freshDash } = await setupPruneTestMocks(mockSearchJql);
    freshView.setJiraCustomOrder(["PROJ-1", "PROJ-2", "PROJ-3"]);
    // Activate a non-"assigned" scope BEFORE mount, so the immediate
    // on-mount fetchJiraAssigned() call reads scope "reported" from
    // viewState.tabFilters.jiraAssigned — exactly the branch the gate at
    // DashboardPage.tsx is supposed to skip pruning for.
    freshView.setTabFilter("jiraAssigned", "scope", "reported");

    render(() => <freshDash.default />);

    // Wait for the real fetchJiraAssigned() to actually invoke searchJql...
    await waitFor(() => {
      expect(mockSearchJql).toHaveBeenCalled();
    }, { timeout: 3000 });
    // ...then deterministically flush the microtask queue so the code after
    // the awaited searchJql call (setJiraIssues + the scope-gated prune
    // call) has actually finished running before we assert on the result.
    await flushPromises();

    expect(freshView.viewState.jiraCustomOrder).toEqual(["PROJ-1", "PROJ-2", "PROJ-3"]);
  });

  it("does NOT prune jiraCustomOrder when the assigned-scope result is truncated by pagination", async () => {
    // Regression test for the truncation guard at DashboardPage.tsx
    // (`result.nextPageToken === undefined`). searchJql returns only 2
    // issues and a defined nextPageToken — simulating a user with more than
    // maxResults assigned non-done issues, where the real API paginates via
    // an opaque cursor rather than reporting a total match count.
    // pruneJiraCustomOrder must NOT run here: treating "not in this page" as
    // "no longer exists" would permanently delete the custom-order position
    // for issues that are simply on a later page, not actually gone.
    const mockSearchJql = vi.fn().mockResolvedValue({
      issues: [
        {
          id: "1001", key: "PROJ-1", self: "https://test.atlassian.net/rest/api/3/issue/1001",
          fields: {
            summary: "First issue", status: { id: "1", name: "To Do", statusCategory: { id: 2, key: "new" as const, name: "To Do" } },
            priority: { id: "3", name: "Medium" }, assignee: null,
            project: { id: "10000", key: "PROJ", name: "Project" },
          },
        },
        {
          id: "1002", key: "PROJ-2", self: "https://test.atlassian.net/rest/api/3/issue/1002",
          fields: {
            summary: "Second issue", status: { id: "1", name: "To Do", statusCategory: { id: 2, key: "new" as const, name: "To Do" } },
            priority: { id: "3", name: "Medium" }, assignee: null,
            project: { id: "10000", key: "PROJ", name: "Project" },
          },
        },
      ],
      // A defined nextPageToken means more results exist beyond this page:
      // the API result is truncated.
      nextPageToken: "some-token-value", maxResults: 100, startAt: 0,
    });

    const { freshView, freshDash } = await setupPruneTestMocks(mockSearchJql);
    // PROJ-3 is not present in the (truncated) search results but must
    // survive because the result set is incomplete.
    freshView.setJiraCustomOrder(["PROJ-1", "PROJ-2", "PROJ-3"]);

    render(() => <freshDash.default />);

    // Wait for the real fetchJiraAssigned() to actually invoke searchJql...
    await waitFor(() => {
      expect(mockSearchJql).toHaveBeenCalled();
    }, { timeout: 3000 });
    // ...then deterministically flush the microtask queue so the code after
    // the awaited searchJql call (setJiraIssues + the truncation-gated
    // prune call) has actually finished running before we assert on the
    // result.
    await flushPromises();

    expect(freshView.viewState.jiraCustomOrder).toEqual(["PROJ-1", "PROJ-2", "PROJ-3"]);
  });
});

// ── Dependencies tab — depBodies effect and GraphQL secondary rate limit ───────

describe("DashboardPage — depBodies effect during a GraphQL secondary rate limit", () => {
  function makeDepPR() {
    return makePullRequest({
      id: 100,
      nodeId: "PR_A",
      repoFullName: "owner/repo",
      title: "Update dependency some-pkg",
      userLogin: "dependabot[bot]",
      headRef: "dependabot/npm_and_yarn/some-pkg",
    });
  }

  function mockRefreshWith(depPR: ReturnType<typeof makeDepPR>) {
    // Fresh array each time so Solid's store sees a reference change and re-runs the effect.
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [depPR],
      workflowRuns: [],
      errors: [],
    });
  }

  it("does not call the body fetch while a GraphQL cooldown is active, and fetches on the next refresh once it clears", async () => {
    const rl = await import("../../src/app/lib/secondary-rate-limit");
    rl.resetSecondaryRateLimit();
    rl.recordSecondaryRateLimit("graphql", 60);
    try {
      const graphqlSpy = vi.fn().mockResolvedValue({
        nodes: [{ databaseId: 100, body: "not a renovate table" }],
        rateLimit: null,
      });
      vi.mocked(githubService.getClient).mockReturnValue(
        { graphql: graphqlSpy } as unknown as ReturnType<typeof githubService.getClient>,
      );
      const depPR = makeDepPR();
      mockRefreshWith(depPR);

      render(() => <DashboardPage />);
      await waitFor(() => expect(pollService.fetchAllData).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 50));
      expect(graphqlSpy).not.toHaveBeenCalled();

      // A refresh during the cooldown still skips the fetch.
      mockRefreshWith(depPR);
      await capturedFetchAll?.();
      await new Promise((r) => setTimeout(r, 50));
      expect(graphqlSpy).not.toHaveBeenCalled();

      // Cooldown elapses; the next refresh re-evaluates the effect and fetches.
      rl.resetSecondaryRateLimit();
      mockRefreshWith(depPR);
      await capturedFetchAll?.();
      await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(1));
    } finally {
      rl.resetSecondaryRateLimit();
    }
  });

  it("retries a PR whose body fetch was skipped by a secondary limit on the next refresh after the cooldown clears, without the failure cooldown", async () => {
    const rl = await import("../../src/app/lib/secondary-rate-limit");
    rl.resetSecondaryRateLimit();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const graphqlSpy = vi.fn()
        .mockRejectedValueOnce(makeSecondaryRateLimitError())
        .mockResolvedValue({ nodes: [{ databaseId: 100, body: "not a renovate table" }], rateLimit: null });
      vi.mocked(githubService.getClient).mockReturnValue(
        { graphql: graphqlSpy } as unknown as ReturnType<typeof githubService.getClient>,
      );
      const depPR = makeDepPR();
      mockRefreshWith(depPR);

      render(() => <DashboardPage />);
      // First attempt is rejected with a secondary rate limit -> cooldown recorded, PR skipped.
      await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(rl.isSecondaryRateLimited("graphql")).toBe(true));
      await new Promise((r) => setTimeout(r, 100));

      // Cooldown clears. DEP_BODY_FAILURE_COOLDOWN_MS has NOT elapsed (real clock), so a
      // retry here proves the skipped PR wasn't put on the per-PR failure cooldown.
      rl.resetSecondaryRateLimit();
      mockRefreshWith(depPR);
      await capturedFetchAll?.();
      await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(2));
    } finally {
      warnSpy.mockRestore();
      rl.resetSecondaryRateLimit();
    }
  });
});

// ── Dependencies tab — depBodies fetch guard recovers from a hung request ───────

describe("DashboardPage — depBodies fetch guard recovers from a hung GraphQL request", () => {
  it("releases the _fetchingDepBodies guard after the GraphQL timeout fires, so a later poll cycle retries the fetch", async () => {
    vi.useFakeTimers();
    try {
      // Never resolves — reproduces a hung GraphQL request: without
      // raceWithTimeout, awaiting this promise would never settle, and
      // the effect's finally block (which releases _fetchingDepBodies) would
      // never run, permanently wedging the fetch-in-progress guard.
      const graphqlSpy = vi.fn(() => new Promise<never>(() => {}));
      vi.mocked(githubService.getClient).mockReturnValue(
        { graphql: graphqlSpy } as unknown as ReturnType<typeof githubService.getClient>
      );

      const depPR1 = makePullRequest({
        id: 100,
        nodeId: "PR_A",
        repoFullName: "owner/repo",
        title: "Update dependency some-pkg",
        userLogin: "dependabot[bot]",
        headRef: "dependabot/npm_and_yarn/some-pkg",
      });
      vi.mocked(pollService.fetchAllData).mockResolvedValue({
        issues: [],
        pullRequests: [depPR1],
        workflowRuns: [],
        errors: [],
      });

      render(() => <DashboardPage />);

      // vi.waitFor polls using real (un-mocked) timers even while fake timers
      // are installed, so this settles as soon as the pending microtasks from
      // fetchAllData's resolved mock and Solid's reactive depBodies effect
      // propagate — no timer advance is needed to reach the first graphql call.
      await vi.waitFor(() => {
        expect(graphqlSpy).toHaveBeenCalledTimes(1);
      }, { timeout: 5000 });

      // Advance past the body-fetch timeout. raceWithTimeout's internal
      // setTimeout fires, aborts the controller, and rejects the race;
      // fetchDepPRBodies swallows that per-batch failure (Promise.allSettled)
      // and resolves with an empty bodies Map — so the depBodies effect's
      // `finally` block runs and releases the _fetchingDepBodies guard.
      await vi.advanceTimersByTimeAsync(GRAPHQL_BODY_FETCH_TIMEOUT_MS);

      // A second dependency PR arrives on a later poll cycle. If the guard
      // was truly released, the depBodies effect fires again and retries the
      // fetch (a second graphql call). Without the timeout fix, a hung request
      // would leave the guard stuck forever and this second call would never happen.
      const depPR2 = makePullRequest({
        id: 200,
        nodeId: "PR_B",
        repoFullName: "owner/repo2",
        title: "Update dependency other-pkg",
        userLogin: "dependabot[bot]",
        headRef: "dependabot/npm_and_yarn/other-pkg",
      });
      vi.mocked(pollService.fetchAllData).mockResolvedValue({
        issues: [],
        pullRequests: [depPR1, depPR2],
        workflowRuns: [],
        errors: [],
      });
      if (capturedFetchAll) {
        await capturedFetchAll();
      }

      await vi.waitFor(() => {
        expect(graphqlSpy).toHaveBeenCalledTimes(2);
      }, { timeout: 5000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("excludes a PR whose body-fetch failed from retry until the failure cooldown elapses", async () => {
    // Only Date is faked (not setTimeout/setInterval) so we can jump the clock
    // forward by the cooldown window without executing DashboardPage's other
    // unrelated real timers/intervals along the way.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const graphqlSpy = vi.fn()
        .mockRejectedValueOnce(new Error("boom"))
        .mockResolvedValue({ nodes: [{ databaseId: 100, body: "not a renovate table" }], rateLimit: null });
      vi.mocked(githubService.getClient).mockReturnValue(
        { graphql: graphqlSpy } as unknown as ReturnType<typeof githubService.getClient>
      );

      const depPR = makePullRequest({
        id: 100,
        nodeId: "PR_A",
        repoFullName: "owner/repo",
        title: "Update dependency some-pkg",
        userLogin: "dependabot[bot]",
        headRef: "dependabot/npm_and_yarn/some-pkg",
      });
      vi.mocked(pollService.fetchAllData).mockResolvedValue({
        issues: [],
        pullRequests: [depPR],
        workflowRuns: [],
        errors: [],
      });

      render(() => <DashboardPage />);
      await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(1));
      // capturedFetchAll only awaits the poll fetch itself, not the effect's
      // fire-and-forget async body-fetch — give the (immediately-rejecting,
      // no real network delay) catch/finally chain a moment to actually
      // settle and release the guard before triggering the next poll, or it
      // races the in-flight fetch and gets silently skipped ("fetch already
      // in flight").
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Second poll cycle, same PR unchanged — the cooldown should suppress the
      // retry. Re-issue the mock with a fresh array (same PR object) so SolidJS's
      // store sees a reference change and actually re-runs dependent effects —
      // reusing the exact same array/response object across polls is a no-op
      // for reactivity and would make this test pass for the wrong reason.
      vi.mocked(pollService.fetchAllData).mockResolvedValue({
        issues: [],
        pullRequests: [depPR],
        workflowRuns: [],
        errors: [],
      });
      if (capturedFetchAll) await capturedFetchAll();
      // Real (unfaked) short delay to let the reactive effect chain settle
      // before asserting the call count did NOT increase.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(graphqlSpy).toHaveBeenCalledTimes(1);

      // Jump the clock past the cooldown window (no intervening timers run —
      // only Date.now() changes) so the PR becomes eligible again.
      vi.setSystemTime(new Date(Date.now() + DEP_BODY_FAILURE_COOLDOWN_MS));
      vi.mocked(pollService.fetchAllData).mockResolvedValue({
        issues: [],
        pullRequests: [depPR],
        workflowRuns: [],
        errors: [],
      });
      if (capturedFetchAll) await capturedFetchAll();
      await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it("prunes a stale cooldown entry when its PR leaves the dependency set, so a later reappearance is retried immediately", async () => {
    const graphqlSpy = vi.fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue({ nodes: [], rateLimit: null });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlSpy } as unknown as ReturnType<typeof githubService.getClient>
    );

    const depPRA = makePullRequest({
      id: 100,
      nodeId: "PR_A",
      repoFullName: "owner/repo",
      title: "Update dependency some-pkg",
      userLogin: "dependabot[bot]",
      headRef: "dependabot/npm_and_yarn/some-pkg",
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [depPRA],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(1));
    // capturedFetchAll only awaits the poll fetch itself, not the effect's
    // fire-and-forget async body-fetch — give the (immediately-rejecting,
    // no real network delay) catch/finally chain a moment to actually settle
    // and release the guard before triggering the next poll, or it races the
    // in-flight fetch and gets silently skipped ("fetch already in flight").
    await new Promise((resolve) => setTimeout(resolve, 100));

    // PR_A closes/merges and disappears; a new PR_B needs its own fetch —
    // this re-runs the effect (and its cooldown-prune step) even though
    // PR_A itself is no longer in toFetch.
    const depPRB = makePullRequest({
      id: 200,
      nodeId: "PR_B",
      repoFullName: "owner/repo2",
      title: "Update dependency other-pkg",
      userLogin: "dependabot[bot]",
      headRef: "dependabot/npm_and_yarn/other-pkg",
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [depPRB],
      workflowRuns: [],
      errors: [],
    });
    if (capturedFetchAll) await capturedFetchAll();
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 100));

    // PR_A reappears (e.g. reopened) well within what would have been its
    // cooldown window. If its stale cooldown entry survived PR_A leaving the
    // dependency set, it would incorrectly still be excluded here.
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [depPRA, depPRB],
      workflowRuns: [],
      errors: [],
    });
    if (capturedFetchAll) await capturedFetchAll();
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(3));

    const idsRequestedInThirdCall = (graphqlSpy.mock.calls[2]?.[1] as { ids: string[] } | undefined)?.ids ?? [];
    expect(idsRequestedInThirdCall).toContain("PR_A");
  });

  it("prunes a stale cooldown entry even when no other PR triggers a fetch in between", async () => {
    // Regression guard: the cooldown-prune loop must run on every effect
    // evaluation, not only when toFetch is non-empty — otherwise a PR that
    // fails, disappears, and reopens with nothing else needing a fetch in
    // between would stay incorrectly excluded on a stale cooldown entry.
    const graphqlSpy = vi.fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue({ nodes: [], rateLimit: null });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlSpy } as unknown as ReturnType<typeof githubService.getClient>
    );

    const depPRA = makePullRequest({
      id: 100,
      nodeId: "PR_A",
      repoFullName: "owner/repo",
      title: "Update dependency some-pkg",
      userLogin: "dependabot[bot]",
      headRef: "dependabot/npm_and_yarn/some-pkg",
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [depPRA],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 100));

    // PR_A closes/merges and disappears — no other dependency PR takes its
    // place, so toFetch is empty this cycle. The prune step must still run.
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    if (capturedFetchAll) await capturedFetchAll();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(graphqlSpy).toHaveBeenCalledTimes(1);

    // PR_A reappears (e.g. reopened) well within what would have been its
    // cooldown window. If the stale entry wasn't pruned while PR_A was absent,
    // it would incorrectly still be excluded here.
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [depPRA],
      workflowRuns: [],
      errors: [],
    });
    if (capturedFetchAll) await capturedFetchAll();
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(2));
  });
});

// ── Dependencies tab — abandonedDepsMap + dashboardIssueUrls reset on auth clear ─

describe("DashboardPage — abandonedDepsMap and dashboardIssueUrls on auth clear", () => {
  it("Dependencies tab disappears after auth clear (abandonedDepsMap reset)", async () => {
    // The module-level signals abandonedDepsMap and dashboardIssueUrls are reset
    // to empty Maps by the onAuthCleared callback alongside resetDashboardData().
    // We verify indirectly: dep PRs are cleared → Dependencies tab vanishes.
    const depPR = makePullRequest({
      id: 800,
      title: "chore(deps): update dependency lodash to v5",
      userLogin: "renovate[bot]",
      headRef: "renovate/lodash-5.x",
      state: "OPEN",
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [depPR],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);

    // Dependencies tab appears when dep PRs are present
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Dependencies/ })).toBeDefined();
    });

    // Invoke auth clear callbacks — this calls resetDashboardData() which clears
    // all PRs, and also calls setAbandonedDepsMap(new Map()) + setDashboardIssueUrls(new Map())
    expect(authClearCallbacks.length).toBeGreaterThan(0);
    for (const cb of authClearCallbacks) cb();

    // After clear, no dep PRs → enableDependencies() becomes false → tab hidden
    await waitFor(() => {
      expect(screen.queryByRole("tab", { name: /Dependencies/ })).toBeNull();
    });
  });

  it("DependenciesTab renders dep PRs when navigating to Dependencies tab", async () => {
    const user = userEvent.setup();

    const depPR = makePullRequest({
      id: 801,
      title: "Bump axios from 0.27 to 1.0",
      userLogin: "dependabot[bot]",
      headRef: "dependabot/npm_and_yarn/axios-1.0.0",
      state: "OPEN",
      enriched: true,
      checkStatus: "success",
      reviewDecision: null,
      draft: false,
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [depPR],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);

    // Click the Dependencies tab
    await waitFor(() => screen.getByRole("tab", { name: /Dependencies/ }));
    await user.click(screen.getByRole("tab", { name: /Dependencies/ }));

    // DependenciesTab renders the PR with structured title
    await waitFor(() => {
      expect(screen.getByText("axios: 0.27 → 1.0")).toBeDefined();
    });
  });
});

// ── Jira expiration UX & reactive re-auth recovery ──────────────────────────

describe("DashboardPage — Jira expiration UX and reactive re-authentication", () => {
  it("calls clearJiraAuth and pushes notification with JIRA_SETTINGS_ACTION when fetchJiraAssigned encounters JiraApiError(401)", async () => {
    vi.resetModules();
    authClearCallbacks.length = 0;

    const mockClearJiraAuth = vi.fn();
    const mockPushNotification = vi.fn();

    vi.doMock("../../src/app/stores/auth", () => ({
      clearAuth: vi.fn(),
      expireToken: vi.fn(),
      token: () => "fake-token",
      user: () => ({ login: "testuser", avatar_url: "", name: "Test User" }),
      isAuthenticated: () => true,
      onAuthCleared: vi.fn((cb: () => void) => { authClearCallbacks.push(cb); }),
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
      clearJiraAuth: mockClearJiraAuth,
      ensureJiraTokenValid: vi.fn().mockResolvedValue(true),
      adoptStoredJiraAuth: vi.fn(),
      identityEpoch: () => 0,
    }));

    class MockJiraApiError extends Error {
      status: number;
      constructor(status: number, _body: unknown, message: string) {
        super(message);
        this.status = status;
      }
    }

    const mockSearchJql = vi.fn().mockRejectedValue(new MockJiraApiError(401, null, "Unauthorized"));
    const MockJiraClient = vi.fn(function (this: Record<string, unknown>) {
      this.searchJql = mockSearchJql;
      this.bulkFetch = vi.fn().mockResolvedValue({ issues: [], errors: [] });
    });

    vi.doMock("../../src/app/services/jira-client", () => ({
      JiraClient: MockJiraClient,
      JiraProxyClient: vi.fn(),
      JiraApiError: MockJiraApiError,
      DEFAULT_FIELDS: ["summary", "status", "priority", "assignee", "project", "updated", "issuetype", "created"],
    }));

    vi.doMock("../../src/app/lib/errors", () => ({
      getErrors: vi.fn().mockReturnValue([]),
      getNotifications: vi.fn().mockReturnValue([]),
      getUnreadCount: vi.fn().mockReturnValue(0),
      markAllAsRead: vi.fn(),
      dismissError: vi.fn(),
      dismissNotificationBySource: vi.fn(),
      pushError: vi.fn(),
      pushNotification: mockPushNotification,
      clearErrors: vi.fn(),
      clearNotifications: vi.fn(),
      addMutedSource: vi.fn(),
      removeMutedSource: vi.fn(),
      isMuted: vi.fn(() => false),
      clearMutedSources: vi.fn(),
      onNotificationDismissed: vi.fn(() => vi.fn()),
    }));

    vi.doMock("../../src/app/services/poll", () => ({
      fetchAllData: vi.fn().mockResolvedValue({
        issues: [], pullRequests: [], workflowRuns: [], errors: [],
      }),
      createPollCoordinator: vi.fn().mockImplementation(
        (_getInterval: unknown, fetchAll: () => Promise<DashboardData>) => {
          void fetchAll().catch(() => {});
          return { isRefreshing: () => false, lastRefreshAt: () => null, manualRefresh: vi.fn(), markExternalRefresh: vi.fn(), destroy: vi.fn() };
        }
      ),
      createHotPollCoordinator: vi.fn().mockImplementation(() => ({ destroy: vi.fn() })),
      createEventsPollCoordinator: vi.fn().mockImplementation(() => ({ destroy: vi.fn() })),
      rebuildHotSets: vi.fn(),
      seedHotSetsFromTargeted: vi.fn(),
      clearHotSets: vi.fn(),
      getHotPollGeneration: vi.fn().mockReturnValue(0),
    }));

    const freshConfig = await import("../../src/app/stores/config");
    const freshDash = await import("../../src/app/components/dashboard/DashboardPage");
    freshConfig.resetConfig();
    freshConfig.updateJiraConfig({
      enabled: true,
      siteUrl: "https://test.atlassian.net",
      siteName: "Test Site",
      authMethod: "oauth",
    });

    render(() => <freshDash.default />);

    await waitFor(() => {
      expect(mockClearJiraAuth).toHaveBeenCalledTimes(1);
    });
    expect(mockPushNotification).toHaveBeenCalledWith(
      "jira",
      "Jira session expired — please reconnect in Settings",
      "warning",
      false,
      { label: "Open Jira settings", href: "/settings#jira" }
    );
  });

  it("silently returns without pushing a duplicate unexpected-error notification when fetchJiraAssigned catches 'Jira auth cleared during token refresh'", async () => {
    vi.resetModules();
    authClearCallbacks.length = 0;

    const mockClearJiraAuth = vi.fn();
    const mockPushNotification = vi.fn();

    vi.doMock("../../src/app/stores/auth", () => ({
      clearAuth: vi.fn(),
      expireToken: vi.fn(),
      token: () => "fake-token",
      user: () => ({ login: "testuser", avatar_url: "", name: "Test User" }),
      isAuthenticated: () => true,
      onAuthCleared: vi.fn((cb: () => void) => { authClearCallbacks.push(cb); }),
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
      clearJiraAuth: mockClearJiraAuth,
      ensureJiraTokenValid: vi.fn().mockResolvedValue(false),
      identityEpoch: () => 0,
    }));

    const mockSearchJql = vi.fn().mockRejectedValue(new Error("Jira auth cleared during token refresh"));
    const MockJiraClient = vi.fn(function (this: Record<string, unknown>) {
      this.searchJql = mockSearchJql;
      this.bulkFetch = vi.fn().mockResolvedValue({ issues: [], errors: [] });
    });

    vi.doMock("../../src/app/services/jira-client", () => ({
      JiraClient: MockJiraClient,
      JiraProxyClient: vi.fn(),
      JiraApiError: class JiraApiError extends Error {
        status: number;
        constructor(status: number, _body: unknown, message: string) {
          super(message);
          this.status = status;
        }
      },
      DEFAULT_FIELDS: ["summary", "status", "priority", "assignee", "project", "updated", "issuetype", "created"],
    }));

    vi.doMock("../../src/app/lib/errors", () => ({
      getErrors: vi.fn().mockReturnValue([]),
      getNotifications: vi.fn().mockReturnValue([]),
      getUnreadCount: vi.fn().mockReturnValue(0),
      markAllAsRead: vi.fn(),
      dismissError: vi.fn(),
      dismissNotificationBySource: vi.fn(),
      pushError: vi.fn(),
      pushNotification: mockPushNotification,
      clearErrors: vi.fn(),
      clearNotifications: vi.fn(),
      addMutedSource: vi.fn(),
      removeMutedSource: vi.fn(),
      isMuted: vi.fn(() => false),
      clearMutedSources: vi.fn(),
      onNotificationDismissed: vi.fn(() => vi.fn()),
    }));

    vi.doMock("../../src/app/services/poll", () => ({
      fetchAllData: vi.fn().mockResolvedValue({
        issues: [], pullRequests: [], workflowRuns: [], errors: [],
      }),
      createPollCoordinator: vi.fn().mockImplementation(
        (_getInterval: unknown, fetchAll: () => Promise<DashboardData>) => {
          void fetchAll().catch(() => {});
          return { isRefreshing: () => false, lastRefreshAt: () => null, manualRefresh: vi.fn(), markExternalRefresh: vi.fn(), destroy: vi.fn() };
        }
      ),
      createHotPollCoordinator: vi.fn().mockImplementation(() => ({ destroy: vi.fn() })),
      createEventsPollCoordinator: vi.fn().mockImplementation(() => ({ destroy: vi.fn() })),
      rebuildHotSets: vi.fn(),
      seedHotSetsFromTargeted: vi.fn(),
      clearHotSets: vi.fn(),
      getHotPollGeneration: vi.fn().mockReturnValue(0),
    }));

    const freshConfig = await import("../../src/app/stores/config");
    const freshDash = await import("../../src/app/components/dashboard/DashboardPage");
    freshConfig.resetConfig();
    freshConfig.updateJiraConfig({
      enabled: true,
      siteUrl: "https://test.atlassian.net",
      siteName: "Test Site",
      authMethod: "oauth",
    });

    render(() => <freshDash.default />);

    await waitFor(() => {
      expect(mockSearchJql).toHaveBeenCalledTimes(1);
    });
    expect(mockPushNotification).not.toHaveBeenCalled();
    expect(mockClearJiraAuth).not.toHaveBeenCalled();
  });

  it("shows Jira Assigned tab with Expired badge when config.jira.enabled is true and isJiraAuthenticated() is false", () => {
    configStore.updateJiraConfig({
      enabled: true,
      authMethod: "token",
      cloudId: "cloud-123",
      siteUrl: "https://test.atlassian.net",
      siteName: "Test Site",
    });
    vi.mocked(authStore.isJiraAuthenticated).mockReturnValue(false);
    vi.mocked(authStore.jiraAuth).mockReturnValue(null);

    render(() => <DashboardPage />);

    const jiraTab = screen.getByRole("tab", { name: /Jira Assigned/i });
    expect(jiraTab).toBeDefined();
    expect(screen.getByText("Expired")).toBeDefined();
    expect(screen.getByText("Expired").className).toContain("badge-warning");
  });

  it("reactively triggers fetchJiraAssigned and detectAndLookupJiraKeys when isJiraAuthenticated transitions from false to true", async () => {
    vi.resetModules();
    authClearCallbacks.length = 0;

    const [authedSig, setAuthedSig] = createSignal(false);
    const [refreshedAt, setRefreshedAt] = createSignal<Date | null>(null);
    const [jiraAuthSig, setJiraAuthSig] = createSignal<{
      cloudId: string;
      accessToken: string;
      sealedRefreshToken: string;
      expiresAt: number;
      siteUrl: string;
      siteName: string;
      email?: string;
    } | null>(null);

    vi.doMock("../../src/app/stores/auth", () => ({
      clearAuth: vi.fn(),
      expireToken: vi.fn(),
      token: () => "fake-token",
      user: () => ({ login: "testuser", avatar_url: "", name: "Test User" }),
      isAuthenticated: () => true,
      onAuthCleared: vi.fn((cb: () => void) => { authClearCallbacks.push(cb); }),
      DASHBOARD_STORAGE_KEY: "github-tracker:dashboard",
      DEP_META_STORAGE_KEY: "github-tracker:dep-meta",
      jiraAuth: () => jiraAuthSig(),
      isJiraAuthenticated: () => authedSig(),
      setJiraAuth: vi.fn(),
      clearJiraAuth: vi.fn(),
      ensureJiraTokenValid: vi.fn().mockResolvedValue(true),
      identityEpoch: () => 0,
    }));

    const mockSearchJql = vi.fn().mockResolvedValue({
      issues: [],
      maxResults: 100,
      startAt: 0,
    });
    const MockJiraProxyClient = vi.fn(function (this: Record<string, unknown>) {
      this.searchJql = mockSearchJql;
      this.bulkFetch = vi.fn().mockResolvedValue({ issues: [], errors: [] });
    });

    vi.doMock("../../src/app/services/jira-client", () => ({
      JiraClient: vi.fn(),
      JiraProxyClient: MockJiraProxyClient,
      JiraApiError: class JiraApiError extends Error {
        status: number;
        constructor(status: number, _body: unknown, message: string) {
          super(message);
          this.status = status;
        }
      },
      DEFAULT_FIELDS: ["summary", "status", "priority", "assignee", "project", "updated", "issuetype", "created"],
    }));

    const mockDetectAndLookupJiraKeys = vi.fn().mockResolvedValue(new Map());
    vi.doMock("../../src/app/services/jira-keys", () => ({
      detectAndLookupJiraKeys: mockDetectAndLookupJiraKeys,
      clearJiraKeyCache: vi.fn(),
    }));

    vi.doMock("../../src/app/services/poll", () => ({
      fetchAllData: vi.fn().mockResolvedValue({
        issues: [makeIssue({ title: "Fix PROJ-42 bug" })],
        pullRequests: [],
        workflowRuns: [],
        errors: [],
      }),
      createPollCoordinator: vi.fn().mockImplementation(
        (_getInterval: unknown, fetchAll: () => Promise<DashboardData>) => {
          void fetchAll().catch(() => {});
          return { isRefreshing: () => false, lastRefreshAt: refreshedAt, manualRefresh: vi.fn(), markExternalRefresh: vi.fn(), destroy: vi.fn() };
        }
      ),
      createHotPollCoordinator: vi.fn().mockImplementation(() => ({ destroy: vi.fn() })),
      createEventsPollCoordinator: vi.fn().mockImplementation(() => ({ destroy: vi.fn() })),
      rebuildHotSets: vi.fn(),
      seedHotSetsFromTargeted: vi.fn(),
      clearHotSets: vi.fn(),
      getHotPollGeneration: vi.fn().mockReturnValue(0),
    }));

    const freshConfig = await import("../../src/app/stores/config");
    const freshDash = await import("../../src/app/components/dashboard/DashboardPage");
    freshConfig.resetConfig();
    freshConfig.updateJiraConfig({
      enabled: true,
      authMethod: "token",
      cloudId: "cloud-123",
      siteUrl: "https://test.atlassian.net",
      siteName: "Test Site",
      email: "user@example.com",
      issueKeyDetection: true,
    });

    const { unmount } = render(() => <freshDash.default />);

    // Wait for initial GitHub poll to populate dashboardData.issues and lastRefreshedAt
    await waitFor(() => {
      expect(screen.getByText("Expired")).toBeDefined();
    });
    expect(mockSearchJql).not.toHaveBeenCalled();
    expect(mockDetectAndLookupJiraKeys).not.toHaveBeenCalled();

    // Transition Jira auth from false -> true
    setJiraAuthSig({
      cloudId: "cloud-123",
      accessToken: "sealed-tok",
      sealedRefreshToken: "",
      expiresAt: Number.MAX_SAFE_INTEGER,
      siteUrl: "https://test.atlassian.net",
      siteName: "Test Site",
      email: "user@example.com",
    });
    setAuthedSig(true);

    await waitFor(() => {
      expect(mockSearchJql).toHaveBeenCalledTimes(1);
      expect(mockDetectAndLookupJiraKeys).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByText("Expired")).toBeNull();

    // A complete lookup is not repeated by a refresh that changes no titles
    setRefreshedAt(new Date(1));
    expect(mockDetectAndLookupJiraKeys).toHaveBeenCalledTimes(1);

    // One that was cut short is repeated on the next refresh, until it completes
    const onIncomplete = mockDetectAndLookupJiraKeys.mock.calls[0][2] as () => void;
    onIncomplete();
    setRefreshedAt(new Date(2));
    expect(mockDetectAndLookupJiraKeys).toHaveBeenCalledTimes(2);
    setRefreshedAt(new Date(3));
    expect(mockDetectAndLookupJiraKeys).toHaveBeenCalledTimes(2);

    // A lookup that outlives the page leaves the next page's badges alone
    let finishLate!: (map: Map<string, null>) => void;
    mockDetectAndLookupJiraKeys.mockImplementationOnce(() => new Promise((resolve) => { finishLate = resolve; }));
    (mockDetectAndLookupJiraKeys.mock.calls[1][2] as () => void)();
    setRefreshedAt(new Date(4));
    expect(mockDetectAndLookupJiraKeys).toHaveBeenCalledTimes(3);
    unmount();
    mockDetectAndLookupJiraKeys.mockResolvedValue(new Map([["PROJ-42", null]]));
    (await import("../../src/app/stores/view")).setAllExpanded("issues", true);
    render(() => <freshDash.default />);
    const badge = await screen.findByText("PROJ-42");
    finishLate(new Map());
    await Promise.resolve();
    await Promise.resolve();
    expect(badge.isConnected).toBe(true);
  });
});

// ── PR Approval Integration ──────────────────────────────────────────────────

describe("DashboardPage — PR approval integration", () => {
  const validSha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";

  it("completes two-step PR approval flow, updates badge to Approved, seeds hot sets, and does not push a persistent notification on success", async () => {
    const user = userEvent.setup();
    const graphqlMock = vi.fn().mockResolvedValue({
      addPullRequestReview: {
        pullRequestReview: {
          state: "APPROVED",
          pullRequest: {
            reviewDecision: "APPROVED",
          },
        },
      },
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-04-20T00:00:00Z" },
    });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    const openPR = makePullRequest({
      id: 42,
      number: 42,
      title: "Fix race condition",
      repoFullName: "owner/repo",
      userLogin: "otheruser",
      state: "OPEN",
      draft: false,
      enriched: true,
      nodeId: "PR_kwDOtest0042",
      headSha: validSha,
      reviewDecision: "REVIEW_REQUIRED",
      checkStatus: "success",
      autoMergeMethod: null,
      viewerReviewRequested: false,
      viewerLatestReviewState: null,
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [openPR],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => {
      screen.getByText("owner/repo");
    });
    await user.click(screen.getByText("owner/repo"));

    await waitFor(() => {
      expect(screen.getByText("Review needed")).toBeTruthy();
    });

    const approveBtn = screen.getByLabelText("Approve #42 Fix race condition");
    expect(approveBtn.textContent).toBe("Approve");

    // Step 1: Enter confirmation mode
    await user.click(approveBtn);
    expect(graphqlMock).not.toHaveBeenCalled();
    expect(approveBtn.textContent).toBe("Confirm?");

    // Step 2: Confirm approval
    await user.click(approveBtn);
    await waitFor(() => {
      expect(graphqlMock).toHaveBeenCalledOnce();
    });

    expect(graphqlMock).toHaveBeenCalledWith(APPROVE_PR_MUTATION, {
      pullRequestId: "PR_kwDOtest0042",
      commitOID: validSha,
      request: { apiSource: "approvePR", retries: 0 },
    });

    expect(errorsLib.dismissNotificationBySource).toHaveBeenCalledWith("approve-pr:42");
    expect(pollService.seedHotSetsFromTargeted).toHaveBeenCalledWith({
      issues: [],
      pullRequests: [expect.objectContaining({ id: 42, enriched: true, checkStatus: "running", hotPollPinned: true })],
      workflowRuns: [],
      errors: [],
    });

    await waitFor(() => {
      expect(screen.getByText("Approved")).toBeTruthy();
      expect(screen.queryByText("Review needed")).toBeNull();
    });
    expect(screen.queryByLabelText("Approve #42 Fix race condition")).toBeNull();
    expect(errorsLib.pushNotification).not.toHaveBeenCalled();
  });

  it("handles 403 / FORBIDDEN error without calling expireToken, leaves PR unapproved, re-enables Approve button, and pushes PAT write permission error", async () => {
    const user = userEvent.setup();
    const forbiddenErr = Object.assign(new Error("Resource not accessible by personal access token"), {
      status: 403,
      errors: [{ type: "FORBIDDEN", message: "Resource not accessible by personal access token" }],
    });
    const graphqlMock = vi.fn().mockRejectedValue(forbiddenErr);
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    const openPR = makePullRequest({
      id: 42,
      number: 42,
      title: "Fix race condition",
      repoFullName: "owner/repo",
      userLogin: "otheruser",
      state: "OPEN",
      draft: false,
      enriched: true,
      nodeId: "PR_kwDOtest0042",
      headSha: validSha,
      reviewDecision: "REVIEW_REQUIRED",
      checkStatus: "success",
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [openPR],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => {
      screen.getByText("owner/repo");
    });
    await user.click(screen.getByText("owner/repo"));

    const approveBtn = await waitFor(() => screen.getByLabelText("Approve #42 Fix race condition"));
    await user.click(approveBtn);
    await user.click(approveBtn);

    await waitFor(() => {
      expect(errorsLib.pushNotification).toHaveBeenCalledWith(
        "approve-pr:42",
        "Unable to approve PR: your token lacks Pull Requests write permission. For fine-grained PATs, set 'Pull requests' to 'Read and write' in GitHub Settings, then replace your token in Settings.",
        "error"
      );
    });

    expect(authStore.expireToken).not.toHaveBeenCalled();
    expect(screen.getByText("Review needed")).toBeTruthy();

    const btnAfter = screen.getByLabelText<HTMLButtonElement>("Approve #42 Fix race condition");
    expect(btnAfter.disabled).toBe(false);
    expect(btnAfter.textContent).toBe("Approve");
  });

  it("handles stale commitOID error by pushing a warning notification and triggering manualRefresh", async () => {
    const user = userEvent.setup();
    const manualRefreshSpy = vi.fn();
    vi.mocked(pollService.createPollCoordinator).mockImplementation(
      (_getInterval: unknown, fetchAll: () => Promise<DashboardData>) => {
        capturedFetchAll = fetchAll;
        void fetchAll().catch(() => {});
        return {
          isRefreshing: () => false,
          lastRefreshAt: () => null,
          manualRefresh: manualRefreshSpy,
          markExternalRefresh: vi.fn(),
          destroy: vi.fn(),
        };
      }
    );

    const staleErr = new Error("Pull request review thread commitOID was not part of the pull request");
    const graphqlMock = vi.fn().mockRejectedValue(staleErr);
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    const openPR = makePullRequest({
      id: 42,
      number: 42,
      title: "Fix race condition",
      repoFullName: "owner/repo",
      userLogin: "otheruser",
      state: "OPEN",
      draft: false,
      enriched: true,
      nodeId: "PR_kwDOtest0042",
      headSha: validSha,
      reviewDecision: "REVIEW_REQUIRED",
      checkStatus: "success",
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [openPR],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => {
      screen.getByText("owner/repo");
    });
    await user.click(screen.getByText("owner/repo"));

    const approveBtn = await waitFor(() => screen.getByLabelText("Approve #42 Fix race condition"));
    await user.click(approveBtn);
    await user.click(approveBtn);

    await waitFor(() => {
      expect(errorsLib.pushNotification).toHaveBeenCalledWith(
        "approve-pr:42",
        "Could not approve owner/repo#42: new commits were pushed — refreshing",
        "warning"
      );
    });
    expect(manualRefreshSpy).toHaveBeenCalledOnce();
  });

  it("preserves approved state across subsequent hot, targeted, and full polls within 60s, and evicts when headSha changes", async () => {
    const user = userEvent.setup();
    const newSha = "b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3";
    const graphqlMock = vi.fn().mockResolvedValue({
      addPullRequestReview: {
        pullRequestReview: {
          state: "APPROVED",
          pullRequest: { reviewDecision: "APPROVED" },
        },
      },
    });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    const makeStalePR = (sha = validSha) =>
      makePullRequest({
        id: 42,
        number: 42,
        title: "Fix race condition",
        repoFullName: "owner/repo",
        userLogin: "otheruser",
        state: "OPEN",
        draft: false,
        enriched: true,
        nodeId: "PR_kwDOtest0042",
        headSha: sha,
        reviewDecision: "REVIEW_REQUIRED",
        checkStatus: "success",
        viewerReviewRequested: true,
        viewerLatestReviewState: null,
        reviewerLogins: [],
      });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [makeStalePR()],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => screen.getByText("owner/repo"));
    await user.click(screen.getByText("owner/repo"));

    const approveBtn = await waitFor(() => screen.getByLabelText("Approve #42 Fix race condition"));
    await user.click(approveBtn);
    await user.click(approveBtn);

    await waitFor(() => {
      expect(screen.getByText("Approved")).toBeTruthy();
    });

    // 1. Subsequent hot poll with stale review state on the same headSha
    capturedOnHotData!(
      new Map([[42, {
        state: "OPEN",
        checkStatus: "success",
        mergeStateStatus: "BLOCKED",
        reviewDecision: "REVIEW_REQUIRED",
        headSha: validSha,
        viewerLatestReviewState: null,
        viewerReviewRequested: true,
      }]]),
      new Map(),
      0,
      mockIdentityEpochValue
    );
    expect(screen.getByText("Approved")).toBeTruthy();
    expect(screen.queryByLabelText("Approve #42 Fix race condition")).toBeNull();

    // 2. Subsequent targeted poll with stale review state on the same headSha
    capturedOnTargetedData!(
      { issues: [], pullRequests: [makeStalePR()], workflowRuns: [], errors: [] },
      ["owner/repo"],
      mockIdentityEpochValue
    );
    expect(screen.getByText("Approved")).toBeTruthy();
    expect(screen.queryByLabelText("Approve #42 Fix race condition")).toBeNull();

    // 3. Subsequent full poll with stale review state on the same headSha
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [makeStalePR()],
      workflowRuns: [],
      errors: [],
    });
    await capturedFetchAll!();
    expect(screen.getByText("Approved")).toBeTruthy();
    expect(screen.queryByLabelText("Approve #42 Fix race condition")).toBeNull();

    // 4. Subsequent full poll with a new headSha evicts the guard entry
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [makeStalePR(newSha)],
      workflowRuns: [],
      errors: [],
    });
    await capturedFetchAll!();

    await waitFor(() => {
      expect(screen.getByText("Review needed")).toBeTruthy();
      expect(screen.getByLabelText("Approve #42 Fix race condition")).toBeTruthy();
    });
  });

  it("evicts recent approval guard entry after 60-second TTL expires", async () => {
    const user = userEvent.setup();
    const graphqlMock = vi.fn().mockResolvedValue({
      addPullRequestReview: {
        pullRequestReview: {
          state: "APPROVED",
          pullRequest: { reviewDecision: "APPROVED" },
        },
      },
    });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    const makeStalePR = () =>
      makePullRequest({
        id: 42,
        number: 42,
        title: "Fix race condition",
        repoFullName: "owner/repo",
        userLogin: "otheruser",
        state: "OPEN",
        draft: false,
        enriched: true,
        nodeId: "PR_kwDOtest0042",
        headSha: validSha,
        reviewDecision: "REVIEW_REQUIRED",
        checkStatus: "success",
        viewerReviewRequested: true,
        viewerLatestReviewState: null,
      });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [makeStalePR()],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => screen.getByText("owner/repo"));
    await user.click(screen.getByText("owner/repo"));

    const approveBtn = await waitFor(() => screen.getByLabelText("Approve #42 Fix race condition"));
    await user.click(approveBtn);
    await user.click(approveBtn);

    await waitFor(() => {
      expect(screen.getByText("Approved")).toBeTruthy();
    });

    // Advance Date.now past the 60_000ms TTL and run a full poll
    const expiredNow = Date.now() + 60_001;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(expiredNow);
    try {
      vi.mocked(pollService.fetchAllData).mockResolvedValue({
        issues: [],
        pullRequests: [makeStalePR()],
        workflowRuns: [],
        errors: [],
      });
      await capturedFetchAll!();
    } finally {
      nowSpy.mockRestore();
    }

    await waitFor(() => {
      expect(screen.getByText("Review needed")).toBeTruthy();
      expect(screen.getByLabelText("Approve #42 Fix race condition")).toBeTruthy();
    });
  });

  it("does not mark a newly pushed commit Approved if onHotData mutates pr.headSha in place while approvePullRequest is in flight", async () => {
    const user = userEvent.setup();
    const newSha = "c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4";
    let resolveMutation!: (val: unknown) => void;
    const graphqlMock = vi.fn().mockImplementation(
      () => new Promise((resolve) => { resolveMutation = resolve; })
    );
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    const openPR = makePullRequest({
      id: 42,
      number: 42,
      title: "Fix race condition",
      repoFullName: "owner/repo",
      userLogin: "otheruser",
      state: "OPEN",
      draft: false,
      enriched: true,
      nodeId: "PR_kwDOtest0042",
      headSha: validSha,
      reviewDecision: "REVIEW_REQUIRED",
      checkStatus: "running",
      viewerReviewRequested: true,
      viewerLatestReviewState: null,
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [openPR],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => screen.getByText("owner/repo"));
    await user.click(screen.getByText("owner/repo"));

    const approveBtn = await waitFor(() => screen.getByLabelText("Approve #42 Fix race condition"));
    await user.click(approveBtn);
    await user.click(approveBtn);

    await waitFor(() => expect(graphqlMock).toHaveBeenCalledOnce());

    // Simulate hot poll mutating pr.headSha in place while mutation for validSha is in flight
    capturedOnHotData!(
      new Map([[42, {
        state: "OPEN",
        checkStatus: "running",
        mergeStateStatus: "BLOCKED",
        reviewDecision: "REVIEW_REQUIRED",
        headSha: newSha,
        viewerLatestReviewState: null,
        viewerReviewRequested: true,
      }]]),
      new Map(),
      0,
      mockIdentityEpochValue
    );

    resolveMutation({
      addPullRequestReview: {
        pullRequestReview: {
          state: "APPROVED",
          pullRequest: { reviewDecision: "APPROVED" },
        },
      },
    });

    await waitFor(() => {
      expect(pollService.seedHotSetsFromTargeted).toHaveBeenCalledOnce();
    });

    // Because headSha changed to newSha while validSha was being approved, the guard evicts the entry
    // and leaves the new commit in Review needed state with the Approve button active.
    expect(screen.getByText("Review needed")).toBeTruthy();
    expect(screen.queryByText("Approved")).toBeNull();
    expect(screen.getByLabelText("Approve #42 Fix race condition")).toBeTruthy();
  });

  it("merges Phase 2 enrichment fields, reviewDecision, and recent approval guard when Phase 1 onLightData fires", async () => {
    const user = userEvent.setup();
    const graphqlMock = vi.fn().mockResolvedValue({
      addPullRequestReview: {
        pullRequestReview: {
          state: "APPROVED",
          pullRequest: { reviewDecision: "APPROVED" },
        },
      },
    });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    const lightPR1 = makePullRequest({
      id: 101,
      number: 101,
      title: "Phase 1 light PR",
      repoFullName: "owner/repo",
      userLogin: "otheruser",
      state: "OPEN",
      enriched: false,
      nodeId: "PR_kwDOtest0101",
      headSha: "",
      reviewDecision: "REVIEW_REQUIRED",
      checkStatus: null,
      autoMergeMethod: null,
      viewerReviewRequested: false,
      viewerLatestReviewState: null,
    });
    const lightPR2 = makePullRequest({
      id: 102,
      number: 102,
      title: "Approve during Phase 1",
      repoFullName: "owner/repo",
      userLogin: "otheruser",
      state: "OPEN",
      enriched: true,
      nodeId: "PR_kwDOtest0102",
      headSha: validSha,
      reviewDecision: "REVIEW_REQUIRED",
      checkStatus: "running",
      autoMergeMethod: null,
      viewerReviewRequested: true,
      viewerLatestReviewState: null,
    });

    let resolvePhase2!: (data: DashboardData) => void;
    vi.mocked(pollService.fetchAllData).mockImplementation(async (onLightData) => {
      onLightData?.({ issues: [], pullRequests: [lightPR1, lightPR2], workflowRuns: [], errors: [] });
      return new Promise<DashboardData>((resolve) => {
        resolvePhase2 = resolve;
      });
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => screen.getByText("owner/repo"));
    await user.click(screen.getByText("owner/repo"));

    // Phase 1 is rendered; approve PR #102 before Phase 2 resolves
    const approveBtn = await waitFor(() => screen.getByLabelText("Approve #102 Approve during Phase 1"));
    await user.click(approveBtn);
    await user.click(approveBtn);
    await waitFor(() => expect(graphqlMock).toHaveBeenCalledOnce());

    // Now resolve Phase 2: PR #101 gets enriched fields + reviewDecision: "CHANGES_REQUESTED",
    // while PR #102 returns stale reviewDecision: "REVIEW_REQUIRED" that applyRecentApprovalGuard must override
    const enrichedPR1 = makePullRequest({
      id: 101,
      number: 101,
      title: "Phase 1 light PR",
      repoFullName: "owner/repo",
      userLogin: "otheruser",
      state: "OPEN",
      enriched: true,
      nodeId: "PR_kwDOtest0101",
      headSha: validSha,
      reviewDecision: "CHANGES_REQUESTED",
      checkStatus: "success",
      autoMergeMethod: "SQUASH",
      viewerReviewRequested: false,
      viewerLatestReviewState: null,
    });
    const staleEnrichedPR2 = makePullRequest({
      id: 102,
      number: 102,
      title: "Approve during Phase 1",
      repoFullName: "owner/repo",
      userLogin: "otheruser",
      state: "OPEN",
      enriched: true,
      nodeId: "PR_kwDOtest0102",
      headSha: validSha,
      reviewDecision: "REVIEW_REQUIRED",
      checkStatus: "success",
      autoMergeMethod: null,
      viewerReviewRequested: true,
      viewerLatestReviewState: null,
    });

    resolvePhase2({
      issues: [],
      pullRequests: [enrichedPR1, staleEnrichedPR2],
      workflowRuns: [],
      errors: [],
    });

    await waitFor(() => {
      expect(screen.getByTestId("auto-merge-badge")).toBeTruthy();
      expect(screen.getByText("Changes")).toBeTruthy();
      expect(screen.getByText("Approved")).toBeTruthy();
      expect(screen.queryByText("Review needed")).toBeNull();
    });
  });

  it("treats 403 with rate-limit headers (x-ratelimit-remaining: 0 or retry-after) as a generic error instead of permission denied", async () => {
    const user = userEvent.setup();
    const rateLimit403 = Object.assign(new Error("API rate limit exceeded"), {
      status: 403,
      response: { headers: { "x-ratelimit-remaining": "0" } },
    });
    const retryAfter403 = Object.assign(new Error("Secondary rate limit"), {
      status: 403,
      response: { headers: { "retry-after": "60" } },
    });
    const graphqlMock = vi.fn()
      .mockRejectedValueOnce(rateLimit403)
      .mockRejectedValueOnce(retryAfter403);
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({
          id: 42,
          number: 42,
          title: "Fix race condition",
          repoFullName: "owner/repo",
          userLogin: "otheruser",
          state: "OPEN",
          draft: false,
          enriched: true,
          nodeId: "PR_kwDOtest0042",
          headSha: validSha,
          reviewDecision: "REVIEW_REQUIRED",
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => screen.getByText("owner/repo"));
    await user.click(screen.getByText("owner/repo"));

    const approveBtn = await waitFor(() => screen.getByLabelText("Approve #42 Fix race condition"));
    await user.click(approveBtn);
    await user.click(approveBtn);

    await waitFor(() => {
      expect(errorsLib.pushNotification).toHaveBeenCalledWith(
        "approve-pr:42",
        "Failed to approve owner/repo#42: API rate limit exceeded",
        "error"
      );
    });

    // Second attempt: 403 with retry-after header
    const retryBtn = await waitFor(() => screen.getByLabelText("Approve #42 Fix race condition"));
    await user.click(retryBtn);
    await user.click(retryBtn);

    await waitFor(() => {
      expect(errorsLib.pushNotification).toHaveBeenCalledWith(
        "approve-pr:42",
        "Failed to approve owner/repo#42: Secondary rate limit",
        "error"
      );
    });
  });

  it("handles preserved same-epoch 401 error during PR approval by pushing transient retry notification without redirecting, and exits silently on epoch-mismatched 401", async () => {
    const user = userEvent.setup();
    const unauthorizedErr = Object.assign(new Error("Bad credentials"), { status: 401 });
    const graphqlMock = vi.fn().mockRejectedValue(unauthorizedErr);
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({
          id: 42,
          number: 42,
          title: "Fix race condition",
          repoFullName: "owner/repo",
          userLogin: "otheruser",
          state: "OPEN",
          draft: false,
          enriched: true,
          nodeId: "PR_kwDOtest0042",
          headSha: validSha,
          reviewDecision: "REVIEW_REQUIRED",
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => screen.getByText("owner/repo"));
    await user.click(screen.getByText("owner/repo"));

    const approveBtn = await waitFor(() => screen.getByLabelText("Approve #42 Fix race condition"));
    await user.click(approveBtn);
    await user.click(approveBtn);

    await waitFor(() => {
      expect(errorsLib.pushNotification).toHaveBeenCalledWith(
        "approve-pr:42",
        "GitHub returned an authentication error — please try again",
        "error"
      );
    });
    expect(authStore.expireToken).not.toHaveBeenCalled();
    expect(mockLocationReplace).not.toHaveBeenCalled();

    // Epoch-mismatched 401 exits silently without pushing notification
    vi.mocked(errorsLib.pushNotification).mockClear();
    let rejectMutation!: (err: unknown) => void;
    graphqlMock.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectMutation = reject; })
    );
    await user.click(approveBtn);
    await user.click(approveBtn);
    await waitFor(() => expect(rejectMutation).toBeDefined());
    for (const cb of authClearCallbacks) cb();
    rejectMutation(unauthorizedErr);
    await Promise.resolve();
    await Promise.resolve();
    expect(authStore.expireToken).not.toHaveBeenCalled();
    expect(mockLocationReplace).not.toHaveBeenCalled();
    expect(errorsLib.pushNotification).not.toHaveBeenCalled();
  });

  it("falls back to priorReviewDecision when mutation returns null reviewDecision (REVIEW_REQUIRED -> APPROVED, CHANGES_REQUESTED preserved)", async () => {
    const user = userEvent.setup();
    const graphqlMock = vi.fn().mockResolvedValue({
      addPullRequestReview: {
        pullRequestReview: {
          state: "APPROVED",
          pullRequest: { reviewDecision: null },
        },
      },
    });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({
          id: 42,
          number: 42,
          title: "PR needing review",
          repoFullName: "owner/repo",
          userLogin: "otheruser",
          state: "OPEN",
          draft: false,
          enriched: true,
          nodeId: "PR_kwDOtest0042",
          headSha: validSha,
          reviewDecision: "REVIEW_REQUIRED",
        }),
        makePullRequest({
          id: 43,
          number: 43,
          title: "PR with changes requested",
          repoFullName: "owner/repo",
          userLogin: "otheruser",
          state: "OPEN",
          draft: false,
          enriched: true,
          nodeId: "PR_kwDOtest0043",
          headSha: validSha,
          reviewDecision: "CHANGES_REQUESTED",
          viewerReviewRequested: true,
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => screen.getByText("owner/repo"));
    await user.click(screen.getByText("owner/repo"));

    // Approve PR #42 (REVIEW_REQUIRED -> falls back to APPROVED when result.reviewDecision is null)
    const approveBtn42 = await waitFor(() => screen.getByLabelText("Approve #42 PR needing review"));
    await user.click(approveBtn42);
    await user.click(approveBtn42);

    await waitFor(() => {
      expect(screen.getByText("Approved")).toBeTruthy();
      expect(screen.queryByLabelText("Approve #42 PR needing review")).toBeNull();
    });

    // Approve PR #43 (CHANGES_REQUESTED -> preserves CHANGES_REQUESTED when result.reviewDecision is null, while hiding Approve button)
    const approveBtn43 = await waitFor(() => screen.getByLabelText("Approve #43 PR with changes requested"));
    await user.click(approveBtn43);
    await user.click(approveBtn43);

    await waitFor(() => {
      expect(screen.queryByLabelText("Approve #43 PR with changes requested")).toBeNull();
    });
    expect(screen.getByText("Changes")).toBeTruthy();
  });

  it("hides the Approve button while pr.checkStatusStale is true, then shows it and allows approval once hot-poll clears checkStatusStale", async () => {
    const user = userEvent.setup();
    const graphqlMock = vi.fn().mockResolvedValue({
      addPullRequestReview: {
        pullRequestReview: {
          state: "APPROVED",
          pullRequest: {
            reviewDecision: "APPROVED",
          },
        },
      },
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-04-20T00:00:00Z" },
    });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    const staleCheckPR = makePullRequest({
      id: 42,
      number: 42,
      title: "Fix race condition",
      repoFullName: "owner/repo",
      userLogin: "otheruser",
      state: "OPEN",
      draft: false,
      enriched: true,
      nodeId: "PR_kwDOtest0042",
      headSha: validSha,
      reviewDecision: "REVIEW_REQUIRED",
      checkStatus: null,
      checkStatusStale: true,
      autoMergeMethod: null,
      viewerReviewRequested: false,
      viewerLatestReviewState: null,
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [staleCheckPR],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => screen.getByText("owner/repo"));
    await user.click(screen.getByText("owner/repo"));

    // While checkStatusStale === true, canApprovePR hides the Approve button entirely
    await waitFor(() => expect(screen.getByText("Review needed")).toBeTruthy());
    expect(screen.queryByLabelText("Approve #42 Fix race condition")).toBeNull();
    expect(graphqlMock).not.toHaveBeenCalled();
    expect(
      vi.mocked(errorsLib.pushNotification).mock.calls.some(([source]) => source === "approve-pr:42")
    ).toBe(false);

    // Hot poll clears checkStatusStale and updates checkStatus to "success"
    capturedOnHotData!(
      new Map([
        [
          42,
          {
            state: "OPEN",
            draft: false,
            checkStatus: "success",
            reviewDecision: "REVIEW_REQUIRED",
            mergeStateStatus: "BLOCKED",
            headSha: validSha,
            autoMergeMethod: null,
            viewerReviewRequested: false,
            viewerLatestReviewState: null,
          },
        ],
      ]),
      new Map(),
      0,
      mockIdentityEpochValue
    );

    // Retry approval after checkStatusStale is cleared -> succeeds
    const retryBtn = await waitFor(() => screen.getByLabelText("Approve #42 Fix race condition"));
    await user.click(retryBtn);
    await user.click(retryBtn);
    await waitFor(() => expect(graphqlMock).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByText("Approved")).toBeTruthy());
  });
});

// ── Mark PR Ready Integration ────────────────────────────────────────────────

describe("DashboardPage — Mark PR ready integration", () => {
  it("completes two-step Draft -> Ready? flow on a self-authored draft PR, removes Draft badge, seeds hot sets, preserves ready state across hot/targeted/full polls within 60s, and evicts after TTL", async () => {
    const user = userEvent.setup();
    const graphqlMock = vi.fn().mockResolvedValue({
      markPullRequestReadyForReview: {
        pullRequest: {
          isDraft: false,
          reviewDecision: "REVIEW_REQUIRED",
        },
      },
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-04-20T00:00:00Z" },
    });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    const makeStaleDraftPR = () =>
      makePullRequest({
        id: 77,
        number: 77,
        title: "Ship draft feature",
        repoFullName: "owner/repo",
        userLogin: "testuser",
        state: "OPEN",
        draft: true,
        enriched: true,
        nodeId: "PR_kwDOtest0077",
        reviewDecision: null,
        checkStatus: "success",
      });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [makeStaleDraftPR()],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => screen.getByText("owner/repo"));
    await user.click(screen.getByText("owner/repo"));

    const draftBtn = await waitFor(() => screen.getByLabelText("Mark #77 Ship draft feature ready for review"));
    expect(draftBtn.textContent).toBe("Draft");

    // Step 1: Enter confirmation mode
    await user.click(draftBtn);
    expect(graphqlMock).not.toHaveBeenCalled();
    expect(draftBtn.textContent).toBe("Ready?");
    expect(draftBtn.getAttribute("aria-label")).toBe("Confirm mark #77 Ship draft feature ready for review");

    // Step 2: Confirm mark ready
    await user.click(draftBtn);
    await waitFor(() => {
      expect(graphqlMock).toHaveBeenCalledOnce();
    });

    expect(graphqlMock).toHaveBeenCalledWith(MARK_PR_READY_MUTATION, {
      pullRequestId: "PR_kwDOtest0077",
      request: { apiSource: "markPRReady", retries: 0 },
    });

    expect(errorsLib.dismissNotificationBySource).toHaveBeenCalledWith("mark-ready-pr:77");
    expect(pollService.seedHotSetsFromTargeted).toHaveBeenCalledWith({
      issues: [],
      pullRequests: [
        expect.objectContaining({
          id: 77,
          nodeId: "PR_kwDOtest0077",
          draft: false,
          enriched: true,
          checkStatus: "running",
          hotPollPinned: true,
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    await waitFor(() => {
      expect(screen.queryByTestId("draft-badge")).toBeNull();
      expect(screen.getByText("Review needed")).toBeTruthy();
    });
    expect(errorsLib.pushNotification).not.toHaveBeenCalled();

    // 1. Subsequent hot poll reporting stale draft: true and reviewDecision: null within 60s
    capturedOnHotData!(
      new Map([[77, {
        state: "OPEN",
        draft: true,
        checkStatus: "running",
        mergeStateStatus: "DRAFT",
        reviewDecision: null,
      }]]),
      new Map(),
      0,
      mockIdentityEpochValue
    );
    expect(screen.queryByTestId("draft-badge")).toBeNull();
    expect(screen.getByText("Review needed")).toBeTruthy();

    // 2. Subsequent targeted poll reporting stale draft: true within 60s
    vi.mocked(pollService.seedHotSetsFromTargeted).mockClear();
    capturedOnTargetedData!(
      { issues: [], pullRequests: [makeStaleDraftPR()], workflowRuns: [], errors: [] },
      ["owner/repo"],
      mockIdentityEpochValue
    );
    expect(screen.queryByTestId("draft-badge")).toBeNull();
    expect(screen.getByText("Review needed")).toBeTruthy();
    expect(pollService.seedHotSetsFromTargeted).toHaveBeenCalledWith(
      expect.objectContaining({
        pullRequests: [
          expect.objectContaining({
            id: 77,
            nodeId: "PR_kwDOtest0077",
            enriched: true,
            checkStatus: "running",
            hotPollPinned: true,
          }),
        ],
      })
    );

    // 3. Subsequent full poll reporting stale draft: true within 60s keeps pr.draft === false
    // and preserves hot-set membership (checkStatus: "running", hotPollPinned: true passed to rebuildHotSets)
    vi.mocked(pollService.rebuildHotSets).mockClear();
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [makeStaleDraftPR()],
      workflowRuns: [],
      errors: [],
    });
    await capturedFetchAll!();
    expect(screen.queryByTestId("draft-badge")).toBeNull();
    expect(screen.getByText("Review needed")).toBeTruthy();
    expect(pollService.rebuildHotSets).toHaveBeenCalledWith(
      expect.objectContaining({
        pullRequests: [
          expect.objectContaining({
            id: 77,
            nodeId: "PR_kwDOtest0077",
            enriched: true,
            checkStatus: "running",
            hotPollPinned: true,
          }),
        ],
      })
    );

    // 3b. Subsequent poll within 60s returning a non-null reviewDecision ("APPROVED") preserves
    // "APPROVED" rather than overwriting it with entry.reviewDecision ("REVIEW_REQUIRED"),
    // while still guarding pr.draft === false
    capturedOnHotData!(
      new Map([[77, {
        state: "OPEN",
        draft: true,
        checkStatus: "success",
        mergeStateStatus: "CLEAN",
        reviewDecision: "APPROVED",
      }]]),
      new Map(),
      0,
      mockIdentityEpochValue
    );
    expect(screen.queryByTestId("draft-badge")).toBeNull();
    expect(screen.getByText("Approved")).toBeTruthy();
    expect(screen.queryByText("Review needed")).toBeNull();

    // 4. Advance Date.now past the 60_000ms TTL and run a full poll -> guard entry is evicted
    const expiredNow = Date.now() + 60_001;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(expiredNow);
    try {
      vi.mocked(pollService.fetchAllData).mockResolvedValue({
        issues: [],
        pullRequests: [makeStaleDraftPR()],
        workflowRuns: [],
        errors: [],
      });
      await capturedFetchAll!();
    } finally {
      nowSpy.mockRestore();
    }

    await waitFor(() => {
      expect(screen.getByTestId("draft-badge")).toBeTruthy();
    });
  });

  it("merges Phase 2 draft state, reviewDecision, and recent ready guard when Phase 1 onLightData fires", async () => {
    const user = userEvent.setup();
    const graphqlMock = vi.fn().mockResolvedValue({
      markPullRequestReadyForReview: {
        pullRequest: {
          isDraft: false,
          reviewDecision: "REVIEW_REQUIRED",
        },
      },
      rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-04-20T00:00:00Z" },
    });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    const lightPR1 = makePullRequest({
      id: 201,
      number: 201,
      title: "Phase 1 draft PR",
      repoFullName: "owner/repo",
      userLogin: "otheruser",
      state: "OPEN",
      draft: true,
      enriched: false,
      nodeId: "PR_kwDOtest0201",
      reviewDecision: null,
      checkStatus: null,
    });
    const lightPR2 = makePullRequest({
      id: 202,
      number: 202,
      title: "Mark ready during Phase 1",
      repoFullName: "owner/repo",
      userLogin: "testuser",
      state: "OPEN",
      draft: true,
      enriched: false,
      nodeId: "PR_kwDOtest0202",
      reviewDecision: null,
      checkStatus: null,
    });

    let resolvePhase2!: (data: DashboardData) => void;
    vi.mocked(pollService.fetchAllData).mockImplementation(async (onLightData) => {
      onLightData?.({ issues: [], pullRequests: [lightPR1, lightPR2], workflowRuns: [], errors: [] });
      return new Promise<DashboardData>((resolve) => {
        resolvePhase2 = resolve;
      });
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => screen.getByText("owner/repo"));
    await user.click(screen.getByText("owner/repo"));

    // Phase 1 is rendered; mark PR #202 ready before Phase 2 resolves
    const draftBtn = await waitFor(() => screen.getByLabelText("Mark #202 Mark ready during Phase 1 ready for review"));
    await user.click(draftBtn);
    await user.click(draftBtn);
    await waitFor(() => expect(graphqlMock).toHaveBeenCalledOnce());

    // Resolve Phase 2: PR #201 transitions draft: true -> false with reviewDecision: "CHANGES_REQUESTED",
    // while PR #202 returns stale draft: true and reviewDecision: null that applyRecentReadyGuard must override
    const enrichedPR1 = makePullRequest({
      id: 201,
      number: 201,
      title: "Phase 1 draft PR",
      repoFullName: "owner/repo",
      userLogin: "otheruser",
      state: "OPEN",
      draft: false,
      enriched: true,
      nodeId: "PR_kwDOtest0201",
      reviewDecision: "CHANGES_REQUESTED",
      checkStatus: "success",
    });
    const staleEnrichedPR2 = makePullRequest({
      id: 202,
      number: 202,
      title: "Mark ready during Phase 1",
      repoFullName: "owner/repo",
      userLogin: "testuser",
      state: "OPEN",
      draft: true,
      enriched: true,
      nodeId: "PR_kwDOtest0202",
      reviewDecision: null,
      checkStatus: "success",
    });

    resolvePhase2({
      issues: [],
      pullRequests: [enrichedPR1, staleEnrichedPR2],
      workflowRuns: [],
      errors: [],
    });

    await waitFor(() => {
      expect(screen.queryByTestId("draft-badge")).toBeNull();
      expect(screen.getByText("Changes")).toBeTruthy();
      expect(screen.getByText("Review needed")).toBeTruthy();
    });
  });

  it("handles 403 / FORBIDDEN error from markPullRequestReady by pushing mark-ready-pr:<id> PAT permission notification without calling expireToken", async () => {
    const user = userEvent.setup();
    const forbiddenErr = Object.assign(new Error("Resource not accessible by personal access token"), {
      status: 403,
      errors: [{ type: "FORBIDDEN", message: "Resource not accessible by personal access token" }],
    });
    const graphqlMock = vi.fn().mockRejectedValue(forbiddenErr);
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    const draftPR = makePullRequest({
      id: 77,
      number: 77,
      title: "Ship draft feature",
      repoFullName: "owner/repo",
      userLogin: "testuser",
      state: "OPEN",
      draft: true,
      enriched: true,
      nodeId: "PR_kwDOtest0077",
      reviewDecision: null,
      checkStatus: "success",
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [draftPR],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => screen.getByText("owner/repo"));
    await user.click(screen.getByText("owner/repo"));

    const draftBtn = await waitFor(() => screen.getByLabelText("Mark #77 Ship draft feature ready for review"));
    await user.click(draftBtn);
    await user.click(draftBtn);

    await waitFor(() => {
      expect(errorsLib.pushNotification).toHaveBeenCalledWith(
        "mark-ready-pr:77",
        "Unable to mark PR ready: your token lacks Pull Requests write permission. For fine-grained PATs, set 'Pull requests' to 'Read and write' in GitHub Settings, then replace your token in Settings.",
        "error"
      );
    });

    expect(authStore.expireToken).not.toHaveBeenCalled();
    const btnAfter = screen.getByLabelText<HTMLButtonElement>("Mark #77 Ship draft feature ready for review");
    expect(btnAfter.disabled).toBe(false);
    expect(btnAfter.textContent).toBe("Draft");
  });

  it("treats 403 with rate-limit headers (x-ratelimit-remaining: 0 or retry-after) as a generic error instead of permission denied when marking PR ready", async () => {
    const user = userEvent.setup();
    const rateLimit403 = Object.assign(new Error("API rate limit exceeded"), {
      status: 403,
      response: { headers: { "x-ratelimit-remaining": "0" } },
    });
    const retryAfter403 = Object.assign(new Error("Secondary rate limit"), {
      status: 403,
      response: { headers: { "retry-after": "60" } },
    });
    const graphqlMock = vi.fn()
      .mockRejectedValueOnce(rateLimit403)
      .mockRejectedValueOnce(retryAfter403);
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({
          id: 77,
          number: 77,
          title: "Ship draft feature",
          repoFullName: "owner/repo",
          userLogin: "testuser",
          state: "OPEN",
          draft: true,
          enriched: true,
          nodeId: "PR_kwDOtest0077",
          reviewDecision: null,
          checkStatus: "success",
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => screen.getByText("owner/repo"));
    await user.click(screen.getByText("owner/repo"));

    const draftBtn = await waitFor(() => screen.getByLabelText("Mark #77 Ship draft feature ready for review"));
    await user.click(draftBtn);
    await user.click(draftBtn);

    await waitFor(() => {
      expect(errorsLib.pushNotification).toHaveBeenCalledWith(
        "mark-ready-pr:77",
        "Failed to mark owner/repo#77 ready for review: API rate limit exceeded",
        "error"
      );
    });

    // Second attempt: 403 with retry-after header
    const retryBtn = await waitFor(() => screen.getByLabelText("Mark #77 Ship draft feature ready for review"));
    await user.click(retryBtn);
    await user.click(retryBtn);

    await waitFor(() => {
      expect(errorsLib.pushNotification).toHaveBeenCalledWith(
        "mark-ready-pr:77",
        "Failed to mark owner/repo#77 ready for review: Secondary rate limit",
        "error"
      );
    });
  });

  it("handles preserved same-epoch 401 error when marking PR ready by pushing transient retry notification without redirecting, and exits silently on epoch-mismatched 401", async () => {
    const user = userEvent.setup();
    const unauthorizedErr = Object.assign(new Error("Bad credentials"), { status: 401 });
    const graphqlMock = vi.fn().mockRejectedValue(unauthorizedErr);
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({
          id: 77,
          number: 77,
          title: "Ship draft feature",
          repoFullName: "owner/repo",
          userLogin: "testuser",
          state: "OPEN",
          draft: true,
          enriched: true,
          nodeId: "PR_kwDOtest0077",
          reviewDecision: null,
          checkStatus: "success",
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => screen.getByText("owner/repo"));
    await user.click(screen.getByText("owner/repo"));

    const draftBtn = await waitFor(() => screen.getByLabelText("Mark #77 Ship draft feature ready for review"));
    await user.click(draftBtn);
    await user.click(draftBtn);

    await waitFor(() => {
      expect(errorsLib.pushNotification).toHaveBeenCalledWith(
        "mark-ready-pr:77",
        "GitHub returned an authentication error — please try again",
        "error"
      );
    });
    expect(authStore.expireToken).not.toHaveBeenCalled();
    expect(mockLocationReplace).not.toHaveBeenCalled();

    // Epoch-mismatched 401 exits silently without pushing notification
    vi.mocked(errorsLib.pushNotification).mockClear();
    let rejectMutation!: (err: unknown) => void;
    graphqlMock.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectMutation = reject; })
    );
    await user.click(draftBtn);
    await user.click(draftBtn);
    await waitFor(() => expect(rejectMutation).toBeDefined());
    for (const cb of authClearCallbacks) cb();
    rejectMutation(unauthorizedErr);
    await Promise.resolve();
    await Promise.resolve();
    expect(authStore.expireToken).not.toHaveBeenCalled();
    expect(mockLocationReplace).not.toHaveBeenCalled();
    expect(errorsLib.pushNotification).not.toHaveBeenCalled();
  });
});

// ── Fallback PR Enrichment Propagation ───────────────────────────────────────

// ── Shared PR mutation fixtures ──────────────────────────────────────────────

const mutationValidSha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const approveResponse = {
  addPullRequestReview: {
    pullRequestReview: { state: "APPROVED", pullRequest: { reviewDecision: "APPROVED" } },
  },
  rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-04-20T00:00:00Z" },
};
const markReadyResponse = {
  markPullRequestReadyForReview: { pullRequest: { isDraft: false, reviewDecision: "REVIEW_REQUIRED" } },
  rateLimit: { limit: 5000, remaining: 4999, resetAt: "2026-04-20T00:00:00Z" },
};

async function renderWithPR(pr: ReturnType<typeof makePullRequest>) {
  vi.mocked(pollService.fetchAllData).mockResolvedValue({
    issues: [],
    pullRequests: [pr],
    workflowRuns: [],
    errors: [],
  });
  const user = userEvent.setup();
  render(() => <DashboardPage />);
  await user.click(screen.getByText("Pull Requests"));
  await waitFor(() => screen.getByText("owner/repo"));
  await user.click(screen.getByText("owner/repo"));
  return user;
}

const makeApprovablePR = () =>
  makePullRequest({
    id: 42,
    number: 42,
    title: "Fix race condition",
    repoFullName: "owner/repo",
    userLogin: "otheruser",
    state: "OPEN",
    draft: false,
    enriched: true,
    nodeId: "PR_kwDOtest0042",
    headSha: mutationValidSha,
    reviewDecision: "REVIEW_REQUIRED",
    checkStatus: "success",
  });

const makeDraftPR = () =>
  makePullRequest({
    id: 77,
    number: 77,
    title: "Ship draft feature",
    repoFullName: "owner/repo",
    userLogin: "testuser",
    state: "OPEN",
    draft: true,
    enriched: true,
    nodeId: "PR_kwDOtest0077",
    reviewDecision: null,
    checkStatus: "success",
  });

describe("DashboardPage — PR mutation enrichment cache eviction", () => {
  // DashboardPage imports the real api module (fresh per vi.resetModules in beforeEach);
  // fetchAllData is mocked, so the cache itself is exercised in api.test.ts.
  async function spyOnEvict() {
    const apiModule = await import("../../src/app/services/api");
    return vi.spyOn(apiModule, "evictPREnrichmentCacheNode");
  }

  it("evicts the PR's enrichment cache entry after a successful approval", async () => {
    const evictSpy = await spyOnEvict();
    const graphqlMock = vi.fn().mockResolvedValue(approveResponse);
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    const user = await renderWithPR(makeApprovablePR());
    const approveBtn = await waitFor(() => screen.getByLabelText("Approve #42 Fix race condition"));
    await user.click(approveBtn);
    await user.click(approveBtn);

    await waitFor(() => expect(evictSpy).toHaveBeenCalledWith("PR_kwDOtest0042"));
    expect(evictSpy).toHaveBeenCalledOnce();
  });

  it("does not evict the cache entry when approval fails", async () => {
    const evictSpy = await spyOnEvict();
    const forbiddenErr = Object.assign(new Error("Resource not accessible by personal access token"), {
      status: 403,
      errors: [{ type: "FORBIDDEN", message: "Resource not accessible by personal access token" }],
    });
    const graphqlMock = vi.fn().mockRejectedValue(forbiddenErr);
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    const user = await renderWithPR(makeApprovablePR());
    const approveBtn = await waitFor(() => screen.getByLabelText("Approve #42 Fix race condition"));
    await user.click(approveBtn);
    await user.click(approveBtn);

    await waitFor(() => {
      expect(errorsLib.pushNotification).toHaveBeenCalledWith(
        "approve-pr:42",
        expect.stringContaining("lacks Pull Requests write permission"),
        "error"
      );
    });
    expect(evictSpy).not.toHaveBeenCalled();
  });

  it("evicts the PR's enrichment cache entry after a successful mark-ready", async () => {
    const evictSpy = await spyOnEvict();
    const graphqlMock = vi.fn().mockResolvedValue(markReadyResponse);
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    const user = await renderWithPR(makeDraftPR());
    const draftBtn = await waitFor(() => screen.getByLabelText("Mark #77 Ship draft feature ready for review"));
    await user.click(draftBtn);
    await user.click(draftBtn);

    await waitFor(() => expect(evictSpy).toHaveBeenCalledWith("PR_kwDOtest0077"));
    expect(evictSpy).toHaveBeenCalledOnce();
  });

  it("does not evict the cache entry when the GitHub client changes while mark-ready is in flight", async () => {
    const evictSpy = await spyOnEvict();
    const otherClient = { graphql: vi.fn() } as unknown as ReturnType<typeof githubService.getClient>;
    const graphqlMock = vi.fn().mockImplementation(async () => {
      vi.mocked(githubService.getClient).mockReturnValue(otherClient);
      return markReadyResponse;
    });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    const user = await renderWithPR(makeDraftPR());
    const draftBtn = await waitFor(() => screen.getByLabelText("Mark #77 Ship draft feature ready for review"));
    await user.click(draftBtn);
    await user.click(draftBtn);

    await waitFor(() => expect(graphqlMock).toHaveBeenCalledOnce());
    // Handler finished: in-flight state cleared (button re-enabled) and the PR is still a draft
    // because the swapped-client early return skips the store update.
    await waitFor(() => {
      const btn = screen.getByLabelText<HTMLButtonElement>("Mark #77 Ship draft feature ready for review");
      expect(btn.disabled).toBe(false);
    });
    expect(evictSpy).not.toHaveBeenCalled();
  });

  it("does not evict the cache entry when the GitHub client changes while approval is in flight", async () => {
    const evictSpy = await spyOnEvict();
    const otherClient = { graphql: vi.fn() } as unknown as ReturnType<typeof githubService.getClient>;
    const graphqlMock = vi.fn().mockImplementation(async () => {
      vi.mocked(githubService.getClient).mockReturnValue(otherClient);
      return approveResponse;
    });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    const user = await renderWithPR(makeApprovablePR());
    const approveBtn = await waitFor(() => screen.getByLabelText("Approve #42 Fix race condition"));
    await user.click(approveBtn);
    await user.click(approveBtn);

    await waitFor(() => expect(graphqlMock).toHaveBeenCalledOnce());
    // Handler finished: in-flight state cleared, and the review decision was not updated
    await waitFor(() => {
      const btn = screen.getByLabelText<HTMLButtonElement>("Approve #42 Fix race condition");
      expect(btn.disabled).toBe(false);
    });
    expect(screen.getByText("Review needed")).toBeTruthy();
    expect(evictSpy).not.toHaveBeenCalled();
  });
});

describe("DashboardPage — fallbackToPreviousEnrichment propagation to hot sets and the dashboard snapshot", () => {
  it("retains fallback-merged enrichment in rebuildHotSets and the immediate writeSnapshot when a second poll cycle returns enriched: false on a previously-enriched PR", async () => {
    const enrichedPR = makePullRequest({
      id: 501,
      number: 501,
      title: "Feature with pending checks",
      repoFullName: "owner/repo",
      userLogin: "otheruser",
      state: "OPEN",
      draft: false,
      enriched: true,
      nodeId: "PR_kwDOtest0501",
      headSha: "1111111111111111111111111111111111111111",
      checkStatus: "running",
      reviewDecision: "REVIEW_REQUIRED",
      autoMergeMethod: "SQUASH",
      assigneeLogins: ["alice"],
      reviewerLogins: ["bob"],
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [enrichedPR],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);

    await waitFor(() => {
      expect(pollService.rebuildHotSets).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(snapshotLib.writeSnapshot).toHaveBeenCalledTimes(1);
    });

    vi.mocked(pollService.rebuildHotSets).mockClear();
    vi.mocked(snapshotLib.writeSnapshot).mockClear();

    // Second poll cycle: prEnrichment batch fails and returns enriched: false
    const unenrichedPR = makePullRequest({
      id: 501,
      number: 501,
      title: "Feature with pending checks",
      repoFullName: "owner/repo",
      userLogin: "otheruser",
      state: "OPEN",
      draft: false,
      enriched: false,
      nodeId: "PR_kwDOtest0501",
      headSha: "",
      checkStatus: null,
      reviewDecision: null,
      autoMergeMethod: null,
      assigneeLogins: [],
      reviewerLogins: [],
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [unenrichedPR],
      workflowRuns: [],
      errors: [],
    });

    await capturedFetchAll!();

    expect(pollService.rebuildHotSets).toHaveBeenCalledWith(
      expect.objectContaining({
        pullRequests: [
          expect.objectContaining({
            id: 501,
            nodeId: "PR_kwDOtest0501",
            enriched: true,
            checkStatus: "running",
            autoMergeMethod: "SQUASH",
            assigneeLogins: ["alice"],
            reviewerLogins: ["bob"],
          }),
        ],
      })
    );

    await waitFor(() => {
      expect(snapshotLib.writeSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          pullRequests: [
            expect.objectContaining({
              id: 501,
              nodeId: "PR_kwDOtest0501",
              enriched: true,
              checkStatus: "running",
              autoMergeMethod: "SQUASH",
              assigneeLogins: ["alice"],
              reviewerLogins: ["bob"],
            }),
          ],
        }),
        "testuser",
        "immediate",
      );
    });
  });
});

// ── DashboardBodies Caching and Cooldown ─────────────────────────────────────

describe("DashboardPage — dashboardBodies caching and cooldown", () => {
  beforeEach(() => {
    vi.mocked(pollService.createPollCoordinator).mockImplementation((_getInterval, fetchAll) => {
      const [lastRefreshAt, setLastRefreshAt] = createSignal<Date | null>(null);
      const wrappedFetchAll = async () => {
        const res = await fetchAll();
        setLastRefreshAt(new Date());
        return res;
      };
      capturedFetchAll = wrappedFetchAll;
      void wrappedFetchAll().catch(() => {});
      return {
        isRefreshing: () => false,
        lastRefreshAt,
        manualRefresh: vi.fn(),
        markExternalRefresh: vi.fn(),
        destroy: vi.fn(),
      };
    });
  });

  const depPRInRepo = () =>
    makePullRequest({
      id: 901,
      nodeId: "PR_DEP_901",
      repoFullName: "owner/repo",
      title: "Bump axios from 0.27 to 1.0",
      userLogin: "dependabot[bot]",
      headRef: "dependabot/npm_and_yarn/axios-1.0.0",
    });

  it("caches parsed dashboard issue bodies by (nodeId, updatedAt), skips re-fetching when updatedAt is unchanged, and re-fetches when updatedAt changes", async () => {
    const graphqlSpy = vi.fn().mockResolvedValue({
      nodes: [
        {
          id: "DASH_1",
          body: [
            "## Abandoned",
            "",
            "| Datasource | Package | Last Updated |",
            "| --- | --- | --- |",
            "| npm | axios | 2020-01-01 |",
          ].join("\n"),
        },
      ],
      rateLimit: null,
    });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlSpy } as unknown as ReturnType<typeof githubService.getClient>
    );

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({
          id: 10,
          number: 10,
          title: "Dependency Dashboard",
          userLogin: "renovate[bot]",
          nodeId: "DASH_1",
          repoFullName: "owner/repo",
          state: "OPEN",
          updatedAt: "2026-04-01T00:00:00Z",
        }),
      ],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Second poll cycle with identical updatedAt — cache hit, no GraphQL call
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({
          id: 10,
          number: 10,
          title: "Dependency Dashboard",
          userLogin: "renovate[bot]",
          nodeId: "DASH_1",
          repoFullName: "owner/repo",
          state: "OPEN",
          updatedAt: "2026-04-01T00:00:00Z",
        }),
      ],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });
    await capturedFetchAll!();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(graphqlSpy).toHaveBeenCalledTimes(1);

    // Third poll cycle with updated updatedAt — cache invalidated, re-fetches immediately
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({
          id: 10,
          number: 10,
          title: "Dependency Dashboard",
          userLogin: "renovate[bot]",
          nodeId: "DASH_1",
          repoFullName: "owner/repo",
          state: "OPEN",
          updatedAt: "2026-04-02T00:00:00Z",
        }),
      ],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });
    await capturedFetchAll!();
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(2));
  });

  it("caches null-body dashboard issues by (nodeId, updatedAt) so they are not re-fetched on subsequent polls", async () => {
    const graphqlSpy = vi.fn().mockResolvedValue({
      nodes: [{ id: "DASH_NULL", body: null }],
      rateLimit: null,
    });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlSpy } as unknown as ReturnType<typeof githubService.getClient>
    );

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({
          id: 11,
          number: 11,
          title: "Dependency Dashboard",
          userLogin: "renovate[bot]",
          nodeId: "DASH_NULL",
          repoFullName: "owner/repo",
          state: "OPEN",
          updatedAt: "2026-04-01T00:00:00Z",
        }),
      ],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 50));

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({
          id: 11,
          number: 11,
          title: "Dependency Dashboard",
          userLogin: "renovate[bot]",
          nodeId: "DASH_NULL",
          repoFullName: "owner/repo",
          state: "OPEN",
          updatedAt: "2026-04-01T00:00:00Z",
        }),
      ],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });
    await capturedFetchAll!();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(graphqlSpy).toHaveBeenCalledTimes(1);
  });

  it("suppresses retries for failedIds until DEP_BODY_FAILURE_COOLDOWN_MS elapses", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const graphqlSpy = vi.fn()
        .mockRejectedValueOnce(new Error("boom"))
        .mockResolvedValue({
          nodes: [{ id: "DASH_FAIL", body: "" }],
          rateLimit: null,
        });
      vi.mocked(githubService.getClient).mockReturnValue(
        { graphql: graphqlSpy } as unknown as ReturnType<typeof githubService.getClient>
      );

      const makeDashIssue = () =>
        makeIssue({
          id: 12,
          number: 12,
          title: "Dependency Dashboard",
          userLogin: "renovate[bot]",
          nodeId: "DASH_FAIL",
          repoFullName: "owner/repo",
          state: "OPEN",
          updatedAt: "2026-04-01T00:00:00Z",
        });

      vi.mocked(pollService.fetchAllData).mockResolvedValue({
        issues: [makeDashIssue()],
        pullRequests: [depPRInRepo()],
        workflowRuns: [],
        errors: [],
      });

      render(() => <DashboardPage />);
      await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Second poll within the 5-minute cooldown window — retry is suppressed
      vi.mocked(pollService.fetchAllData).mockResolvedValue({
        issues: [makeDashIssue()],
        pullRequests: [depPRInRepo()],
        workflowRuns: [],
        errors: [],
      });
      await capturedFetchAll!();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(graphqlSpy).toHaveBeenCalledTimes(1);

      // Advance clock past DEP_BODY_FAILURE_COOLDOWN_MS — retry proceeds
      vi.setSystemTime(new Date(Date.now() + DEP_BODY_FAILURE_COOLDOWN_MS));
      vi.mocked(pollService.fetchAllData).mockResolvedValue({
        issues: [makeDashIssue()],
        pullRequests: [depPRInRepo()],
        workflowRuns: [],
        errors: [],
      });
      await capturedFetchAll!();
      await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it("prunes _dashboardBodyCache and _dashboardBodyFailureCooldown when a dashboard issue leaves dashboardData.issues on a clean poll, but preserves _dashboardBodyCache when lastFetchHadErrors() is true", async () => {
    const graphqlSpy = vi.fn()
      .mockRejectedValueOnce(new Error("transient fail"))
      .mockResolvedValue({
        nodes: [{ id: "DASH_PRUNE", body: "" }],
        rateLimit: null,
      });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlSpy } as unknown as ReturnType<typeof githubService.getClient>
    );

    const makeDashIssue = () =>
      makeIssue({
        id: 13,
        number: 13,
        title: "Dependency Dashboard",
        userLogin: "renovate[bot]",
        nodeId: "DASH_PRUNE",
        repoFullName: "owner/repo",
        state: "OPEN",
        updatedAt: "2026-04-01T00:00:00Z",
      });

    // Poll 1: fails and records cooldown on DASH_PRUNE
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [makeDashIssue()],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });
    render(() => <DashboardPage />);
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Poll 2: dashboard issue is closed/absent — prunes DASH_PRUNE from cooldown
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });
    await capturedFetchAll!();
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Poll 3: dashboard issue reappears within cooldown window — re-fetched immediately because cooldown was pruned, populating _dashboardBodyCache
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [makeDashIssue()],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });
    await capturedFetchAll!();
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(2));
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem("github-tracker:dashboard-bodies") ?? "{}") as Record<string, unknown>;
      expect(stored.DASH_PRUNE).toBeDefined();
    });

    // Poll 4: issue search fails (errors non-empty, issues: [], pullRequests non-empty) -> !lastFetchHadErrors() guard prevents pruning _dashboardBodyCache
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [{ repo: "search-issues", statusCode: 502, message: "Bad Gateway", retryable: true }],
    });
    await capturedFetchAll!();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      (JSON.parse(localStorage.getItem("github-tracker:dashboard-bodies") ?? "{}") as Record<string, unknown>).DASH_PRUNE
    ).toBeDefined();

    // Poll 5: dashboard issue returns on next clean poll -> cache hit (no new GraphQL call) because Poll 4 did not prune DASH_PRUNE
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [makeDashIssue()],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });
    await capturedFetchAll!();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(graphqlSpy).toHaveBeenCalledTimes(2);

    // Poll 6: clean poll (errors: []) with issues: [] -> prunes DASH_PRUNE from _dashboardBodyCache and persists removal
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });
    await capturedFetchAll!();
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem("github-tracker:dashboard-bodies") ?? "{}") as Record<string, unknown>;
      expect(stored.DASH_PRUNE).toBeUndefined();
    });

    // Poll 7: dashboard issue reappears after clean prune -> re-fetched via GraphQL
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [makeDashIssue()],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });
    await capturedFetchAll!();
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(3));
  });

  it("clears _dashboardBodyCache on onAuthCleared and ignores in-flight fetch resolution after logout", async () => {
    let resolveInFlight: ((val: unknown) => void) | null = null;
    const graphqlSpy = vi.fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveInFlight = resolve;
          })
      )
      .mockResolvedValue({
        nodes: [
          {
            id: "DASH_AUTH",
            body: "## Detected Dependencies\n\n`abandoned-pkg` is Marked as abandoned\n",
          },
        ],
        rateLimit: null,
      });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlSpy } as unknown as ReturnType<typeof githubService.getClient>
    );

    const makeDashIssue = () =>
      makeIssue({
        id: 14,
        number: 14,
        title: "Dependency Dashboard",
        userLogin: "renovate[bot]",
        nodeId: "DASH_AUTH",
        repoFullName: "owner/repo",
        state: "OPEN",
        updatedAt: "2026-04-01T00:00:00Z",
      });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [makeDashIssue()],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(1));

    // Fire onAuthCleared while first fetch is still in flight
    for (const cb of authClearCallbacks) cb();

    // Now resolve the stale in-flight request — its result must be ignored (not cached)
    resolveInFlight!({
      nodes: [
        {
          id: "DASH_AUTH",
          body: "## Detected Dependencies\n\n`stale-pkg` is Marked as abandoned\n",
        },
      ],
      rateLimit: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Subsequent mount/poll for the new session must re-fetch DASH_AUTH (not hit a stale cache entry)
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [makeDashIssue()],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });
    render(() => <DashboardPage />);
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(2));
  });

  it("clears abandonedDepsMap and dashboardIssueUrls when relevant dashboard issues become empty", async () => {
    const user = userEvent.setup();
    const graphqlSpy = vi.fn().mockResolvedValue({
      nodes: [
        {
          id: "DASH_CLEAR",
          body: [
            "## Abandoned",
            "",
            "| Datasource | Package | Last Updated |",
            "| --- | --- | --- |",
            "| npm | axios | 2020-01-01 |",
          ].join("\n"),
        },
      ],
      rateLimit: null,
    });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlSpy } as unknown as ReturnType<typeof githubService.getClient>
    );

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({
          id: 15,
          number: 15,
          title: "Dependency Dashboard",
          userLogin: "renovate[bot]",
          nodeId: "DASH_CLEAR",
          repoFullName: "owner/repo",
          state: "OPEN",
          updatedAt: "2026-04-01T00:00:00Z",
        }),
      ],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("tab", { name: /Dependencies/ }));
    await waitFor(() => {
      expect(screen.getByText(/abandoned/i)).toBeDefined();
    });

    // Next refresh has no dashboard issues (relevant.length === 0) while the dependency PR remains open —
    // clears abandonedDepsMap and dashboardIssueUrls so the abandoned badge is removed from the PR row
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });
    await capturedFetchAll!();
    await waitFor(() => {
      expect(screen.getByText("axios: 0.27 → 1.0")).toBeDefined();
      expect(screen.queryByText(/abandoned/i)).toBeNull();
    });
  });

  it("preserves existing abandonedDepsMap and does not record failure cooldown when fetchDashboardIssueBodies returns unauthorized: true", async () => {
    const user = userEvent.setup();
    const dashIssue = (updatedAt: string) => makeIssue({
      id: 26,
      number: 26,
      title: "Dependency Dashboard",
      userLogin: "renovate[bot]",
      nodeId: "DASH_401_PRESERVE",
      repoFullName: "owner/repo",
      state: "OPEN",
      updatedAt,
    });

    const graphqlSpy = vi.fn()
      .mockResolvedValueOnce({
        nodes: [
          {
            id: "DASH_401_PRESERVE",
            body: [
              "## Abandoned",
              "",
              "| Datasource | Package | Last Updated |",
              "| --- | --- | --- |",
              "| npm | axios | 2020-01-01 |",
            ].join("\n"),
          },
        ],
        rateLimit: null,
      })
      .mockRejectedValueOnce(Object.assign(new Error("Bad credentials"), { status: 401 }));

    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlSpy } as unknown as ReturnType<typeof githubService.getClient>
    );

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [dashIssue("2026-04-01T00:00:00Z")],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("tab", { name: /Dependencies/ }));
    await waitFor(() => {
      expect(screen.getByText(/abandoned/i)).toBeDefined();
    });

    // Next refresh has updated dashboard issue timestamp, triggering a body fetch that gets 401
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [dashIssue("2026-04-02T00:00:00Z")],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });
    await capturedFetchAll!();
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(2));
    // Allow fetchDashboardIssueBodies() and its finally { _fetchingDashboardBodies = false } to settle
    await new Promise((r) => setTimeout(r, 0));

    // Existing abandonedDepsMap state is preserved
    expect(screen.getByText(/abandoned/i)).toBeDefined();

    // No cooldown was recorded for DASH_401_PRESERVE — a subsequent refresh retries immediately
    graphqlSpy.mockResolvedValueOnce({
      nodes: [{ id: "DASH_401_PRESERVE", body: "No abandoned packages" }],
      rateLimit: null,
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [dashIssue("2026-04-03T00:00:00Z")],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });
    await capturedFetchAll!();
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(3));
  });

  it("keeps existing abandonedDepsMap when a GraphQL secondary-rate-limit cooldown skips fetching a replaced dashboard issue's body", async () => {
    const user = userEvent.setup();
    const dashIssue = (id: number, nodeId: string) => makeIssue({
      id,
      number: id,
      title: "Dependency Dashboard",
      userLogin: "renovate[bot]",
      nodeId,
      repoFullName: "owner/repo",
      state: "OPEN",
      updatedAt: "2026-04-01T00:00:00Z",
    });

    const graphqlSpy = vi.fn().mockResolvedValueOnce({
      nodes: [
        {
          id: "DASH_RL_OLD",
          body: [
            "## Abandoned",
            "",
            "| Datasource | Package | Last Updated |",
            "| --- | --- | --- |",
            "| npm | axios | 2020-01-01 |",
          ].join("\n"),
        },
      ],
      rateLimit: null,
    });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlSpy } as unknown as ReturnType<typeof githubService.getClient>
    );
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [dashIssue(27, "DASH_RL_OLD")],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("tab", { name: /Dependencies/ }));
    await waitFor(() => {
      expect(screen.getByText(/abandoned/i)).toBeDefined();
    });

    const { recordSecondaryRateLimit, resetSecondaryRateLimit } = await import("../../src/app/lib/secondary-rate-limit");
    try {
      // Renovate replaced its dashboard issue (new, uncached node) while GraphQL is cooling down.
      recordSecondaryRateLimit("graphql", 60);
      vi.mocked(pollService.fetchAllData).mockResolvedValue({
        issues: [dashIssue(28, "DASH_RL_NEW")],
        pullRequests: [depPRInRepo()],
        workflowRuns: [],
        errors: [],
      });
      await capturedFetchAll!();
      await new Promise((r) => setTimeout(r, 0));

      expect(graphqlSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/abandoned/i)).toBeDefined();
    } finally {
      resetSecondaryRateLimit();
    }
  });

  it("persists parsed _dashboardBodyCache to localStorage ('github-tracker:dashboard-bodies'), hydrates via seedCachedDashboardBodies() before the first refresh resolves across vi.resetModules() with 0 GraphQL calls, and removes it on onAuthCleared", async () => {
    const user = userEvent.setup();
    const dashIssue = makeIssue({
      id: 16,
      number: 16,
      title: "Dependency Dashboard",
      userLogin: "renovate[bot]",
      nodeId: "DASH_PERSIST_1",
      repoFullName: "owner/repo",
      state: "OPEN",
      updatedAt: "2026-04-01T00:00:00Z",
    });

    const graphqlSpy1 = vi.fn().mockResolvedValue({
      nodes: [
        {
          id: "DASH_PERSIST_1",
          body: [
            "## Abandoned",
            "",
            "| Datasource | Package | Last Updated |",
            "| --- | --- | --- |",
            "| npm | axios | 2020-01-01 |",
          ].join("\n"),
        },
      ],
      rateLimit: null,
    });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlSpy1 } as unknown as ReturnType<typeof githubService.getClient>
    );

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [dashIssue],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });

    const { unmount } = render(() => <DashboardPage />);
    await waitFor(() => expect(graphqlSpy1).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      // Wait for both writeSnapshot and github-tracker:dashboard-bodies persistence
      expect(snapshotLib.writeSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          issues: [expect.objectContaining({ nodeId: "DASH_PERSIST_1" })],
          pullRequests: [expect.objectContaining({ id: 901 })],
        }),
        "testuser",
        "immediate",
      );
      const storedRaw = localStorage.getItem("github-tracker:dashboard-bodies");
      expect(storedRaw).not.toBeNull();
      const stored = JSON.parse(storedRaw!) as Record<string, { updatedAt: string; deps: Array<{ packageName: string }> }>;
      expect(stored.DASH_PERSIST_1).toEqual({
        updatedAt: "2026-04-01T00:00:00Z",
        deps: [{ datasource: "npm", packageName: "axios", lastUpdated: "2020-01-01" }],
      });
    });
    unmount();

    // Simulate reload: reset modules while keeping localStorage intact and seeding loadSnapshot
    vi.resetModules();
    authClearCallbacks.length = 0;

    let resolveReloadFetch: ((data: DashboardData) => void) | null = null;
    const graphqlSpy2 = vi.fn();
    vi.doMock("../../src/app/services/poll", () => ({
      fetchAllData: vi.fn().mockImplementation(
        () =>
          new Promise<DashboardData>((resolve) => {
            resolveReloadFetch = resolve;
          })
      ),
      createPollCoordinator: vi.fn().mockImplementation((_getInterval: unknown, fetchAll: () => Promise<DashboardData>) => {
        const [lastRefreshAt, setLastRefreshAt] = createSignal<Date | null>(null);
        const wrappedFetchAll = async () => {
          const res = await fetchAll();
          setLastRefreshAt(new Date());
          return res;
        };
        capturedFetchAll = wrappedFetchAll;
        void wrappedFetchAll().catch(() => {});
        return {
          isRefreshing: () => true,
          lastRefreshAt,
          manualRefresh: vi.fn(),
          markExternalRefresh: vi.fn(),
          destroy: vi.fn(),
        };
      }),
      createHotPollCoordinator: vi.fn().mockImplementation(() => ({ destroy: vi.fn() })),
      createEventsPollCoordinator: vi.fn().mockImplementation(() => ({ destroy: vi.fn() })),
      rebuildHotSets: vi.fn(),
      seedHotSetsFromTargeted: vi.fn(),
      clearHotSets: vi.fn(),
      getHotPollGeneration: vi.fn().mockReturnValue(0),
      StaleIdentityError: class StaleIdentityError extends Error {},
    }));

    const freshSnapshot = await import("../../src/app/lib/dashboard-snapshot");
    vi.mocked(freshSnapshot.loadSnapshot).mockResolvedValue({
      _v: 1,
      login: "testuser",
      savedAt: Date.now(),
      issues: [dashIssue],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      lastRefreshedAt: new Date("2026-04-01T00:00:00Z"),
    });
    const freshGithub = await import("../../src/app/services/github");
    vi.mocked(freshGithub.getClient).mockReturnValue(
      { graphql: graphqlSpy2 } as unknown as ReturnType<typeof freshGithub.getClient>
    );
    const freshDashMod = await import("../../src/app/components/dashboard/DashboardPage");

    render(() => <freshDashMod.default />);
    await waitFor(() => expect(screen.getByRole("tab", { name: /Dependencies/ })).toBeDefined());
    await user.click(screen.getByRole("tab", { name: /Dependencies/ }));
    // Pre-refresh assertion: before fetchAllData resolves (and before the { defer: true } dashboardBodies effect runs),
    // seedCachedDashboardBodies() has already hydrated abandonedDepsMap and dashboardIssueUrls when loadSnapshot resolved in onMount
    await waitFor(() => {
      expect(screen.getByText(/abandoned/i)).toBeDefined();
    });
    expect(graphqlSpy2).not.toHaveBeenCalled();

    // Now let the first refresh resolve — still 0 GraphQL calls because updatedAt matches _dashboardBodyCache
    resolveReloadFetch!({
      issues: [dashIssue],
      pullRequests: [depPRInRepo()],
      workflowRuns: [],
      errors: [],
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(graphqlSpy2).not.toHaveBeenCalled();

    // Invoking onAuthCleared removes github-tracker:dashboard-bodies from localStorage
    for (const cb of authClearCallbacks) cb();
    expect(localStorage.getItem("github-tracker:dashboard-bodies")).toBeNull();
  });

  it("drops a 'github-tracker:dashboard-bodies' entry with invalid deps even when updatedAt matches, keeps valid entries, and re-fetches only the invalid issue", async () => {
    const user = userEvent.setup();
    localStorage.setItem(
      "github-tracker:dashboard-bodies",
      JSON.stringify({
        DASH_VALID: {
          updatedAt: "2026-04-01T00:00:00Z",
          deps: [{ datasource: "npm", packageName: "axios", lastUpdated: "2020-01-01" }],
        },
        // updatedAt matches the live issue, so only entry validation (empty datasource) can force the re-fetch
        DASH_CORRUPT: {
          updatedAt: "2026-04-01T00:00:00Z",
          deps: [{ datasource: "", packageName: "lodash", lastUpdated: "2020-01-01" }],
        },
      })
    );

    vi.resetModules();
    const graphqlSpy = vi.fn().mockResolvedValue({
      nodes: [{ id: "DASH_CORRUPT", body: "" }],
      rateLimit: null,
    });

    vi.doMock("../../src/app/services/poll", () => ({
      fetchAllData: vi.fn().mockResolvedValue({
        issues: [
          makeIssue({
            id: 17,
            number: 17,
            title: "Dependency Dashboard",
            userLogin: "renovate[bot]",
            nodeId: "DASH_VALID",
            repoFullName: "owner/repo",
            state: "OPEN",
            updatedAt: "2026-04-01T00:00:00Z",
          }),
          makeIssue({
            id: 18,
            number: 18,
            title: "Dependency Dashboard",
            userLogin: "renovate[bot]",
            nodeId: "DASH_CORRUPT",
            repoFullName: "owner/other",
            state: "OPEN",
            updatedAt: "2026-04-01T00:00:00Z",
          }),
        ],
        pullRequests: [
          depPRInRepo(),
          makePullRequest({
            id: 902,
            nodeId: "PR_DEP_902",
            repoFullName: "owner/other",
            title: "Bump lodash from 4.17.20 to 4.17.21",
            userLogin: "dependabot[bot]",
            headRef: "dependabot/npm_and_yarn/lodash-4.17.21",
          }),
        ],
        workflowRuns: [],
        errors: [],
      }),
      createPollCoordinator: vi.fn().mockImplementation((_getInterval: unknown, fetchAll: () => Promise<DashboardData>) => {
        const [lastRefreshAt, setLastRefreshAt] = createSignal<Date | null>(null);
        const wrappedFetchAll = async () => {
          const res = await fetchAll();
          setLastRefreshAt(new Date());
          return res;
        };
        capturedFetchAll = wrappedFetchAll;
        void wrappedFetchAll().catch(() => {});
        return {
          isRefreshing: () => false,
          lastRefreshAt,
          manualRefresh: vi.fn(),
          markExternalRefresh: vi.fn(),
          destroy: vi.fn(),
        };
      }),
      createHotPollCoordinator: vi.fn().mockImplementation(() => ({ destroy: vi.fn() })),
      createEventsPollCoordinator: vi.fn().mockImplementation(() => ({ destroy: vi.fn() })),
      rebuildHotSets: vi.fn(),
      seedHotSetsFromTargeted: vi.fn(),
      clearHotSets: vi.fn(),
      getHotPollGeneration: vi.fn().mockReturnValue(0),
    }));

    const freshGithub = await import("../../src/app/services/github");
    vi.mocked(freshGithub.getClient).mockReturnValue(
      { graphql: graphqlSpy } as unknown as ReturnType<typeof freshGithub.getClient>
    );
    const freshDashMod = await import("../../src/app/components/dashboard/DashboardPage");

    render(() => <freshDashMod.default />);
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(1));
    const [, variables] = graphqlSpy.mock.calls[0] as [string, { ids: string[] }];
    expect(variables.ids).toEqual(["DASH_CORRUPT"]);

    // Valid cached entry still drives the owner/repo badge; the dropped corrupt entry
    // (lodash) does not mark the owner/other PR abandoned.
    await user.click(screen.getByRole("tab", { name: /Dependencies/ }));
    await waitFor(() => expect(screen.getAllByText("Abandoned")).toHaveLength(1));
  });

  describe("loadDashboardBodyCache", () => {
    const KEY = "github-tracker:dashboard-bodies";
    const validDep = { datasource: "npm", packageName: "axios", lastUpdated: "2020-01-01" };
    const validEntry = { updatedAt: "2026-04-01T00:00:00Z", deps: [validDep] };
    let loadDashboardBodyCache: typeof import("../../src/app/components/dashboard/DashboardPage").loadDashboardBodyCache;

    beforeEach(async () => {
      ({ loadDashboardBodyCache } = await import("../../src/app/components/dashboard/DashboardPage"));
    });

    it.each(["{bad json", "[]", "42", "null", '"str"'])("returns an empty map for invalid or non-object root %s", (raw) => {
      localStorage.setItem(KEY, raw);
      expect(loadDashboardBodyCache().size).toBe(0);
    });

    it("keeps valid entries, drops each invalid entry independently, and strips unknown fields", () => {
      localStorage.setItem(
        KEY,
        JSON.stringify({
          DASH_OK: { ...validEntry, extra: "x", deps: [{ ...validDep, extra: 1 }] },
          DASH_NUM_UPDATED_AT: { updatedAt: 12345, deps: [] },
          DASH_EMPTY_UPDATED_AT: { updatedAt: "", deps: [] },
          DASH_LONG_UPDATED_AT: { updatedAt: "x".repeat(65), deps: [] },
          DASH_EMPTY_DATASOURCE: { ...validEntry, deps: [{ ...validDep, datasource: "" }] },
          DASH_LONG_PACKAGE: { ...validEntry, deps: [{ ...validDep, packageName: "a".repeat(513) }] },
          DASH_DEPS_NOT_ARRAY: { ...validEntry, deps: {} },
          DASH_DEP_IS_ARRAY: { ...validEntry, deps: [[]] },
          DASH_TOO_MANY_DEPS: { ...validEntry, deps: Array.from({ length: 201 }, () => validDep) },
          DASH_ENTRY_IS_ARRAY: [],
          ["k".repeat(129)]: validEntry,
          constructor: validEntry,
          prototype: validEntry,
        })
      );
      const map = loadDashboardBodyCache();
      expect([...map.keys()]).toEqual(["DASH_OK"]);
      expect(map.get("DASH_OK")).toEqual(validEntry);
    });

    it("ignores an own __proto__ key", () => {
      localStorage.setItem(KEY, `{"__proto__":${JSON.stringify(validEntry)},"DASH_OK":${JSON.stringify(validEntry)}}`);
      expect([...loadDashboardBodyCache().keys()]).toEqual(["DASH_OK"]);
    });

    it("accepts boundary-length values and truncates to the first 500 valid entries", () => {
      const boundary = {
        updatedAt: "x".repeat(64),
        deps: Array.from({ length: 200 }, () => ({
          datasource: "d".repeat(128),
          packageName: "p".repeat(512),
          lastUpdated: "l".repeat(64),
        })),
      };
      const obj: Record<string, unknown> = { ["k".repeat(128)]: boundary, DASH_BAD: { updatedAt: 1, deps: [] } };
      for (let i = 0; i < 500; i++) obj[`DASH_${i}`] = validEntry;
      localStorage.setItem(KEY, JSON.stringify(obj));
      const map = loadDashboardBodyCache();
      expect(map.size).toBe(500);
      expect(map.get("k".repeat(128))).toEqual(boundary);
      expect(map.has("DASH_498")).toBe(true);
      expect(map.has("DASH_499")).toBe(false);
    });
  });

  it("defers depBodies GraphQL fetch during onLightData while all PRs have enriched === false and isRefreshing() is true, then fetches when enrichment completes", async () => {
    const [isRefreshingSig, setIsRefreshingSig] = createSignal(true);
    let resolveFullFetch: ((data: DashboardData) => void) | null = null;

    const unenrichedDepPR = makePullRequest({
      id: 950,
      nodeId: "PR_DEP_950",
      repoFullName: "owner/repo",
      title: "Update dependency some-pkg",
      userLogin: "dependabot[bot]",
      headRef: "dependabot/npm_and_yarn/some-pkg",
      enriched: false,
    });
    const enrichedDepPR = makePullRequest({
      id: 950,
      nodeId: "PR_DEP_950",
      repoFullName: "owner/repo",
      title: "Update dependency some-pkg",
      userLogin: "dependabot[bot]",
      headRef: "dependabot/npm_and_yarn/some-pkg",
      enriched: true,
    });

    const graphqlSpy = vi.fn().mockResolvedValue({
      nodes: [
        {
          id: "PR_DEP_950",
          databaseId: 950,
          body: "| Package | Change |\n| --- | --- |\n| some-pkg | `1.0.0` -> `1.1.0` |",
        },
      ],
      rateLimit: null,
    });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlSpy } as unknown as ReturnType<typeof githubService.getClient>
    );

    vi.mocked(pollService.fetchAllData).mockImplementation((onLightData) => {
      onLightData?.({
        issues: [],
        pullRequests: [unenrichedDepPR],
        workflowRuns: [],
        errors: [],
      });
      return new Promise<DashboardData>((resolve) => {
        resolveFullFetch = resolve;
      });
    });

    vi.mocked(pollService.createPollCoordinator).mockImplementation((_getInterval, fetchAll) => {
      const [lastRefreshAt, setLastRefreshAt] = createSignal<Date | null>(null);
      const wrappedFetchAll = async () => {
        setIsRefreshingSig(true);
        try {
          const res = await fetchAll();
          setLastRefreshAt(new Date());
          return res;
        } finally {
          setIsRefreshingSig(false);
        }
      };
      capturedFetchAll = wrappedFetchAll;
      void wrappedFetchAll().catch(() => {});
      return {
        isRefreshing: isRefreshingSig,
        lastRefreshAt,
        manualRefresh: vi.fn(),
        markExternalRefresh: vi.fn(),
        destroy: vi.fn(),
      };
    });

    render(() => <DashboardPage />);
    await new Promise((resolve) => setTimeout(resolve, 50));

    // While light search data is displayed (all PRs enriched === false) and isRefreshing() is true,
    // depBodies must NOT have fired a GraphQL query
    expect(graphqlSpy).not.toHaveBeenCalled();

    // Now full enrichment completes with enriched === true and isRefreshing transitions to false
    resolveFullFetch!({
      issues: [],
      pullRequests: [enrichedDepPR],
      workflowRuns: [],
      errors: [],
    });

    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(1));
  });

  it("suppresses the Dependencies 'Checking status' badge on light PRs while enrichment is pending, then shows it for PRs still unenriched after the refresh", async () => {
    const user = userEvent.setup();
    const [isRefreshingSig, setIsRefreshingSig] = createSignal(true);
    let resolveFullFetch: ((data: DashboardData) => void) | null = null;
    const lightDepPR = () =>
      makePullRequest({
        id: 960,
        nodeId: "PR_DEP_960",
        repoFullName: "owner/repo",
        title: "Bump lodash from 4.17.20 to 4.17.21",
        userLogin: "dependabot[bot]",
        headRef: "dependabot/npm_and_yarn/lodash-4.17.21",
        enriched: false,
        checkStatus: null,
        updatedAt: new Date().toISOString(),
      });

    vi.mocked(pollService.fetchAllData).mockImplementation((onLightData) => {
      onLightData?.({ issues: [], pullRequests: [lightDepPR()], workflowRuns: [], errors: [] });
      return new Promise<DashboardData>((resolve) => {
        resolveFullFetch = resolve;
      });
    });
    vi.mocked(pollService.createPollCoordinator).mockImplementation((_getInterval, fetchAll) => {
      const [lastRefreshAt, setLastRefreshAt] = createSignal<Date | null>(null);
      const wrappedFetchAll = async () => {
        setIsRefreshingSig(true);
        try {
          const res = await fetchAll();
          setLastRefreshAt(new Date());
          return res;
        } finally {
          setIsRefreshingSig(false);
        }
      };
      capturedFetchAll = wrappedFetchAll;
      void wrappedFetchAll().catch(() => {});
      return { isRefreshing: isRefreshingSig, lastRefreshAt, manualRefresh: vi.fn(), markExternalRefresh: vi.fn(), destroy: vi.fn() };
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByRole("tab", { name: /Dependencies/ }));
    await waitFor(() => expect(document.getElementById("dep-group-needs-action")).not.toBeNull());
    // Light results set loading: false, but enrichment is still pending — no badge flash
    expect(screen.queryByText("Checking status")).toBeNull();

    // Full fetch resolves with the PR still unenriched (degraded) and isRefreshing → false
    resolveFullFetch!({ issues: [], pullRequests: [lightDepPR()], workflowRuns: [], errors: [] });
    await waitFor(() => expect(screen.getAllByText("Checking status")).toHaveLength(1));
  });

  it("suppresses the Dependencies 'Checking status' badge while the dashboard is still loading from a cached snapshot", async () => {
    const user = userEvent.setup();

    vi.resetModules();
    vi.doMock("../../src/app/services/poll", () => ({
      fetchAllData: vi.fn().mockImplementation(() => new Promise<DashboardData>(() => {})),
      createPollCoordinator: vi.fn().mockImplementation((_getInterval: unknown, fetchAll: () => Promise<DashboardData>) => {
        void fetchAll().catch(() => {});
        return {
          isRefreshing: () => true,
          lastRefreshAt: () => null,
          manualRefresh: vi.fn(),
          markExternalRefresh: vi.fn(),
          destroy: vi.fn(),
        };
      }),
      createHotPollCoordinator: vi.fn().mockImplementation(() => ({ destroy: vi.fn() })),
      createEventsPollCoordinator: vi.fn().mockImplementation(() => ({ destroy: vi.fn() })),
      rebuildHotSets: vi.fn(),
      seedHotSetsFromTargeted: vi.fn(),
      clearHotSets: vi.fn(),
      getHotPollGeneration: vi.fn().mockReturnValue(0),
      StaleIdentityError: class StaleIdentityError extends Error {},
    }));
    const freshSnapshot = await import("../../src/app/lib/dashboard-snapshot");
    vi.mocked(freshSnapshot.loadSnapshot).mockResolvedValue({
      _v: 1,
      login: "testuser",
      savedAt: Date.now(),
      issues: [],
      pullRequests: [
        makePullRequest({
          id: 970,
          nodeId: "PR_DEP_970",
          repoFullName: "owner/repo",
          title: "Bump lodash from 4.17.20 to 4.17.21",
          userLogin: "dependabot[bot]",
          headRef: "dependabot/npm_and_yarn/lodash-4.17.21",
          enriched: false,
          checkStatus: null,
          updatedAt: new Date().toISOString(),
        }),
      ],
      workflowRuns: [],
      lastRefreshedAt: null,
    });
    const freshDashMod = await import("../../src/app/components/dashboard/DashboardPage");

    render(() => <freshDashMod.default />);
    await waitFor(() => expect(screen.getByRole("tab", { name: /Dependencies/ })).toBeDefined());
    await user.click(screen.getByRole("tab", { name: /Dependencies/ }));
    await waitFor(() => expect(document.getElementById("dep-group-needs-action")).not.toBeNull());
    expect(screen.queryByText("Checking status")).toBeNull();
  });
});

describe("DashboardPage — 3-Tier backfill-batch-* handling, checkStatusStale restoration, and partial-sync indicator", () => {
  it("returns fallback-merged pullRequests with enriched: true from pollFetch on cached backfill failure and suppresses Tier 0 targeted backfill errors while escalating Tier 1 with silentToast: true", async () => {
    const enrichedPR = makePullRequest({
      id: 601,
      number: 601,
      title: "Already enriched PR",
      repoFullName: "owner/repo",
      enriched: true,
      checkStatus: "success",
      additions: 25,
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [enrichedPR],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(capturedFetchAll).not.toBeNull());

    // Poll 2 fails backfill-batch-1/1, returning enriched: false for PR 601
    const unenrichedPR = makePullRequest({
      id: 601,
      number: 601,
      title: "Already enriched PR",
      repoFullName: "owner/repo",
      enriched: false,
      checkStatus: null,
      additions: 0,
    });
    const backfillError = {
      repo: "backfill-batch-1/1",
      statusCode: null,
      message: "Failed to fetch",
      retryable: true,
    };
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [unenrichedPR],
      workflowRuns: [],
      errors: [backfillError],
    });

    const poll2Result = await capturedFetchAll!();
    // pollFetch returns post-fallbackToPreviousEnrichment pullRequests so doFetch sees enriched: true
    expect(poll2Result.pullRequests).toHaveLength(1);
    expect(poll2Result.pullRequests[0].enriched).toBe(true);
    expect(poll2Result.pullRequests[0].checkStatus).toBe("success");

    // Targeted update with backfill-batch-1/1 error on an already-enriched PR: Tier 0 silent
    const targetedUnenriched601 = makePullRequest({
      id: 601,
      number: 601,
      title: "Already enriched PR",
      repoFullName: "owner/repo",
      enriched: false,
      checkStatus: null,
    });
    capturedOnTargetedData!(
      {
        issues: [],
        pullRequests: [targetedUnenriched601],
        workflowRuns: [],
        errors: [backfillError],
      },
      ["owner/repo"],
      mockIdentityEpochValue
    );
    expect(errorsLib.pushError).not.toHaveBeenCalledWith(
      "backfill-batch-1/1",
      expect.anything(),
      expect.anything()
    );
    expect(errorsLib.pushNotification).not.toHaveBeenCalledWith(
      "pr-enrichment",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    );

    // Targeted update with a brand-new unenriched PR (cold start) and backfill-batch-1/1 error: Tier 1 silentToast
    const coldTargetedPR = makePullRequest({
      id: 602,
      number: 602,
      title: "Cold targeted PR",
      repoFullName: "owner/repo",
      enriched: false,
      checkStatus: null,
    });
    capturedOnTargetedData!(
      {
        issues: [],
        pullRequests: [coldTargetedPR],
        workflowRuns: [],
        errors: [backfillError],
      },
      ["owner/repo"],
      mockIdentityEpochValue
    );
    expect(errorsLib.pushError).not.toHaveBeenCalledWith(
      "backfill-batch-1/1",
      expect.anything(),
      expect.anything()
    );
    expect(errorsLib.pushNotification).toHaveBeenCalledWith(
      "pr-enrichment",
      "Some pull request details could not be loaded — showing cached data where available",
      "warning",
      true,
      undefined,
      { silentToast: true }
    );
  });

  it("renders FilterBar partial-sync-indicator when 'pr-enrichment' notification is active in getNotifications()", async () => {
    const [notifs, setNotifs] = createSignal<import("../../src/app/lib/errors").AppNotification[]>([]);
    vi.mocked(errorsLib.getNotifications).mockImplementation(() => notifs());

    render(() => <DashboardPage />);
    expect(screen.queryByTestId("partial-sync-indicator")).toBeNull();

    setNotifs([
      {
        id: "notif-pr-enrichment",
        source: "pr-enrichment",
        message: "Some pull request details could not be loaded — showing cached data where available",
        timestamp: Date.now(),
        retryable: true,
        severity: "warning",
        read: false,
        silentToast: true,
      },
    ]);

    await waitFor(() => {
      expect(screen.getByTestId("partial-sync-indicator")).toBeDefined();
    });
  });

  it("does not trigger Tier 1 pr-enrichment warning when onLightData fires with enriched: false and full fetch completes cleanly", async () => {
    const lightPR = makePullRequest({
      id: 603,
      number: 603,
      title: "Light PR",
      repoFullName: "owner/repo",
      enriched: false,
      checkStatus: null,
    });
    const fullPR = makePullRequest({
      id: 603,
      number: 603,
      title: "Light PR",
      repoFullName: "owner/repo",
      enriched: true,
      checkStatus: "success",
    });

    vi.mocked(pollService.fetchAllData).mockImplementation(async (onLightData) => {
      onLightData?.({
        issues: [],
        pullRequests: [lightPR],
        workflowRuns: [],
        errors: [],
      });
      return {
        issues: [],
        pullRequests: [fullPR],
        workflowRuns: [],
        errors: [],
      };
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(pollService.rebuildHotSets).toHaveBeenCalled());

    expect(errorsLib.pushNotification).not.toHaveBeenCalledWith(
      "pr-enrichment",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
  });

  it("preserves prior non-stale checkStatus in pollFetch and handleTargetedData when light backfill fallback sets checkStatusStale: true", async () => {
    const initialPR = makePullRequest({
      id: 604,
      number: 604,
      title: "PR with CI status",
      repoFullName: "owner/repo",
      enriched: true,
      checkStatus: "failure",
      additions: 12,
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [initialPR],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(pollService.rebuildHotSets).toHaveBeenCalledTimes(1));

    // Subsequent full poll returns light-fallback PR with checkStatus: null, checkStatusStale: true
    const staleFullPR = makePullRequest({
      id: 604,
      number: 604,
      title: "PR with CI status",
      repoFullName: "owner/repo",
      enriched: true,
      checkStatus: null,
      checkStatusStale: true,
      additions: 30,
    });
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [staleFullPR],
      workflowRuns: [],
      errors: [],
    });

    const fullResult = await capturedFetchAll!();
    expect(fullResult.pullRequests[0].checkStatus).toBe("failure");
    expect(fullResult.pullRequests[0].checkStatusStale).toBe(false);
    expect(fullResult.pullRequests[0].additions).toBe(30);

    // Targeted update also returns light-fallback PR with checkStatus: null, checkStatusStale: true
    const staleTargetedPR = makePullRequest({
      id: 604,
      number: 604,
      title: "PR with CI status",
      repoFullName: "owner/repo",
      enriched: true,
      checkStatus: null,
      checkStatusStale: true,
      additions: 45,
    });
    capturedOnTargetedData!(
      {
        issues: [],
        pullRequests: [staleTargetedPR],
        workflowRuns: [],
        errors: [
          {
            repo: "backfill-batch-1/1",
            statusCode: null,
            message: "Failed to fetch",
            retryable: true,
          },
        ],
      },
      ["owner/repo"],
      mockIdentityEpochValue
    );

    expect(staleTargetedPR.checkStatus).toBe("failure");
    expect(staleTargetedPR.checkStatusStale).toBe(false);
    // Because checkStatusStale was restored from existingPr, Tier 1 is not triggered
    expect(errorsLib.pushNotification).not.toHaveBeenCalledWith(
      "pr-enrichment",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    );

    // Cold-start targeted PR with checkStatusStale: true (no existingPr) pushes 'pr-enrichment',
    // hot-poll update clears checkStatusStale: false, and subsequent clean targeted refresh dismisses 'pr-enrichment'
    const coldStalePR = makePullRequest({
      id: 605,
      number: 605,
      title: "Cold stale PR",
      repoFullName: "owner/repo",
      enriched: true,
      checkStatus: null,
      checkStatusStale: true,
      nodeId: "PR_kwDO605",
    });
    capturedOnTargetedData!(
      {
        issues: [],
        pullRequests: [coldStalePR],
        workflowRuns: [],
        errors: [
          {
            repo: "backfill-batch-1/1",
            statusCode: null,
            message: "Failed to fetch",
            retryable: true,
          },
        ],
      },
      ["owner/repo"],
      mockIdentityEpochValue
    );
    expect(errorsLib.pushNotification).toHaveBeenCalledWith(
      "pr-enrichment",
      "Some pull request details could not be loaded — showing cached data where available",
      "warning",
      true,
      undefined,
      { silentToast: true }
    );

    // Hot-poll update clears checkStatusStale: false on PR 605
    capturedOnHotData!(
      new Map([
        [
          605,
          {
            state: "OPEN",
            draft: false,
            checkStatus: "success",
            reviewDecision: "APPROVED",
            mergeStateStatus: "CLEAN",
            headSha: "abc1234",
            autoMergeMethod: null,
            viewerReviewRequested: false,
            viewerLatestReviewState: null,
          },
        ],
      ]),
      new Map(),
      0,
      mockIdentityEpochValue
    );

    // Subsequent clean targeted refresh dismisses 'pr-enrichment'
    vi.mocked(errorsLib.dismissNotificationBySource).mockClear();
    capturedOnTargetedData!(
      {
        issues: [],
        pullRequests: [
          makePullRequest({
            id: 605,
            number: 605,
            title: "Cold stale PR",
            repoFullName: "owner/repo",
            enriched: true,
            checkStatus: "success",
          }),
        ],
        workflowRuns: [],
        errors: [],
      },
      ["owner/repo"],
      mockIdentityEpochValue
    );
    expect(errorsLib.dismissNotificationBySource).toHaveBeenCalledWith("pr-enrichment");
  });

  it("clears stale checkStatus to null and keeps checkStatusStale: true when headSha changes across a degraded pollFetch after a phase-1 light commit or across handleTargetedData", async () => {
    const oldSha = "1111111111111111111111111111111111111111";
    const newSha = "2222222222222222222222222222222222222222";
    const thirdSha = "3333333333333333333333333333333333333333";

    // Initial light callback populates dashboardData.pullRequests with headSha: oldSha and
    // checkStatus: "failure", then the full fetch resolves with a light-fallback PR on newSha.
    vi.mocked(pollService.fetchAllData).mockImplementationOnce(async (onLightData) => {
      onLightData?.({
        issues: [],
        pullRequests: [
          makePullRequest({
            id: 610,
            number: 610,
            title: "Force-pushed PR",
            repoFullName: "owner/repo",
            nodeId: "PR_kwDO610",
            enriched: true,
            headSha: oldSha,
            updatedAt: "2026-04-20T10:00:00Z",
            checkStatus: "failure",
          }),
        ],
        workflowRuns: [],
        errors: [],
      });
      return {
        issues: [],
        pullRequests: [
          makePullRequest({
            id: 610,
            number: 610,
            title: "Force-pushed PR",
            repoFullName: "owner/repo",
            nodeId: "PR_kwDO610",
            enriched: true,
            headSha: newSha,
            updatedAt: "2026-04-20T10:05:00Z",
            checkStatus: null,
            checkStatusStale: true,
          }),
        ],
        workflowRuns: [],
        errors: [],
      };
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(pollService.rebuildHotSets).toHaveBeenCalledTimes(1));

    // Because headSha changed (oldSha -> newSha), the prior 'failure' status is cleared
    // to null, checkStatusStale remains true, and rebuildHotSets receives the stale PR.
    expect(pollService.rebuildHotSets).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pullRequests: [
          expect.objectContaining({
            id: 610,
            nodeId: "PR_kwDO610",
            headSha: newSha,
            checkStatus: null,
            checkStatusStale: true,
          }),
        ],
      })
    );

    // Hot poll resolves newSha to 'failure' and syncs updatedAt via applyHotPollPRUpdates
    capturedOnHotData!(
      new Map([
        [
          610,
          {
            state: "OPEN",
            draft: false,
            updatedAt: "2026-04-20T10:06:00Z",
            checkStatus: "failure",
            reviewDecision: "REVIEW_REQUIRED",
            mergeStateStatus: "BLOCKED",
            headSha: newSha,
          },
        ],
      ]),
      new Map(),
      0,
      mockIdentityEpochValue
    );

    // Degraded handleTargetedData with a new commit (thirdSha) and checkStatusStale: true
    // clears checkStatus to null and keeps checkStatusStale: true.
    const targetedStaleNewCommit = makePullRequest({
      id: 610,
      number: 610,
      title: "Force-pushed PR",
      repoFullName: "owner/repo",
      nodeId: "PR_kwDO610",
      enriched: true,
      headSha: thirdSha,
      updatedAt: "2026-04-20T10:10:00Z",
      checkStatus: null,
      checkStatusStale: true,
    });
    capturedOnTargetedData!(
      {
        issues: [],
        pullRequests: [targetedStaleNewCommit],
        workflowRuns: [],
        errors: [],
      },
      ["owner/repo"],
      mockIdentityEpochValue
    );

    expect(targetedStaleNewCommit.checkStatus).toBeNull();
    expect(targetedStaleNewCommit.checkStatusStale).toBe(true);
  });

  it("clears checkStatus to null, clears headSha to '', sets checkStatusStale: true, evicts recentlyApprovedPRs, and enrolls PR in hot sets when updatedAt changes across an unenriched regression in pollFetch or handleTargetedData", async () => {
    const user = userEvent.setup();
    const validSha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
    const graphqlMock = vi.fn().mockResolvedValue({
      addPullRequestReview: {
        pullRequestReview: {
          state: "APPROVED",
          pullRequest: { reviewDecision: "APPROVED" },
        },
      },
    });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>
    );

    // Initial poll: PR #620 is enriched and approved via UI so recentlyApprovedPRs has an active entry
    const initialPR = makePullRequest({
      id: 620,
      number: 620,
      title: "Approved PR before force-push",
      repoFullName: "owner/repo",
      userLogin: "otheruser",
      state: "OPEN",
      draft: false,
      enriched: true,
      nodeId: "PR_kwDO620",
      headSha: validSha,
      updatedAt: "2026-04-20T10:00:00Z",
      reviewDecision: "REVIEW_REQUIRED",
      checkStatus: "success",
      additions: 50,
    });

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [initialPR],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => screen.getByText("owner/repo"));
    await user.click(screen.getByText("owner/repo"));

    const approveBtn = await waitFor(() =>
      screen.getByLabelText("Approve #620 Approved PR before force-push")
    );
    await user.click(approveBtn);
    await user.click(approveBtn);
    await waitFor(() => expect(screen.getByText("Approved")).toBeTruthy());

    // Verify applyHotPollPRUpdates updates pr.updatedAt when HotPRStatusUpdate includes updatedAt
    const dashboardMod = await import("../../src/app/components/dashboard/DashboardPage");
    const dummyPr = makePullRequest({ id: 999, updatedAt: "2026-04-20T09:00:00Z" });
    dashboardMod.applyHotPollPRUpdates(
      { pullRequests: [dummyPr] },
      new Map([
        [
          999,
          {
            state: "OPEN",
            updatedAt: "2026-04-20T11:30:00Z",
            checkStatus: "success",
            mergeStateStatus: "CLEAN",
            reviewDecision: null,
          },
        ],
      ]),
      "testuser"
    );
    expect(dummyPr.updatedAt).toBe("2026-04-20T11:30:00Z");

    // Targeted refresh regresses PR #620 to enriched: false with a newer updatedAt:
    // clears headSha to '', clears checkStatus to null, sets checkStatusStale: true,
    // and evicts recentlyApprovedPRs so REVIEW_REQUIRED is not overridden to APPROVED.
    const targetedRegressedPR = makePullRequest({
      id: 620,
      number: 620,
      title: "Approved PR before force-push",
      repoFullName: "owner/repo",
      userLogin: "otheruser",
      state: "OPEN",
      draft: false,
      enriched: false,
      nodeId: "PR_kwDO620",
      headSha: "",
      updatedAt: "2026-04-20T10:05:00Z",
      reviewDecision: "REVIEW_REQUIRED",
      checkStatus: null,
      additions: 0,
    });
    capturedOnTargetedData!(
      {
        issues: [],
        pullRequests: [targetedRegressedPR],
        workflowRuns: [],
        errors: [],
      },
      ["owner/repo"],
      mockIdentityEpochValue
    );

    expect(targetedRegressedPR.enriched).toBe(true);
    expect(targetedRegressedPR.additions).toBe(50);
    expect(targetedRegressedPR.headSha).toBe("");
    expect(targetedRegressedPR.checkStatus).toBeNull();
    expect(targetedRegressedPR.checkStatusStale).toBe(true);
    expect(targetedRegressedPR.reviewDecision).toBe("REVIEW_REQUIRED");

    // Restore PR #620 via hot poll with a new SHA and updatedAt, re-approve it, then test pollFetch regression
    const secondSha = "b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3";
    capturedOnHotData!(
      new Map([
        [
          620,
          {
            state: "OPEN",
            draft: false,
            updatedAt: "2026-04-20T10:06:00Z",
            checkStatus: "success",
            mergeStateStatus: "CLEAN",
            reviewDecision: "REVIEW_REQUIRED",
            headSha: secondSha,
            viewerLatestReviewState: null,
          },
        ],
      ]),
      new Map(),
      0,
      mockIdentityEpochValue
    );

    const reApproveBtn = await waitFor(() =>
      screen.getByLabelText("Approve #620 Approved PR before force-push")
    );
    await user.click(reApproveBtn);
    await user.click(reApproveBtn);
    await waitFor(() => expect(screen.getByText("Approved")).toBeTruthy());

    // Full pollFetch returns enriched: false with a newer updatedAt ("2026-04-20T10:15:00Z"):
    // fallbackToPreviousEnrichment + applyRecentApprovalGuard clears headSha to "", checkStatus to null,
    // sets checkStatusStale: true, evicts recentlyApprovedPRs, and enrolls PR in rebuildHotSets.
    vi.mocked(pollService.rebuildHotSets).mockClear();
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({
          id: 620,
          number: 620,
          title: "Approved PR before force-push",
          repoFullName: "owner/repo",
          userLogin: "otheruser",
          state: "OPEN",
          draft: false,
          enriched: false,
          nodeId: "PR_kwDO620",
          headSha: "",
          updatedAt: "2026-04-20T10:15:00Z",
          reviewDecision: "REVIEW_REQUIRED",
          checkStatus: null,
          additions: 0,
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    const pollRes = await capturedFetchAll!();
    expect(pollRes.pullRequests[0]).toMatchObject({
      id: 620,
      enriched: true,
      headSha: "",
      checkStatus: null,
      checkStatusStale: true,
      reviewDecision: "REVIEW_REQUIRED",
    });
    expect(pollService.rebuildHotSets).toHaveBeenCalledWith(
      expect.objectContaining({
        pullRequests: [
          expect.objectContaining({
            id: 620,
            nodeId: "PR_kwDO620",
            enriched: true,
            headSha: "",
            checkStatus: null,
            checkStatusStale: true,
          }),
        ],
      })
    );
  });
});

// ── Identity-scoped dashboard snapshot and identityEpoch guards ─────────────

describe("DashboardPage — identity-scoped snapshot and identityEpoch guards", () => {
  // Wires createPollCoordinator to run fetchAll once like the real doFetch: notify on
  // success, swallow StaleIdentityError silently, and surface any other error.
  function mockCoordinatorRunOnce(): { caughtError: () => unknown } {
    let caughtError: unknown = null;
    vi.mocked(pollService.createPollCoordinator).mockImplementation((_getInterval, fetchAll) => {
      capturedFetchAll = fetchAll;
      void (async () => {
        try {
          const data = await fetchAll();
          const newItems = notificationsLib.detectNewItems(data);
          notificationsLib.dispatchNotifications(newItems, configStore.config);
        } catch (err) {
          caughtError = err;
          if (err instanceof pollService.StaleIdentityError) return;
          errorsLib.pushError("poll", err instanceof Error ? err.message : "Unknown error", true);
        }
      })();
      return {
        isRefreshing: () => false,
        lastRefreshAt: () => null,
        manualRefresh: vi.fn(),
        markExternalRefresh: vi.fn(),
        destroy: vi.fn(),
      };
    });
    return { caughtError: () => caughtError };
  }

  it("does not apply a cached snapshot belonging to alice when current user() is bob", async () => {
    mockUserValue = { login: "bob", avatar_url: "", name: "Bob" };
    // Simulate loadSnapshot's login check returning null when stored record is for 'alice'
    const storedForAlice = {
      _v: 1 as const,
      login: "alice",
      savedAt: Date.now(),
      issues: [makeIssue({ id: 701, title: "Alice private issue", repoFullName: "alice/secret" })],
      pullRequests: [],
      workflowRuns: [],
      lastRefreshedAt: new Date("2026-10-30T10:00:00Z"),
    };
    vi.mocked(snapshotLib.loadSnapshot).mockImplementation(async (login: string) =>
      storedForAlice.login.toLowerCase() === login.toLowerCase() ? storedForAlice : null,
    );
    // Keep initial poll pending so only snapshot hydration could populate the store
    vi.mocked(pollService.fetchAllData).mockImplementation(() => new Promise<DashboardData>(() => {}));

    render(() => <DashboardPage />);
    await waitFor(() => expect(snapshotLib.loadSnapshot).toHaveBeenCalledWith("bob"));
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(screen.queryByText("alice/secret")).toBeNull();
    const issuesTab = screen.getByRole("tab", { name: /^Issues/ });
    expect(issuesTab.textContent?.replace(/\D+/g, "")).toBe("0");
  });

  it("discards snapshot result if it resolves after phase-1 onLightData has already committed real data", async () => {
    let resolveSnapshot!: (snap: import("../../src/app/lib/dashboard-snapshot").DashboardSnapshot | null) => void;
    vi.mocked(snapshotLib.loadSnapshot).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSnapshot = resolve;
        }),
    );

    vi.mocked(pollService.fetchAllData).mockImplementation((onLightData) => {
      onLightData?.({
        issues: [makeIssue({ id: 702, title: "Fresh Phase 1 Issue", repoFullName: "owner/fresh-repo" })],
        pullRequests: [],
        workflowRuns: [],
        errors: [],
      });
      return new Promise<DashboardData>(() => {});
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(screen.getByText("owner/fresh-repo")).toBeDefined());

    // Now resolve the slower snapshot read with stale data — must be ignored because realDataCommitted is true
    resolveSnapshot({
      _v: 1,
      login: "testuser",
      savedAt: Date.now() - 60_000,
      issues: [makeIssue({ id: 703, title: "Stale Snapshot Issue", repoFullName: "owner/stale-repo" })],
      pullRequests: [],
      workflowRuns: [],
      lastRefreshedAt: new Date(Date.now() - 60_000),
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(screen.getByText("owner/fresh-repo")).toBeDefined();
    expect(screen.queryByText("owner/stale-repo")).toBeNull();
  });

  it("does not call loadSnapshot on Settings -> Dashboard remount when data is already present", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [makeIssue({ id: 704, title: "Committed Issue", repoFullName: "owner/committed" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    const { unmount } = render(() => <DashboardPage />);
    await waitFor(() => expect(screen.getByText("owner/committed")).toBeDefined());
    expect(snapshotLib.loadSnapshot).toHaveBeenCalledTimes(1);

    // Unmount (navigate to Settings) and remount DashboardPage without resetting module state
    unmount();
    vi.mocked(snapshotLib.loadSnapshot).mockClear();

    render(() => <DashboardPage />);
    expect(screen.getByText("owner/committed")).toBeDefined();
    expect(snapshotLib.loadSnapshot).not.toHaveBeenCalled();
  });

  it("throws StaleIdentityError when a poll started before logout resolves after identity clear + new user, leaving store empty, skipping writeSnapshot/notifications/errors, and not touching loading while the new identity's poll is in flight", async () => {
    const pollResolvers: Array<(data: DashboardData) => void> = [];
    vi.mocked(pollService.fetchAllData).mockImplementation(
      () =>
        new Promise<DashboardData>((resolve) => {
          pollResolvers.push(resolve);
        }),
    );

    const coordinator = mockCoordinatorRunOnce();

    render(() => <DashboardPage />);
    await waitFor(() => expect(pollResolvers).toHaveLength(1));

    // Simulate clearIdentityData() + switching to a new user while poll is in flight
    for (const cb of authClearCallbacks) cb();
    mockUserValue = { login: "newuser", avatar_url: "", name: "New User" };
    vi.mocked(snapshotLib.writeSnapshot).mockClear();

    // The new identity's first poll starts and stays in flight
    void capturedFetchAll!().catch(() => {});
    await waitFor(() => expect(pollResolvers).toHaveLength(2));

    // Resolve the old user's in-flight poll
    pollResolvers[0]({
      issues: [makeIssue({ id: 705, title: "Old user issue", repoFullName: "olduser/private" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await waitFor(() => expect(coordinator.caughtError()).not.toBeNull());

    expect(coordinator.caughtError()).toBeInstanceOf(pollService.StaleIdentityError);
    expect(screen.queryByText("olduser/private")).toBeNull();
    expect(snapshotLib.writeSnapshot).not.toHaveBeenCalled();
    expect(notificationsLib.dispatchNotifications).not.toHaveBeenCalled();
    expect(errorsLib.pushError).not.toHaveBeenCalled();
    expect(errorsLib.pushNotification).not.toHaveBeenCalled();
    // The skeleton stays up for the new identity's in-flight poll instead of the empty state
    expect(screen.getByRole("status", { name: "Loading issues" })).toBeDefined();
    expect(screen.queryByText(/No open issues/i)).toBeNull();
  });

  it("treats a 401 from a poll started under a previous identity as stale instead of expiring the current token, without touching loading", async () => {
    const pollRejecters: Array<(err: unknown) => void> = [];
    vi.mocked(pollService.fetchAllData).mockImplementation(
      () =>
        new Promise<DashboardData>((_resolve, reject) => {
          pollRejecters.push(reject);
        }),
    );
    const coordinator = mockCoordinatorRunOnce();

    render(() => <DashboardPage />);
    await waitFor(() => expect(pollRejecters).toHaveLength(1));

    for (const cb of authClearCallbacks) cb();
    mockUserValue = { login: "newuser", avatar_url: "", name: "New User" };

    // The new identity's first poll starts and stays in flight
    void capturedFetchAll!().catch(() => {});
    await waitFor(() => expect(pollRejecters).toHaveLength(2));

    pollRejecters[0](Object.assign(new Error("Bad credentials"), { status: 401 }));
    await waitFor(() => expect(coordinator.caughtError()).not.toBeNull());

    expect(coordinator.caughtError()).toBeInstanceOf(pollService.StaleIdentityError);
    expect(authStore.expireToken).not.toHaveBeenCalled();
    expect(mockLocationReplace).not.toHaveBeenCalled();
    expect(errorsLib.pushError).not.toHaveBeenCalled();
    expect(screen.getByRole("status", { name: "Loading issues" })).toBeDefined();
    expect(screen.queryByText(/No open issues/i)).toBeNull();
  });

  it("drops a targeted refresh whose events cycle started before clearAuth", async () => {
    render(() => <DashboardPage />);
    await waitFor(() => expect(capturedOnTargetedData).not.toBeNull());
    vi.mocked(snapshotLib.writeSnapshot).mockClear();

    // Events cycle captures epoch BEFORE clearAuth runs
    const staleCycleEpoch = authStore.identityEpoch();

    // Auth cleared before targeted data arrives
    for (const cb of authClearCallbacks) cb();

    capturedOnTargetedData!(
      {
        issues: [makeIssue({ id: 706, title: "Stale targeted issue", repoFullName: "owner/stale-targeted" })],
        pullRequests: [],
        workflowRuns: [],
        errors: [],
      },
      ["owner/stale-targeted"],
      staleCycleEpoch,
    );

    expect(screen.queryByText("owner/stale-targeted")).toBeNull();
    expect(snapshotLib.writeSnapshot).not.toHaveBeenCalled();
  });

  it("does not write snapshot or commit when PR approval started before logout resolves after logout", async () => {
    const user = userEvent.setup();
    const validSha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
    let resolveApprove!: (val: unknown) => void;
    const graphqlMock = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveApprove = resolve;
        }),
    );
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>,
    );

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({
          id: 707,
          number: 707,
          title: "PR to approve before logout",
          repoFullName: "owner/repo",
          userLogin: "otheruser",
          state: "OPEN",
          draft: false,
          enriched: true,
          nodeId: "PR_kwDO707",
          headSha: validSha,
          reviewDecision: "REVIEW_REQUIRED",
          checkStatus: "success",
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => screen.getByText("owner/repo"));
    await user.click(screen.getByText("owner/repo"));

    const approveBtn = await waitFor(() =>
      screen.getByLabelText("Approve #707 PR to approve before logout"),
    );
    await user.click(approveBtn);
    await user.click(approveBtn);
    await waitFor(() => expect(graphqlMock).toHaveBeenCalledOnce());

    vi.mocked(snapshotLib.writeSnapshot).mockClear();

    // Logout occurs while approvePullRequest is in flight
    for (const cb of authClearCallbacks) cb();

    // Now resolve the in-flight approval
    resolveApprove({
      addPullRequestReview: {
        pullRequestReview: {
          state: "APPROVED",
          pullRequest: { reviewDecision: "APPROVED" },
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(snapshotLib.writeSnapshot).not.toHaveBeenCalled();
  });

  it("preserves optimistic approval across pollFetch when updatedAt advances on the same headSha while search index lags on reviewDecision", async () => {
    const user = userEvent.setup();
    const validSha = "c1c2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
    const graphqlMock = vi.fn().mockResolvedValue({
      addPullRequestReview: {
        pullRequestReview: {
          state: "APPROVED",
          pullRequest: { reviewDecision: "APPROVED" },
        },
      },
    });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>,
    );

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({
          id: 712,
          number: 712,
          title: "PR with same-SHA updatedAt bump after approval",
          repoFullName: "owner/repo",
          userLogin: "otheruser",
          state: "OPEN",
          draft: false,
          enriched: true,
          nodeId: "PR_kwDO712",
          headSha: validSha,
          updatedAt: "2026-10-30T10:00:00Z",
          reviewDecision: "REVIEW_REQUIRED",
          checkStatus: "success",
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => screen.getByText("owner/repo"));
    await user.click(screen.getByText("owner/repo"));

    const approveBtn = await waitFor(() =>
      screen.getByLabelText("Approve #712 PR with same-SHA updatedAt bump after approval"),
    );
    await user.click(approveBtn);
    await user.click(approveBtn);
    await waitFor(() => expect(graphqlMock).toHaveBeenCalledOnce());

    // Subsequent poll returns the same headSha with a newer updatedAt (from the approval itself)
    // while GitHub's search index still lags at REVIEW_REQUIRED
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({
          id: 712,
          number: 712,
          title: "PR with same-SHA updatedAt bump after approval",
          repoFullName: "owner/repo",
          userLogin: "otheruser",
          state: "OPEN",
          draft: false,
          enriched: true,
          nodeId: "PR_kwDO712",
          headSha: validSha,
          updatedAt: "2026-10-30T10:01:00Z",
          reviewDecision: "REVIEW_REQUIRED",
          checkStatus: "success",
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    await capturedFetchAll!();

    // The Approve button must stay hidden because headSha did not change
    expect(
      screen.queryByLabelText("Approve #712 PR with same-SHA updatedAt bump after approval"),
    ).toBeNull();
  });

  it("does not write snapshot or commit when mark-PR-ready started before logout resolves after logout", async () => {
    const user = userEvent.setup();
    let resolveMarkReady!: (val: unknown) => void;
    const graphqlMock = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveMarkReady = resolve;
        }),
    );
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlMock } as unknown as ReturnType<typeof githubService.getClient>,
    );

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({
          id: 711,
          number: 711,
          title: "Draft PR to mark ready before logout",
          repoFullName: "owner/repo",
          userLogin: "testuser",
          state: "OPEN",
          draft: true,
          enriched: true,
          nodeId: "PR_kwDO711",
          headSha: "b1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
          checkStatus: "success",
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => screen.getByText("owner/repo"));
    await user.click(screen.getByText("owner/repo"));

    const draftBtn = await waitFor(() =>
      screen.getByLabelText("Mark #711 Draft PR to mark ready before logout ready for review"),
    );
    await user.click(draftBtn);
    await user.click(draftBtn);
    await waitFor(() => expect(graphqlMock).toHaveBeenCalledOnce());

    vi.mocked(snapshotLib.writeSnapshot).mockClear();

    // Logout occurs while markPullRequestReady is in flight
    for (const cb of authClearCallbacks) cb();

    // Resolve the in-flight markPullRequestReady mutation
    resolveMarkReady({
      markPullRequestReadyForReview: {
        pullRequest: { isDraft: false },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(snapshotLib.writeSnapshot).not.toHaveBeenCalled();
  });

  it("writes a debounced snapshot for the current login after a targeted refresh from the current identity", async () => {
    render(() => <DashboardPage />);
    await waitFor(() => expect(capturedOnTargetedData).not.toBeNull());
    await waitFor(() =>
      expect(snapshotLib.writeSnapshot).toHaveBeenCalledWith(expect.anything(), "testuser", "immediate"),
    );
    vi.mocked(snapshotLib.writeSnapshot).mockClear();

    capturedOnTargetedData!(
      {
        issues: [makeIssue({ id: 713, title: "Current targeted issue", repoFullName: "owner/targeted" })],
        pullRequests: [],
        workflowRuns: [],
        errors: [],
      },
      ["owner/targeted"],
      authStore.identityEpoch(),
    );

    expect(snapshotLib.writeSnapshot).toHaveBeenCalledTimes(1);
    expect(snapshotLib.writeSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ issues: [expect.objectContaining({ id: 713 })] }),
      "testuser",
      "debounced",
    );
  });

  it("writes a debounced snapshot for the current login after a hot poll from the current identity", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({
          id: 714,
          number: 714,
          title: "Hot PR current identity",
          repoFullName: "owner/repo",
          state: "OPEN",
          enriched: true,
          nodeId: "PR_kwDO714",
          checkStatus: "running",
          reviewDecision: null,
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(capturedOnHotData).not.toBeNull());
    await waitFor(() =>
      expect(snapshotLib.writeSnapshot).toHaveBeenCalledWith(expect.anything(), "testuser", "immediate"),
    );
    vi.mocked(snapshotLib.writeSnapshot).mockClear();

    capturedOnHotData!(
      new Map([[714, {
        state: "OPEN" as const,
        checkStatus: "success" as const,
        mergeStateStatus: "CLEAN",
        reviewDecision: null,
      }]]),
      new Map(),
      0,
      authStore.identityEpoch(),
    );

    expect(snapshotLib.writeSnapshot).toHaveBeenCalledTimes(1);
    expect(snapshotLib.writeSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        pullRequests: [expect.objectContaining({ id: 714, checkStatus: "success" })],
      }),
      "testuser",
      "debounced",
    );
  });

  it("discards a hot poll whose cycle started under a previous identity epoch without mutating the store or writing a snapshot", async () => {
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [],
      pullRequests: [
        makePullRequest({
          id: 715,
          number: 715,
          title: "Hot PR stale epoch",
          repoFullName: "owner/repo",
          state: "OPEN",
          enriched: true,
          nodeId: "PR_kwDO715",
          checkStatus: "running",
          reviewDecision: null,
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => expect(capturedOnHotData).not.toBeNull());

    const user = userEvent.setup();
    await user.click(screen.getByText("Pull Requests"));
    await waitFor(() => screen.getByText("owner/repo"));
    await user.click(screen.getByText("owner/repo"));
    await waitFor(() => expect(screen.getByLabelText("Checks in progress")).toBeTruthy());

    vi.mocked(snapshotLib.writeSnapshot).mockClear();

    // Hot cycle captures the epoch, then the identity epoch advances before results arrive
    const staleCycleEpoch = authStore.identityEpoch();
    mockIdentityEpochValue++;

    capturedOnHotData!(
      new Map([[715, {
        state: "OPEN" as const,
        checkStatus: "success" as const,
        mergeStateStatus: "CLEAN",
        reviewDecision: null,
      }]]),
      new Map(),
      0,
      staleCycleEpoch,
    );

    expect(screen.getByLabelText("Checks in progress")).toBeTruthy();
    expect(screen.queryByLabelText("All checks passed")).toBeNull();
    expect(snapshotLib.writeSnapshot).not.toHaveBeenCalled();
  });

  it("writes a debounced snapshot for the current login after a successful PR approval", async () => {
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: vi.fn().mockResolvedValue(approveResponse) } as unknown as ReturnType<typeof githubService.getClient>,
    );
    const user = await renderWithPR(makeApprovablePR());

    const approveBtn = await waitFor(() => screen.getByLabelText("Approve #42 Fix race condition"));
    vi.mocked(snapshotLib.writeSnapshot).mockClear();
    await user.click(approveBtn);
    await user.click(approveBtn);

    await waitFor(() =>
      expect(snapshotLib.writeSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          pullRequests: [expect.objectContaining({ id: 42, reviewDecision: "APPROVED" })],
        }),
        "testuser",
        "debounced",
      ),
    );
  });

  it("writes a debounced snapshot for the current login after a successful mark-PR-ready", async () => {
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: vi.fn().mockResolvedValue(markReadyResponse) } as unknown as ReturnType<typeof githubService.getClient>,
    );
    const user = await renderWithPR(makeDraftPR());

    const draftBtn = await waitFor(() =>
      screen.getByLabelText("Mark #77 Ship draft feature ready for review"),
    );
    vi.mocked(snapshotLib.writeSnapshot).mockClear();
    await user.click(draftBtn);
    await user.click(draftBtn);

    await waitFor(() =>
      expect(snapshotLib.writeSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          pullRequests: [expect.objectContaining({ id: 77, draft: false })],
        }),
        "testuser",
        "debounced",
      ),
    );
  });

  it("discards an in-flight snapshot load if clearAuth() runs before loadSnapshot resolves", async () => {
    let resolveSnapshot!: (snap: import("../../src/app/lib/dashboard-snapshot").DashboardSnapshot | null) => void;
    vi.mocked(snapshotLib.loadSnapshot).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSnapshot = resolve;
        }),
    );
    vi.mocked(pollService.fetchAllData).mockImplementation(() => new Promise<DashboardData>(() => {}));

    render(() => <DashboardPage />);
    await waitFor(() => expect(snapshotLib.loadSnapshot).toHaveBeenCalledWith("testuser"));

    // Logout while loadSnapshot is still in flight
    for (const cb of authClearCallbacks) cb();

    resolveSnapshot({
      _v: 1,
      login: "testuser",
      savedAt: Date.now(),
      issues: [makeIssue({ id: 708, title: "Pre-logout cached issue", repoFullName: "owner/pre-logout" })],
      pullRequests: [],
      workflowRuns: [],
      lastRefreshedAt: new Date(),
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(screen.queryByText("owner/pre-logout")).toBeNull();
    const issuesTab = screen.getByRole("tab", { name: /^Issues/ });
    expect(issuesTab.textContent?.replace(/\D+/g, "")).toBe("0");
  });

  it("resets _fetchingDashboardBodies and _fetchingDepBodies after an in-flight fetch when same-user token rotation does not bump identityEpoch", async () => {
    const [lastRefreshAtSig, setLastRefreshAtSig] = createSignal<Date | null>(null);
    vi.mocked(pollService.createPollCoordinator).mockImplementation((_getInterval, fetchAll) => {
      const wrappedFetchAll = async () => {
        const res = await fetchAll();
        setLastRefreshAtSig(new Date());
        return res;
      };
      capturedFetchAll = wrappedFetchAll;
      void wrappedFetchAll().catch(() => {});
      return {
        isRefreshing: () => false,
        lastRefreshAt: lastRefreshAtSig,
        manualRefresh: vi.fn(),
        markExternalRefresh: vi.fn(),
        destroy: vi.fn(),
      };
    });

    let resolveDashBody1!: (val: unknown) => void;
    let resolveDepBody1!: (val: unknown) => void;
    let dashCallCount = 0;
    let depCallCount = 0;

    const client1 = {
      graphql: vi.fn().mockImplementation((query: string) => {
        if (query.includes("databaseId")) {
          depCallCount++;
          if (depCallCount === 1) {
            return new Promise((resolve) => {
              resolveDepBody1 = resolve;
            });
          }
          return Promise.resolve({
            nodes: [
              {
                id: "PR_ROTATE_2",
                databaseId: 710,
                body: "| Package | Change |\n| --- | --- |\n| pkg-b | `1.0.0` -> `1.1.0` |",
              },
            ],
            rateLimit: null,
          });
        }
        dashCallCount++;
        if (dashCallCount === 1) {
          return new Promise((resolve) => {
            resolveDashBody1 = resolve;
          });
        }
        return Promise.resolve({
          nodes: [{ id: "DASH_ROTATE_2", body: "" }],
          rateLimit: null,
        });
      }),
    };
    const client2 = { graphql: client1.graphql };
    vi.mocked(githubService.getClient).mockReturnValue(
      client1 as unknown as ReturnType<typeof githubService.getClient>,
    );

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({
          id: 709,
          number: 709,
          title: "Dependency Dashboard",
          userLogin: "renovate[bot]",
          nodeId: "DASH_ROTATE_1",
          repoFullName: "owner/repo",
          state: "OPEN",
          updatedAt: "2026-04-01T00:00:00Z",
        }),
      ],
      pullRequests: [
        makePullRequest({
          id: 709,
          nodeId: "PR_ROTATE_1",
          repoFullName: "owner/repo",
          title: "Update dependency pkg-a",
          userLogin: "dependabot[bot]",
          headRef: "dependabot/npm_and_yarn/pkg-a",
          enriched: true,
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(dashCallCount).toBe(1);
      expect(depCallCount).toBe(1);
    });

    // Simulate same-user token rotation while both body fetches are in flight:
    // getClient() swaps to client2, but identityEpoch() is NOT incremented!
    vi.mocked(githubService.getClient).mockReturnValue(
      client2 as unknown as ReturnType<typeof githubService.getClient>,
    );

    // Resolve the in-flight fetches — they bail on `getClient() !== octokit` but their
    // `finally` blocks still reset `_fetchingDashboardBodies` and `_fetchingDepBodies`
    // because `authGen === identityEpoch()`.
    resolveDashBody1({ nodes: [], rateLimit: null });
    resolveDepBody1({ nodes: [], rateLimit: null });
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Next poll cycle with new items must be able to trigger both body fetches again
    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [
        makeIssue({
          id: 710,
          number: 710,
          title: "Dependency Dashboard",
          userLogin: "renovate[bot]",
          nodeId: "DASH_ROTATE_2",
          repoFullName: "owner/repo",
          state: "OPEN",
          updatedAt: "2026-04-02T00:00:00Z",
        }),
      ],
      pullRequests: [
        makePullRequest({
          id: 710,
          nodeId: "PR_ROTATE_2",
          repoFullName: "owner/repo",
          title: "Update dependency pkg-b",
          userLogin: "dependabot[bot]",
          headRef: "dependabot/npm_and_yarn/pkg-b",
          enriched: true,
        }),
      ],
      workflowRuns: [],
      errors: [],
    });

    await capturedFetchAll!();
    await waitFor(() => {
      expect(dashCallCount).toBe(2);
      expect(depCallCount).toBe(2);
    });
  });
});

describe("DashboardPage — GitHub API outage pause & recovery", () => {
  it("skips abandonedDeps and depBodies GraphQL fetches while isGitHubApiOutage() is true and re-runs once it flips to false", async () => {
    const dashIssue = makeIssue({
      id: 801,
      number: 801,
      title: "Dependency Dashboard",
      userLogin: "renovate[bot]",
      nodeId: "DASH_OUTAGE_1",
      repoFullName: "owner/repo",
      state: "OPEN",
      updatedAt: "2026-04-01T00:00:00Z",
    });
    const depPR = makePullRequest({
      id: 802,
      nodeId: "PR_OUTAGE_1",
      repoFullName: "owner/repo",
      title: "Update dependency pkg-outage",
      userLogin: "dependabot[bot]",
      headRef: "dependabot/npm_and_yarn/pkg-outage",
      enriched: true,
    });

    const graphqlSpy = vi.fn().mockResolvedValue({
      nodes: [
        { id: "DASH_OUTAGE_1", body: "No abandoned packages" },
        { id: "PR_OUTAGE_1", databaseId: 802, body: "| Package | Change |\n| --- | --- |\n| pkg-outage | `1.0.0` -> `1.1.0` |" },
      ],
      rateLimit: null,
    });
    vi.mocked(githubService.getClient).mockReturnValue(
      { graphql: graphqlSpy } as unknown as ReturnType<typeof githubService.getClient>,
    );

    vi.mocked(pollService.fetchAllData).mockResolvedValue({
      issues: [dashIssue],
      pullRequests: [depPR],
      workflowRuns: [],
      errors: [],
    });

    const [lastRefreshSig, setLastRefreshSig] = createSignal<Date | null>(null);
    vi.mocked(pollService.createPollCoordinator).mockImplementation((_getInterval, fetchAll) => {
      capturedFetchAll = async () => {
        const res = await fetchAll();
        setLastRefreshSig(new Date());
        return res;
      };
      void capturedFetchAll().catch(() => {});
      return {
        isRefreshing: () => false,
        lastRefreshAt: lastRefreshSig,
        manualRefresh: vi.fn(),
        markExternalRefresh: vi.fn(),
        destroy: vi.fn(),
      };
    });

    // Outage active when dashboard mounts and data arrives
    setMockApiOutage(true);
    render(() => <DashboardPage />);
    await waitFor(() => expect(lastRefreshSig()).not.toBeNull());
    await new Promise((r) => setTimeout(r, 30));

    // Both abandonedDeps and depBodies must skip GraphQL calls during outage
    expect(graphqlSpy).not.toHaveBeenCalled();

    // Flip outage off -> both reactive effects automatically re-run
    setMockApiOutage(false);
    await waitFor(() => expect(graphqlSpy).toHaveBeenCalledTimes(2));
  });

  it("skips fetchOrgs on mount during API outage and clears loading via onOutagePaused when no snapshot exists", async () => {
    setMockApiOutage(true);
    configStore.updateConfig({ onboardingComplete: true });
    const apiMod = await import("../../src/app/services/api");
    const fetchOrgsSpy = vi.spyOn(apiMod, "fetchOrgs").mockResolvedValue([]);
    vi.mocked(githubService.getClient).mockReturnValue(
      { request: vi.fn(), graphql: vi.fn() } as unknown as ReturnType<typeof githubService.getClient>,
    );

    // Override createPollCoordinator to NOT run fetchAll immediately (simulating outage pause)
    vi.mocked(pollService.createPollCoordinator).mockImplementation(
      (_getInterval, _fetchAll, options?: { onOutagePaused?: () => void }) => {
        capturedOnOutagePaused = options?.onOutagePaused ?? null;
        return {
          isRefreshing: () => false,
          lastRefreshAt: () => null,
          manualRefresh: vi.fn(),
          markExternalRefresh: vi.fn(),
          destroy: vi.fn(),
        };
      },
    );

    try {
      render(() => <DashboardPage />);
      expect(fetchOrgsSpy).not.toHaveBeenCalled();
      expect(capturedOnOutagePaused).toBeTypeOf("function");

      // Before onOutagePaused: skeleton loading rows (role="status") are shown
      expect(screen.getByRole("status")).toBeDefined();

      // Invoking onOutagePaused clears loading -> empty state renders instead of skeletons
      capturedOnOutagePaused!();
      await waitFor(() => {
        expect(screen.queryByRole("status")).toBeNull();
      });
    } finally {
      fetchOrgsSpy.mockRestore();
    }
  });

  it("clears the loading skeleton via onRateLimitPaused when a GraphQL cooldown blocks the first refresh", async () => {
    let capturedOnRateLimitPaused: (() => void) | null = null;
    vi.mocked(pollService.createPollCoordinator).mockImplementation(
      (_getInterval, _fetchAll, options?: { onRateLimitPaused?: () => void }) => {
        capturedOnRateLimitPaused = options?.onRateLimitPaused ?? null;
        return {
          isRefreshing: () => false,
          lastRefreshAt: () => null,
          manualRefresh: vi.fn(),
          markExternalRefresh: vi.fn(),
          destroy: vi.fn(),
        };
      },
    );

    render(() => <DashboardPage />);
    expect(capturedOnRateLimitPaused).toBeTypeOf("function");
    expect(screen.getByRole("status")).toBeDefined();

    capturedOnRateLimitPaused!();
    await waitFor(() => {
      expect(screen.queryByRole("status")).toBeNull();
    });
  });

  it("preserves hydrated snapshot items and lastRefreshedAt when onOutagePaused() is invoked", async () => {
    setMockApiOutage(true);
    const cachedIssue = makeIssue({ id: 991, title: "Cached outage issue", state: "OPEN" });
    const cachedRefreshedAt = new Date("2026-04-01T12:00:00Z");
    vi.mocked(snapshotLib.loadSnapshot).mockResolvedValue({
      _v: 1,
      login: "testuser",
      savedAt: Date.now(),
      issues: [cachedIssue],
      pullRequests: [],
      workflowRuns: [],
      lastRefreshedAt: cachedRefreshedAt,
    });

    vi.mocked(pollService.createPollCoordinator).mockImplementation(
      (_getInterval, _fetchAll, options?: { onOutagePaused?: () => void }) => {
        capturedOnOutagePaused = options?.onOutagePaused ?? null;
        return {
          isRefreshing: () => false,
          lastRefreshAt: () => null,
          manualRefresh: vi.fn(),
          markExternalRefresh: vi.fn(),
          destroy: vi.fn(),
        };
      },
    );

    render(() => <DashboardPage />);
    await waitFor(() => {
      expect(screen.getByText("owner/repo")).toBeDefined();
      expect(screen.getByText("1 issue")).toBeDefined();
      expect(screen.queryByText("Last refreshed: Never")).toBeNull();
    });

    capturedOnOutagePaused!();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText("owner/repo")).toBeDefined();
    expect(screen.getByText("1 issue")).toBeDefined();
    expect(screen.queryByText("Last refreshed: Never")).toBeNull();
  });
});

describe("DashboardPage — PAT expiry reminder lifecycle", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 25, 23, 59, 50));
    const patExpiry = await import("../../src/app/lib/pat-expiry");
    patExpiry._resetPatExpiryState();
    localStorage.removeItem(patExpiry.PAT_EXPIRY_DISMISSED_KEY);
  });

  afterEach(async () => {
    const patExpiry = await import("../../src/app/lib/pat-expiry");
    patExpiry._resetPatExpiryState();
    localStorage.removeItem(patExpiry.PAT_EXPIRY_DISMISSED_KEY);
    vi.useRealTimers();
  });

  it("updates and dismisses 'pat-expiry' reactively when config.authMethod or config.patExpiresAt changes", () => {
    configStore.updateConfig({ authMethod: "pat", patExpiresAt: "2026-11-29" });
    render(() => <DashboardPage />);

    expect(errorsLib.pushNotification).toHaveBeenCalledWith(
      "pat-expiry",
      expect.stringContaining("within 7 days"),
      "warning",
      false,
      { label: "Update PAT in Settings", href: "/settings#data" },
    );

    vi.mocked(errorsLib.pushNotification).mockClear();
    vi.mocked(errorsLib.dismissNotificationBySource).mockClear();

    // Extending beyond 7 days dismisses the reminder
    configStore.updateConfig({ patExpiresAt: "2027-06-01" });
    expect(errorsLib.dismissNotificationBySource).toHaveBeenCalledWith("pat-expiry");

    // Moving back within 3 days pushes the 3d warning
    configStore.updateConfig({ patExpiresAt: "2026-11-28" });
    expect(errorsLib.pushNotification).toHaveBeenCalledWith(
      "pat-expiry",
      expect.stringContaining("within 3 days"),
      "warning",
      false,
      { label: "Update PAT in Settings", href: "/settings#data" },
    );

    // Switching authMethod to oauth dismisses the reminder
    vi.mocked(errorsLib.dismissNotificationBySource).mockClear();
    configStore.updateConfig({ authMethod: "oauth" });
    expect(errorsLib.dismissNotificationBySource).toHaveBeenCalledWith("pat-expiry");
  });

  it("re-evaluates automatically across local midnight and clears the timer on cleanup", () => {
    // 2026-11-25 23:59:50 -> 2026-11-29 is 4 days away (7d tier)
    configStore.updateConfig({ authMethod: "pat", patExpiresAt: "2026-11-29" });
    const { unmount } = render(() => <DashboardPage />);

    expect(errorsLib.pushNotification).toHaveBeenCalledWith(
      "pat-expiry",
      expect.stringContaining("within 7 days"),
      "warning",
      false,
      expect.any(Object),
    );

    vi.mocked(errorsLib.pushNotification).mockClear();

    // Advance across local midnight + 1s (to 2026-11-26 00:00:02) -> 3 days away (3d tier)
    vi.advanceTimersByTime(12_000);
    expect(errorsLib.pushNotification).toHaveBeenCalledWith(
      "pat-expiry",
      expect.stringContaining("within 3 days"),
      "warning",
      false,
      expect.any(Object),
    );

    // Unmounting clears the midnight timer so subsequent midnights do not re-evaluate
    unmount();
    vi.mocked(errorsLib.pushNotification).mockClear();
    vi.advanceTimersByTime(2 * 86_400_000);
    expect(errorsLib.pushNotification).not.toHaveBeenCalled();
  });
});
