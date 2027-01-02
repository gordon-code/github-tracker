import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@solidjs/testing-library";
import { makeIssue, makeWorkflowRun } from "../../helpers/index";
import { FakeLockManager } from "../../helpers/fake-locks";
import type { DashboardData } from "../../../src/app/services/poll";
import type { SyncMessage } from "../../../src/app/lib/background-poll";

// ── Test helpers ─────────────────────────────────────────────────────────────

const emptyData: DashboardData = {
  issues: [],
  pullRequests: [],
  workflowRuns: [],
  errors: [],
};

function setDocumentVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", {
    value: state,
    writable: true,
    configurable: true,
  });
}

function dispatchVisibility(state: "visible" | "hidden"): void {
  setDocumentVisibility(state);
  document.dispatchEvent(new Event("visibilitychange"));
}

async function flushAsync(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

interface NotificationRecord {
  title: string;
  body?: string;
  tag?: string;
}

interface SimulatedTab {
  DashboardPage: typeof import("../../../src/app/components/dashboard/DashboardPage").default;
  bgPoll: typeof import("../../../src/app/lib/background-poll");
  notifications: typeof import("../../../src/app/lib/notifications");
  snapshot: typeof import("../../../src/app/lib/dashboard-snapshot");
  authClearCallbacks: Array<() => void>;
  setUser: (u: { login: string; avatar_url: string; name: string | null } | null) => void;
  setFetchResult: (data: DashboardData) => void;
  setFetchImplementation: (fn: (force?: boolean) => Promise<DashboardData>) => void;
  getFetchCount: () => number;
  resetFetchCount: () => void;
  triggerPoll: (force?: boolean) => Promise<void>;
  setNotificationsEnabled: (enabled: boolean) => void;
  setRefreshInterval: (sec: number) => void;
  setBgInterval: (sec: number) => void;
  mount: () => { unmount: () => void; container: HTMLElement };
  triggerClearAuth: () => void;
  capturedOnPollComplete: (() => ((data: DashboardData) => void) | undefined);
  capturedShouldSkipCatchUp: (() => (() => boolean) | undefined);
  capturedShouldPauseWhenHidden: (() => (() => boolean) | undefined);
  capturedOnTargetedData: (() => ((data: DashboardData, affectedRepos: string[], epoch: number) => void) | undefined);
  getCurrentEpoch: () => number;
  markExternalRefreshSpy: ReturnType<typeof vi.fn>;
  coordinatorDestroySpy: ReturnType<typeof vi.fn>;
  eventsDestroySpy: ReturnType<typeof vi.fn>;
  hotDestroySpy: ReturnType<typeof vi.fn>;
}

describe("DashboardPage multi-tab background polling integration", () => {
  let fakeLocks: FakeLockManager;
  let notificationsFired: NotificationRecord[];
  let originalLocks: PropertyDescriptor | undefined;
  let originalNotification: PropertyDescriptor | undefined;
  let originalVisibility: PropertyDescriptor | undefined;
  let originalLocation: PropertyDescriptor | undefined;
  let cleanups: Array<() => void>;
  let tabs: SimulatedTab[];

  beforeEach(() => {
    fakeLocks = new FakeLockManager();
    notificationsFired = [];
    cleanups = [];
    tabs = [];

    originalLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
    Object.defineProperty(navigator, "locks", {
      value: fakeLocks,
      configurable: true,
      writable: true,
    });

    originalNotification = Object.getOwnPropertyDescriptor(globalThis, "Notification");
    class MockNotification {
      static permission: NotificationPermission = "granted";
      static requestPermission = vi.fn().mockResolvedValue("granted");
      onclick: (() => void) | null = null;
      constructor(title: string, options?: NotificationOptions) {
        notificationsFired.push({ title, body: options?.body, tag: options?.tag });
      }
    }
    Object.defineProperty(globalThis, "Notification", {
      value: MockNotification,
      configurable: true,
      writable: true,
    });

    originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    setDocumentVisibility("visible");

    originalLocation = Object.getOwnPropertyDescriptor(window, "location");
    Object.defineProperty(window, "location", {
      value: { replace: vi.fn(), href: "" },
      configurable: true,
      writable: true,
    });

    localStorage.clear();
  });

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) {
      cleanup();
    }
    for (const tab of tabs.splice(0)) {
      tab.bgPoll._resetBackgroundPollForTests();
      tab.notifications._resetNotificationState();
    }
    fakeLocks.reset();

    if (originalLocks) Object.defineProperty(navigator, "locks", originalLocks);
    else delete (navigator as unknown as { locks?: unknown }).locks;

    if (originalNotification) Object.defineProperty(globalThis, "Notification", originalNotification);
    else delete (globalThis as unknown as { Notification?: unknown }).Notification;

    if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility);
    else setDocumentVisibility("visible");

    if (originalLocation) Object.defineProperty(window, "location", originalLocation);

    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function createTab(login = "alice", closedIssueId?: number, lookup?: ReturnType<typeof vi.fn>): Promise<SimulatedTab> {
    vi.resetModules();

    let currentUser: { login: string; avatar_url: string; name: string | null } | null = {
      login,
      avatar_url: "",
      name: login,
    };
    let currentEpoch = 0;
    let nextData: DashboardData = emptyData;
    let customFetchImpl: ((force?: boolean) => Promise<DashboardData>) | null = null;
    let fetchCount = 0;
    let activeFetchAll: ((force?: boolean) => Promise<DashboardData>) | null = null;
    let activeOnPollComplete: ((data: DashboardData) => void) | undefined;
    let activeShouldSkipCatchUp: (() => boolean) | undefined;
    let activeShouldPauseWhenHidden: (() => boolean) | undefined;
    let activeOnTargetedData: ((data: DashboardData, affectedRepos: string[], epoch: number) => void) | undefined;
    const markExternalRefreshSpy = vi.fn();
    const coordinatorDestroySpy = vi.fn();
    const eventsDestroySpy = vi.fn();
    const hotDestroySpy = vi.fn();
    const authClearCallbacks: Array<() => void> = [];

    const mockConfig = {
      selectedRepos: [{ owner: "org", name: "repo", fullName: "org/repo" }],
      upstreamRepos: [],
      monitoredRepos: [],
      selectedOrgs: ["org"],
      trackedUsers: [],
      customTabs: [],
      maxWorkflowsPerRepo: 5,
      maxRunsPerWorkflow: 3,
      refreshInterval: 300,
      backgroundRefreshInterval: 300,
      hotPollInterval: 0,
      rememberLastTab: false,
      defaultTab: "issues",
      enableActions: true,
      enableTracking: false,
      onboardingComplete: true,
      mcpRelayEnabled: false,
      authMethod: "oauth" as const,
      patExpiresAt: null as string | null,
      dependencies: { enabled: false, excludedOrgs: [], excludedRepos: [] },
      jira: { enabled: false, authMethod: "oauth", siteUrl: "", customFields: [], customScopes: [], issueKeyDetection: false },
      notifications: {
        enabled: true,
        issues: true,
        pullRequests: true,
        workflowRuns: true,
      },
    };

    vi.doMock("@solidjs/router", () => ({
      useNavigate: () => vi.fn(),
    }));

    vi.doMock("../../../src/app/stores/auth", () => ({
      clearAuth: vi.fn(),
      expireToken: vi.fn(),
      token: () => "fake-token",
      user: () => currentUser,
      isAuthenticated: () => currentUser !== null,
      onAuthCleared: (cb: () => void) => {
        authClearCallbacks.push(cb);
      },
      clearAuthOutageSuspension: vi.fn(),
      DASHBOARD_STORAGE_KEY: "github-tracker:dashboard",
      DEP_META_STORAGE_KEY: "github-tracker:dep-meta",
      jiraAuth: () => null,
      isJiraAuthenticated: () => false,
      setJiraAuth: vi.fn(),
      clearJiraAuth: vi.fn(),
      ensureJiraTokenValid: vi.fn().mockResolvedValue(false),
      identityEpoch: () => currentEpoch,
    }));

    vi.doMock("../../../src/app/stores/config", () => ({
      config: mockConfig,
      setConfig: vi.fn(),
      getCustomTab: vi.fn(() => undefined),
      isBuiltinTab: vi.fn((tab: string) =>
        ["issues", "pullRequests", "actions", "tracked", "jiraAssigned", "dependencies"].includes(tab),
      ),
      isActionsBasedTab: vi.fn((tab: string) => tab === "actions"),
      isTabUnscoped: vi.fn(() => false),
      updateJiraConfig: vi.fn(),
    }));

    const client = closedIssueId === undefined ? null : {
      graphql: lookup ?? vi.fn().mockResolvedValue({ r0: { item: { databaseId: closedIssueId, state: "CLOSED" } } }),
    };
    vi.doMock("../../../src/app/services/github", () => ({
      getCoreRateLimit: () => null,
      getGraphqlRateLimit: () => null,
      getClient: () => client,
      fetchRateLimitDetails: vi.fn().mockResolvedValue(null),
      updateGraphqlRateLimit: vi.fn(),
      onApiRequest: vi.fn(),
      initClientWatcher: vi.fn(),
    }));

    vi.doMock("../../../src/app/services/github-status", () => ({
      getGitHubStatus: () => null,
      isGitHubApiOutage: () => false,
      fetchGitHubStatus: vi.fn().mockResolvedValue(undefined),
    }));

    vi.doMock("../../../src/app/services/api", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../../src/app/services/api")>();
      return {
        ...actual,
        fetchOrgs: vi.fn().mockResolvedValue([]),
        fetchIssuesAndPullRequests: vi.fn().mockResolvedValue({ issues: [], pullRequests: [], errors: [] }),
        fetchWorkflowRuns: vi.fn().mockResolvedValue({ workflowRuns: [], errors: [] }),
        fetchHotPRStatus: vi.fn().mockResolvedValue({ results: new Map(), hadErrors: false, hadNonRateLimitErrors: false }),
      };
    });

    // Its merge queue requests would add to the GraphQL calls counted here.
    vi.doMock("../../../src/app/lib/merge-queue-controller", () => ({
      createMergeQueueController: () => ({ onFullRefresh: vi.fn(), destroy: vi.fn() }),
    }));

    vi.doMock("../../../src/app/services/events", () => ({
      fetchUserEvents: vi.fn().mockResolvedValue({ events: [], changed: false }),
      parseRepoEvents: vi.fn(() => new Map()),
      resetEventsState: vi.fn(),
    }));

    vi.doMock("../../../src/app/lib/emoji", () => ({
      loadEmojiMap: vi.fn().mockResolvedValue(new Map()),
      getEmojiMap: () => new Map(),
      renderEmojis: (s: string) => s,
    }));

    vi.doMock("../../../src/app/lib/sentry-facade", () => ({
      captureException: vi.fn(),
      reportBoundaryError: vi.fn(),
      installEarlyErrorCapture: vi.fn(),
      startSentryLoad: vi.fn(),
    }));

    vi.doMock("../../../src/app/lib/version", () => ({
      schemaStale: () => false,
      checkForUpdate: vi.fn().mockResolvedValue(undefined),
      displayVersion: () => "test",
      updateAvailable: () => null,
      dismissUpdate: vi.fn(),
      reloadForUpdate: vi.fn(),
      pendingUpdateChangelog: () => null,
    }));

    vi.doMock("../../../src/app/services/poll", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../../src/app/services/poll")>();
      return {
        ...actual,
        fetchAllData: vi.fn(async (_onLight?: unknown, force?: boolean) => {
          fetchCount++;
          if (customFetchImpl) {
            return customFetchImpl(force);
          }
          return nextData;
        }),
        createPollCoordinator: vi.fn(
          (
            _getInterval: () => number,
            fetchAll: (force?: boolean) => Promise<DashboardData>,
            opts?: { onPollComplete?: (data: DashboardData) => void; shouldSkipCatchUp?: () => boolean },
          ) => {
            activeFetchAll = fetchAll;
            activeOnPollComplete = opts?.onPollComplete;
            activeShouldSkipCatchUp = opts?.shouldSkipCatchUp;
            return {
              isRefreshing: () => false,
              lastRefreshAt: () => null,
              manualRefresh: () => {
                void fetchAll(true);
              },
              markExternalRefresh: markExternalRefreshSpy,
              destroy: coordinatorDestroySpy,
            };
          },
        ),
        createEventsPollCoordinator: vi.fn(
          (
            _getUsername: () => string,
            _getTrackedRepoNames: () => Set<string>,
            _isFullRefreshing: () => boolean,
            onTargetedData: (data: DashboardData, affectedRepos: string[], epoch: number) => void,
            opts?: { shouldPauseWhenHidden?: () => boolean },
          ) => {
            activeOnTargetedData = onTargetedData;
            activeShouldPauseWhenHidden = opts?.shouldPauseWhenHidden;
            return { destroy: eventsDestroySpy };
          },
        ),
        createHotPollCoordinator: vi.fn(() => ({ destroy: hotDestroySpy })),
      };
    });

    const [dashboardMod, bgPoll, notifications, snapshot] = await Promise.all([
      import("../../../src/app/components/dashboard/DashboardPage"),
      import("../../../src/app/lib/background-poll"),
      import("../../../src/app/lib/notifications"),
      import("../../../src/app/lib/dashboard-snapshot"),
    ]);

    const tab: SimulatedTab = {
      DashboardPage: dashboardMod.default,
      bgPoll,
      notifications,
      snapshot,
      authClearCallbacks,
      setUser: (u) => {
        currentUser = u;
      },
      setFetchResult: (data) => {
        customFetchImpl = null;
        nextData = data;
      },
      setFetchImplementation: (fn) => {
        customFetchImpl = fn;
      },
      getFetchCount: () => fetchCount,
      resetFetchCount: () => {
        fetchCount = 0;
      },
      triggerPoll: async (force = false) => {
        if (!activeFetchAll) throw new Error("Coordinator not mounted");
        const data = await activeFetchAll(force);
        const newItems = notifications.detectNewItems(data);
        notifications.dispatchNotifications(newItems, mockConfig as never);
        activeOnPollComplete?.(data);
        await flushAsync();
      },
      setNotificationsEnabled: (enabled) => {
        mockConfig.notifications.enabled = enabled;
      },
      setRefreshInterval: (sec) => {
        mockConfig.refreshInterval = sec;
      },
      setBgInterval: (sec) => {
        mockConfig.backgroundRefreshInterval = sec;
      },
      mount: () => {
        const result = render(() => dashboardMod.default());
        const unmount = () => {
          result.unmount();
        };
        cleanups.push(unmount);
        return { unmount, container: result.container };
      },
      triggerClearAuth: () => {
        currentUser = null;
        currentEpoch++;
        for (const cb of authClearCallbacks) {
          cb();
        }
      },
      capturedOnPollComplete: () => activeOnPollComplete,
      capturedShouldSkipCatchUp: () => activeShouldSkipCatchUp,
      capturedShouldPauseWhenHidden: () => activeShouldPauseWhenHidden,
      capturedOnTargetedData: () => activeOnTargetedData,
      getCurrentEpoch: () => currentEpoch,
      markExternalRefreshSpy,
      coordinatorDestroySpy,
      eventsDestroySpy,
      hotDestroySpy,
    };

    tabs.push(tab);
    return tab;
  }

  it("1. both tabs hidden -> only the leader fires OS notifications", async () => {
    setDocumentVisibility("hidden");
    const tabA = await createTab("alice");
    const tabB = await createTab("alice");

    tabA.mount();
    tabB.mount();
    await flushAsync();

    expect(tabA.bgPoll.isLeader()).toBe(true);
    expect(tabB.bgPoll.isLeader()).toBe(false);

    // Seed both tabs with baseline data
    const baseline: DashboardData = {
      issues: [makeIssue({ id: 1, title: "Existing issue" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    };
    tabA.setFetchResult(baseline);
    tabB.setFetchResult(baseline);
    await tabA.triggerPoll();
    await tabB.triggerPoll();
    expect(notificationsFired).toHaveLength(0);

    // New issue arrives; both hidden -> only leader notifies
    const withNew: DashboardData = {
      issues: [makeIssue({ id: 1, title: "Existing issue" }), makeIssue({ id: 2, title: "New issue" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    };
    tabB.setFetchResult(withNew);
    await tabB.triggerPoll();
    expect(notificationsFired).toHaveLength(0);

    // Deliver a fresh item directly to leader with a distinct id so seen broadcast from B wasn't involved
    tabA.setFetchResult({
      issues: [
        makeIssue({ id: 1, title: "Existing issue" }),
        makeIssue({ id: 3, title: "Leader detected issue" }),
      ],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await tabA.triggerPoll();
    expect(notificationsFired).toHaveLength(1);
    expect(notificationsFired[0].title).toContain("Leader detected issue");
  });

  it("2. visible follower notifies, broadcasts seen, and hidden leader does not re-notify", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice");
    const follower = await createTab("alice");

    leader.mount();
    follower.mount();
    await flushAsync();
    expect(leader.bgPoll.isLeader()).toBe(true);
    expect(follower.bgPoll.isLeader()).toBe(false);

    const baseline: DashboardData = {
      issues: [makeIssue({ id: 10, title: "Initial" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    };
    leader.setFetchResult(baseline);
    follower.setFetchResult(baseline);
    await leader.triggerPoll();
    await follower.triggerPoll();

    // Follower is visible when it detects issue 11 -> notifies and broadcasts seen
    setDocumentVisibility("visible");
    const withNew: DashboardData = {
      issues: [makeIssue({ id: 10, title: "Initial" }), makeIssue({ id: 11, title: "Shared new issue" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    };
    follower.setFetchResult(withNew);
    await follower.triggerPoll();
    await flushAsync();

    expect(notificationsFired).toHaveLength(1);
    expect(notificationsFired[0].title).toContain("Shared new issue");

    // Leader is hidden and polls the same issue 11 -> suppressed via seen broadcast
    setDocumentVisibility("hidden");
    leader.setFetchResult(withNew);
    await leader.triggerPoll();
    expect(notificationsFired).toHaveLength(1);
  });

  it("3. leader navigating to Settings (unmount) releases lock so second tab becomes leader and notifies", async () => {
    setDocumentVisibility("hidden");
    const tabA = await createTab("alice");
    const tabB = await createTab("alice");

    const { unmount: unmountA } = tabA.mount();
    tabB.mount();
    await flushAsync();
    expect(tabA.bgPoll.isLeader()).toBe(true);
    expect(tabB.bgPoll.isLeader()).toBe(false);

    // Seed tab B
    tabB.setFetchResult({
      issues: [makeIssue({ id: 1, title: "Old" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await tabB.triggerPoll();

    // Tab A navigates to Settings (DashboardPage unmounts)
    unmountA();
    await flushAsync();

    expect(tabA.bgPoll.isLeader()).toBe(false);
    expect(tabB.bgPoll.isLeader()).toBe(true);

    // Tab B now notifies even while hidden
    tabB.setFetchResult({
      issues: [makeIssue({ id: 1, title: "Old" }), makeIssue({ id: 2, title: "After handover" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await tabB.triggerPoll();
    expect(notificationsFired).toHaveLength(1);
    expect(notificationsFired[0].title).toContain("After handover");
  });

  it("4. leader closes -> new leader skips items old leader already announced via seen, notifies genuinely new items", async () => {
    setDocumentVisibility("hidden");
    const oldLeader = await createTab("alice");
    const newLeader = await createTab("alice");

    const { unmount: unmountOld } = oldLeader.mount();
    newLeader.mount();
    await flushAsync();
    expect(oldLeader.bgPoll.isLeader()).toBe(true);

    // Baseline seed on both
    const base: DashboardData = {
      issues: [makeIssue({ id: 1, title: "Seed" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    };
    oldLeader.setFetchResult(base);
    newLeader.setFetchResult(base);
    await oldLeader.triggerPoll();
    await newLeader.triggerPoll();

    // Old leader detects and announces issue 2 (broadcasts seen)
    oldLeader.setFetchResult({
      issues: [makeIssue({ id: 1, title: "Seed" }), makeIssue({ id: 2, title: "Already announced" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await oldLeader.triggerPoll();
    await flushAsync();
    expect(notificationsFired).toHaveLength(1);
    expect(notificationsFired[0].title).toContain("Already announced");

    // Old leader closes -> new leader takes over
    unmountOld();
    await flushAsync();
    expect(newLeader.bgPoll.isLeader()).toBe(true);

    // New leader's first poll sees issue 2 (already seen) and issue 3 (genuinely new)
    newLeader.setFetchResult({
      issues: [
        makeIssue({ id: 1, title: "Seed" }),
        makeIssue({ id: 2, title: "Already announced" }),
        makeIssue({ id: 3, title: "Brand new" }),
      ],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await newLeader.triggerPoll();
    expect(notificationsFired).toHaveLength(2);
    expect(notificationsFired[1].title).toContain("Brand new");
  });

  it("5. single tab Dashboard -> Settings -> Dashboard notifies new item and still handles seen after remount", async () => {
    setDocumentVisibility("visible");
    const tab = await createTab("alice");
    const otherTab = await createTab("alice");
    otherTab.mount();
    await flushAsync();

    const { unmount: unmount1 } = tab.mount();
    await flushAsync();

    // Initial poll seeds issue 1
    tab.setFetchResult({
      issues: [makeIssue({ id: 1, title: "Initial" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await tab.triggerPoll();
    expect(notificationsFired).toHaveLength(0);

    // Navigate to Settings (unmount) and back to Dashboard (remount)
    unmount1();
    await flushAsync();

    // Seen message arrives while unmounted / before next poll for issue 50
    otherTab.bgPoll.broadcast({
      type: "seen",
      login: "alice",
      issueIds: [50],
      prIds: [],
      runIds: [],
    });
    await flushAsync();

    tab.mount();
    await flushAsync();

    // Poll returns issue 1 (seen), issue 50 (seen via broadcast while on Settings!), and issue 99 (new)
    tab.setFetchResult({
      issues: [
        makeIssue({ id: 1, title: "Initial" }),
        makeIssue({ id: 50, title: "Suppressed after Settings" }),
        makeIssue({ id: 99, title: "Created while on Settings" }),
      ],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await tab.triggerPoll();

    expect(notificationsFired).toHaveLength(1);
    expect(notificationsFired[0].title).toContain("Created while on Settings");
  });

  it("6. follower becoming visible after refreshed applies snapshot, updates shouldSkipCatchUp (false -> true -> false), and calls markExternalRefresh", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice");
    const follower = await createTab("alice");

    leader.mount();
    const { container: followerContainer } = follower.mount();
    await flushAsync();
    expect(leader.bgPoll.isLeader()).toBe(true);
    expect(follower.bgPoll.isLeader()).toBe(false);

    // Commit initial data on follower so realDataCommitted is true before leader refreshes
    follower.setFetchResult({
      issues: [makeIssue({ id: 100, title: "Follower Old Issue", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await follower.triggerPoll();
    await follower.snapshot.flushSnapshot();

    // Before leader broadcasts refreshed, shouldSkipCatchUp returns false
    expect(follower.capturedShouldSkipCatchUp()?.()).toBe(false);

    // Leader completes a poll with a new issue and writes snapshot -> broadcasts refreshed
    const freshIssue = makeIssue({ id: 777, title: "Leader Snapshot Issue", repoFullName: "org/repo" });
    leader.setFetchResult({
      issues: [freshIssue],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await leader.triggerPoll();
    await leader.snapshot.flushSnapshot();
    await vi.waitFor(() => {
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);
    });

    const loadSpy = vi.spyOn(follower.snapshot, "loadSnapshot");

    // Follower becomes visible -> applies snapshot, calls markExternalRefresh, clears skip flag
    dispatchVisibility("visible");
    await vi.waitFor(() => {
      expect(loadSpy).toHaveBeenCalledWith("alice");
      expect(follower.markExternalRefreshSpy).toHaveBeenCalledTimes(1);
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(false);
    });
    expect(follower.markExternalRefreshSpy.mock.calls[0]?.[0]).toBeInstanceOf(Date);

    // Expand the collapsed repo group in follower's DOM and verify the new issue replaced the old one
    const expandBtn = Array.from(followerContainer.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("org/repo"),
    );
    expandBtn?.click();
    await vi.waitFor(() => {
      expect(followerContainer.textContent).toContain("Leader Snapshot Issue");
    });
    expect(followerContainer.textContent).not.toContain("Follower Old Issue");
  });

  it("6b. second hide/show cycle without a new refreshed broadcast does not re-apply snapshot", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice");
    const follower = await createTab("alice");

    leader.mount();
    follower.mount();
    await flushAsync();

    leader.setFetchResult({
      issues: [makeIssue({ id: 888, title: "Leader Once Issue", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await leader.triggerPoll();
    await leader.snapshot.flushSnapshot();
    await vi.waitFor(() => {
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);
    });

    const loadSpy = vi.spyOn(follower.snapshot, "loadSnapshot");

    // First visibility cycle applies the snapshot
    dispatchVisibility("visible");
    await vi.waitFor(() => {
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(false);
    });

    // Second hide/show cycle without a new refreshed broadcast does NOT re-apply
    loadSpy.mockClear();
    dispatchVisibility("hidden");
    await flushAsync();
    dispatchVisibility("visible");
    await flushAsync();
    expect(loadSpy).not.toHaveBeenCalled();
  });

  it("7. logout in one tab releases lock, broadcasts cleared, and clears other tab store and snapshot", async () => {
    setDocumentVisibility("hidden");
    const tabA = await createTab("alice");
    const tabB = await createTab("alice");

    tabA.mount();
    const { container: containerB } = tabB.mount();
    await flushAsync();
    expect(tabA.bgPoll.isLeader()).toBe(true);

    // Seed snapshot via tabA poll and populate tabB's dashboard store
    const secretIssue = makeIssue({ id: 55, title: "Secret Issue", repoFullName: "org/repo" });
    tabA.setFetchResult({
      issues: [secretIssue],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await tabA.triggerPoll();
    await tabA.snapshot.flushSnapshot();
    tabB.setFetchResult({
      issues: [secretIssue],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await tabB.triggerPoll();
    await tabB.snapshot.flushSnapshot();
    await flushAsync();

    // Expand repo group on tabB and confirm issue is rendered before logout
    const expandBtnB = Array.from(containerB.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("org/repo"),
    );
    expandBtnB?.click();
    await vi.waitFor(() => {
      expect(containerB.textContent).toContain("Secret Issue");
    });

    const clearSnapshotSpy = vi.spyOn(tabB.snapshot, "clearSnapshotIfLogin");

    const receivedAtB: SyncMessage[] = [];
    tabB.bgPoll.onMessage((m) => receivedAtB.push(m));

    // Tab A logs out
    tabA.triggerClearAuth();
    await vi.waitFor(() => {
      expect(receivedAtB).toContainEqual({ type: "cleared", prevLogin: "alice" });
      expect(clearSnapshotSpy).toHaveBeenCalledWith("alice");
    });

    expect(tabA.bgPoll.isLeader()).toBe(false);
    expect(tabB.bgPoll.isLeader()).toBe(false);
    expect(containerB.textContent).not.toContain("Secret Issue");
  });

  it("ADV-2: cross-tab cleared destroys peer tab active coordinators", async () => {
    setDocumentVisibility("visible");
    const tabA = await createTab("alice");
    const tabB = await createTab("alice");

    tabA.mount();
    tabB.mount();
    await flushAsync();

    expect(tabB.coordinatorDestroySpy).not.toHaveBeenCalled();
    expect(tabB.eventsDestroySpy).not.toHaveBeenCalled();
    expect(tabB.hotDestroySpy).not.toHaveBeenCalled();

    tabA.triggerClearAuth();
    await vi.waitFor(() => {
      expect(tabB.coordinatorDestroySpy).toHaveBeenCalledTimes(1);
      expect(tabB.eventsDestroySpy).toHaveBeenCalledTimes(1);
      expect(tabB.hotDestroySpy).toHaveBeenCalledTimes(1);
    });
  });

  it("8. foreign-login messages (seen, refreshed, cleared) are ignored", async () => {
    setDocumentVisibility("visible");
    const aliceTab = await createTab("alice");
    const bobTab = await createTab("bob");

    aliceTab.mount();
    bobTab.mount();
    await flushAsync();

    const receivedAtAlice: SyncMessage[] = [];
    aliceTab.bgPoll.onMessage((m) => receivedAtAlice.push(m));
    const clearSnapshotSpy = vi.spyOn(aliceTab.snapshot, "clearSnapshotIfLogin");

    // Baseline seed on Alice
    aliceTab.setFetchResult({
      issues: [makeIssue({ id: 1, title: "Base" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await aliceTab.triggerPoll();

    // Bob broadcasts seen (for issue 42), refreshed, and cleared
    bobTab.bgPoll.broadcast({ type: "seen", login: "bob", issueIds: [42], prIds: [], runIds: [] });
    bobTab.bgPoll.broadcast({ type: "refreshed", login: "bob", at: Date.now() });
    bobTab.bgPoll.broadcast({ type: "cleared", prevLogin: "bob" });
    await flushAsync();

    expect(receivedAtAlice).toHaveLength(0);
    expect(clearSnapshotSpy).not.toHaveBeenCalled();

    // Issue 42 is NOT suppressed by Bob's seen message
    aliceTab.setFetchResult({
      issues: [makeIssue({ id: 1, title: "Base" }), makeIssue({ id: 42, title: "Alice Issue 42" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await aliceTab.triggerPoll();
    expect(notificationsFired).toHaveLength(1);
    expect(notificationsFired[0].title).toContain("Alice Issue 42");
  });

  it("PLAN-001 / STRUCT-C04: shouldPauseWhenHidden reflects leader, hasFetchedFresh, notifications.enabled, and refreshInterval", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice");
    const follower = await createTab("alice");

    leader.mount();
    follower.mount();
    await flushAsync();
    expect(leader.bgPoll.isLeader()).toBe(true);
    expect(follower.bgPoll.isLeader()).toBe(false);

    const leaderShouldPause = leader.capturedShouldPauseWhenHidden();
    const followerShouldPause = follower.capturedShouldPauseWhenHidden();
    expect(leaderShouldPause).toBeDefined();
    expect(followerShouldPause).toBeDefined();

    // Before hasFetchedFresh() is true, even the leader pauses events polling when hidden
    expect(leaderShouldPause!()).toBe(true);
    expect(followerShouldPause!()).toBe(true);

    // Complete a poll on both tabs so hasFetchedFresh() becomes true
    await leader.triggerPoll();
    await follower.triggerPoll();

    // On hidden leader with notifications enabled and refreshInterval > 0, does NOT pause
    expect(leaderShouldPause!()).toBe(false);

    // On follower tab, always pauses even when fresh + enabled + interval > 0
    expect(followerShouldPause!()).toBe(true);

    // When refreshInterval === 0, pauses even on leader
    leader.setRefreshInterval(0);
    expect(leaderShouldPause!()).toBe(true);
    leader.setRefreshInterval(300);
    expect(leaderShouldPause!()).toBe(false);

    // When notifications.enabled === false, pauses even on leader
    leader.setNotificationsEnabled(false);
    expect(leaderShouldPause!()).toBe(true);
    leader.setNotificationsEnabled(true);
    expect(leaderShouldPause!()).toBe(false);
  });

  it("STRUCT-I01 / QA-002: promoted leader clears remote refresh skip flag", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice");
    const follower = await createTab("alice");

    const { unmount: unmountLeader } = leader.mount();
    follower.mount();
    await flushAsync();
    expect(leader.bgPoll.isLeader()).toBe(true);
    expect(follower.bgPoll.isLeader()).toBe(false);

    // Leader completes a poll -> writes snapshot -> broadcasts refreshed
    leader.setFetchResult({
      issues: [makeIssue({ id: 301, title: "Leader Fresh", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await leader.triggerPoll();
    await leader.snapshot.flushSnapshot();
    await vi.waitFor(() => {
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);
    });

    // Leader unmounts -> follower promoted to leader -> shouldSkipCatchUp() becomes false
    unmountLeader();
    await flushAsync();
    expect(follower.bgPoll.isLeader()).toBe(true);
    expect(follower.capturedShouldSkipCatchUp()?.()).toBe(false);
  });

  it("SEC-004: future-dated refreshed at is clamped to Date.now() so it does not permanently suppress catch-up", async () => {
    setDocumentVisibility("hidden");
    const baseNow = Date.now();
    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    const leader = await createTab("alice");
    const follower = await createTab("alice");

    leader.mount();
    follower.mount();
    await flushAsync();
    expect(leader.bgPoll.isLeader()).toBe(true);
    expect(follower.bgPoll.isLeader()).toBe(false);

    const oneHourInFuture = baseNow + 60 * 60_000;
    leader.bgPoll.broadcast({ type: "refreshed", login: "alice", at: oneHourInFuture });
    await vi.waitFor(() => {
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);
    });

    // Advance just past 2 * backgroundRefreshInterval (600s); clamping means catch-up is no longer suppressed
    dateNowSpy.mockReturnValue(baseNow + 2 * 300_000 + 1_000);
    expect(follower.capturedShouldSkipCatchUp()?.()).toBe(false);
  });

  it("STRUCT-I02: hidden-mounted follower adopting leader snapshot marks notifications initialized so next poll notifies genuinely new items", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice");
    const follower = await createTab("alice");

    leader.mount();
    follower.mount();
    await flushAsync();
    expect(leader.bgPoll.isLeader()).toBe(true);
    expect(follower.bgPoll.isLeader()).toBe(false);
    expect(follower.notifications.isNotificationsInitialized()).toBe(false);

    // Leader fetches baseline issue 10 and broadcasts refreshed
    const snapshotIssue = makeIssue({ id: 10, title: "Snapshot Issue", repoFullName: "org/repo" });
    leader.setFetchResult({
      issues: [snapshotIssue],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await leader.triggerPoll();
    await leader.snapshot.flushSnapshot();
    await vi.waitFor(() => {
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);
    });

    // Follower becomes visible -> adopts snapshot -> initialized flips to true
    dispatchVisibility("visible");
    await vi.waitFor(() => {
      expect(follower.notifications.isNotificationsInitialized()).toBe(true);
    });

    // Follower's next poll sees snapshot issue 10 (skipped) and issue 20 (notified immediately!)
    follower.setFetchResult({
      issues: [
        snapshotIssue,
        makeIssue({ id: 20, title: "Post-Snapshot New Issue", repoFullName: "org/repo" }),
      ],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await follower.triggerPoll();

    expect(notificationsFired).toHaveLength(1);
    expect(notificationsFired[0].title).toContain("Post-Snapshot New Issue");
  });

  it("STRUCT-C02 / QA-003: in-flight pollFetch after receiving cross-tab cleared does not repopulate store or re-write snapshot", async () => {
    setDocumentVisibility("visible");
    const tabA = await createTab("alice");
    const tabB = await createTab("alice");

    tabA.mount();
    const { container: containerB } = tabB.mount();
    await flushAsync();

    let resolveFetch!: (data: DashboardData) => void;
    tabB.setFetchImplementation(
      () => new Promise<DashboardData>((resolve) => {
        resolveFetch = resolve;
      }),
    );

    const writeSnapshotSpy = vi.spyOn(tabB.snapshot, "writeSnapshot");
    const clearSnapshotSpy = vi.spyOn(tabB.snapshot, "clearSnapshotIfLogin");
    const pendingPoll = tabB.triggerPoll();
    await flushAsync();

    // Cross-tab logout arrives while tabB's fetchAllData is still in flight
    tabA.triggerClearAuth();
    await vi.waitFor(() => {
      expect(clearSnapshotSpy).toHaveBeenCalledWith("alice");
    });

    // Now the stale in-flight fetch resolves with user data
    resolveFetch({
      issues: [makeIssue({ id: 999, title: "Stale Post-Clear Issue", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });

    await expect(pendingPoll).rejects.toThrow(/Stale identity/i);
    await tabB.snapshot.flushSnapshot();
    await flushAsync();

    expect(writeSnapshotSpy).not.toHaveBeenCalled();
    expect(await tabB.snapshot.loadSnapshot("alice")).toBeNull();
    expect(containerB.textContent).not.toContain("Stale Post-Clear Issue");
  });

  it("handleTargetedData skips notifications and seen broadcast before initial seed/fetch", async () => {
    setDocumentVisibility("visible");
    const tab = await createTab("alice");
    const observer = await createTab("alice");
    tab.mount();
    observer.mount();
    await flushAsync();

    const seenMessages: SyncMessage[] = [];
    observer.bgPoll.onMessage((m) => {
      if (m.type === "seen") seenMessages.push(m);
    });

    expect(tab.notifications.isNotificationsInitialized()).toBe(false);
    const onTargetedData = tab.capturedOnTargetedData();
    expect(onTargetedData).toBeDefined();

    onTargetedData!(
      {
        issues: [makeIssue({ id: 501, title: "Unseeded Targeted Issue", repoFullName: "org/repo" })],
        pullRequests: [],
        workflowRuns: [],
        errors: [],
      },
      ["org/repo"],
      tab.getCurrentEpoch(),
    );
    await flushAsync();

    expect(notificationsFired).toHaveLength(0);
    expect(seenMessages).toHaveLength(0);
  });

  it("handleTargetedData notifies and broadcasts seen when notifications are initialized via follower snapshot", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice");
    const follower = await createTab("alice");
    leader.mount();
    follower.mount();
    await flushAsync();

    const seenMessages: SyncMessage[] = [];
    leader.bgPoll.onMessage((m) => {
      if (m.type === "seen") seenMessages.push(m);
    });

    const baselineIssue = makeIssue({ id: 601, title: "Baseline Snapshot", repoFullName: "org/repo" });
    leader.setFetchResult({
      issues: [baselineIssue],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await leader.triggerPoll();
    await leader.snapshot.flushSnapshot();
    await vi.waitFor(() => {
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);
    });

    // Follower adopts snapshot while becoming visible (hasFetchedFresh stays false, initialized flips true)
    dispatchVisibility("visible");
    await vi.waitFor(() => {
      expect(follower.notifications.isNotificationsInitialized()).toBe(true);
    });
    seenMessages.length = 0;

    const onTargetedData = follower.capturedOnTargetedData();
    expect(onTargetedData).toBeDefined();
    onTargetedData!(
      {
        issues: [
          baselineIssue,
          makeIssue({ id: 602, title: "Targeted After Snapshot", repoFullName: "org/repo" }),
        ],
        pullRequests: [],
        workflowRuns: [],
        errors: [],
      },
      ["org/repo"],
      follower.getCurrentEpoch(),
    );
    await flushAsync();

    expect(notificationsFired).toHaveLength(1);
    expect(notificationsFired[0].title).toContain("Targeted After Snapshot");
    expect(seenMessages).toEqual([
      {
        type: "seen",
        login: "alice",
        issueIds: [601, 602],
        prIds: [],
        runIds: [],
      },
    ]);
  });

  it("handleTargetedData drops calls with a stale identityEpoch without mutating store or notifying", async () => {
    setDocumentVisibility("visible");
    const tab = await createTab("alice");
    const observer = await createTab("alice");
    const { container } = tab.mount();
    observer.mount();
    await flushAsync();

    const seenMessages: SyncMessage[] = [];
    observer.bgPoll.onMessage((m) => {
      if (m.type === "seen") seenMessages.push(m);
    });

    // Seed with baseline poll so hasFetchedFresh is true
    tab.setFetchResult({
      issues: [makeIssue({ id: 701, title: "Existing Item", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await tab.triggerPoll();
    seenMessages.length = 0;

    const onTargetedData = tab.capturedOnTargetedData();
    expect(onTargetedData).toBeDefined();
    onTargetedData!(
      {
        issues: [makeIssue({ id: 702, title: "Stale Epoch Issue", repoFullName: "org/repo" })],
        pullRequests: [],
        workflowRuns: [],
        errors: [],
      },
      ["org/repo"],
      tab.getCurrentEpoch() + 99,
    );
    await flushAsync();

    expect(notificationsFired).toHaveLength(0);
    expect(seenMessages).toHaveLength(0);
    const expandBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("org/repo"),
    );
    expandBtn?.click();
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Existing Item");
    });
    expect(container.textContent).not.toContain("Stale Epoch Issue");
  });

  it("applyFollowerSnapshot falls back to manualRefresh when loadSnapshot returns null for uninitialized or stale visible follower", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice");
    const follower = await createTab("alice");
    leader.mount();
    follower.mount();
    await flushAsync();

    const loadSpy = vi.spyOn(follower.snapshot, "loadSnapshot").mockResolvedValue(null);

    // Case 1: !hasFetchedFresh() -> triggers manualRefresh and clears skip flag
    leader.bgPoll.broadcast({ type: "refreshed", login: "alice", at: Date.now() });
    await vi.waitFor(() => {
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);
    });
    follower.resetFetchCount();
    dispatchVisibility("visible");
    await vi.waitFor(() => {
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(follower.getFetchCount()).toBe(1);
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(false);
    });

    // Case 2: hasFetchedFresh() === true and refreshed < 2 min ago -> skips unnecessary manualRefresh
    dispatchVisibility("hidden");
    await flushAsync();
    const baseNow = Date.now();
    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow + 30_000);
    leader.bgPoll.broadcast({ type: "refreshed", login: "alice", at: baseNow + 25_000 });
    await vi.waitFor(() => {
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);
    });
    follower.resetFetchCount();
    dispatchVisibility("visible");
    await vi.waitFor(() => {
      expect(loadSpy).toHaveBeenCalledTimes(2);
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(false);
    });
    expect(follower.getFetchCount()).toBe(0);

    // Case 3: hasFetchedFresh() === true and lastRefreshedAt > 2 min ago -> triggers manualRefresh
    dispatchVisibility("hidden");
    await flushAsync();
    const staleAt = baseNow + 2 * 60 * 1000 + 5_000;
    dateNowSpy.mockReturnValue(staleAt);
    leader.bgPoll.broadcast({ type: "refreshed", login: "alice", at: staleAt - 1_000 });
    await vi.waitFor(() => {
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);
    });
    follower.resetFetchCount();
    dispatchVisibility("visible");
    await vi.waitFor(() => {
      expect(loadSpy).toHaveBeenCalledTimes(3);
      expect(follower.getFetchCount()).toBe(1);
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(false);
    });
  });

  it("applyFollowerSnapshot preserves local data when snapshot is older than dashboardData.lastRefreshedAt and advances lastAppliedRemoteRefreshAt", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice");
    const follower = await createTab("alice");
    leader.mount();
    const { container: followerContainer } = follower.mount();
    await flushAsync();

    follower.setFetchResult({
      issues: [makeIssue({ id: 801, title: "Newer Local Issue", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await follower.triggerPoll();

    const baseNow = Date.now();
    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    const olderMs = baseNow - 60_000;
    const loadSpy = vi.spyOn(follower.snapshot, "loadSnapshot").mockResolvedValue({
      _v: 1,
      login: "alice",
      savedAt: olderMs,
      issues: [makeIssue({ id: 802, title: "Older Snapshot Issue", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      lastRefreshedAt: new Date(olderMs),
    });

    // Fresh local data (< 2 min): advances lastAppliedRemoteRefreshAt (shouldSkipCatchUp -> false) without calling manualRefresh
    leader.bgPoll.broadcast({ type: "refreshed", login: "alice", at: baseNow });
    await vi.waitFor(() => {
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);
    });

    follower.resetFetchCount();
    dispatchVisibility("visible");
    await vi.waitFor(() => {
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(false);
    });

    expect(follower.markExternalRefreshSpy).not.toHaveBeenCalled();
    expect(follower.getFetchCount()).toBe(0);
    const expandBtn = Array.from(followerContainer.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("org/repo"),
    );
    expandBtn?.click();
    await vi.waitFor(() => {
      expect(followerContainer.textContent).toContain("Newer Local Issue");
    });
    expect(followerContainer.textContent).not.toContain("Older Snapshot Issue");

    // Stale local data (> 2 min) while visible: advances lastAppliedRemoteRefreshAt and triggers manualRefresh
    dispatchVisibility("hidden");
    await flushAsync();
    const staleAt = baseNow + 2 * 60 * 1000 + 5_000;
    dateNowSpy.mockReturnValue(staleAt);
    leader.bgPoll.broadcast({ type: "refreshed", login: "alice", at: staleAt - 1_000 });
    await vi.waitFor(() => {
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);
    });

    follower.resetFetchCount();
    dispatchVisibility("visible");
    await vi.waitFor(() => {
      expect(loadSpy).toHaveBeenCalledTimes(2);
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(false);
      expect(follower.getFetchCount()).toBe(1);
    });
    expect(follower.markExternalRefreshSpy).not.toHaveBeenCalled();
  });

  async function seedTrackedIssue(id: number, addedAt = Date.now() - 10_000) {
    const { config } = await import("../../../src/app/stores/config");
    const { viewState, updateViewState } = await import("../../../src/app/stores/view");
    (config as { enableTracking: boolean }).enableTracking = true;
    const issue = makeIssue({ id, title: "Tracked", repoFullName: "org/repo" });
    updateViewState({
      trackedItems: [{
        id,
        number: issue.number,
        type: "issue",
        source: "github",
        repoFullName: "org/repo",
        title: "Tracked",
        addedAt,
      }],
    });
    return { config, viewState, issue };
  }

  function makePartial503Data(): DashboardData {
    return {
      issues: [],
      pullRequests: [],
      workflowRuns: [makeWorkflowRun({ id: 813, repoFullName: "org/repo" })],
      errors: [{ repo: "search/issues", statusCode: 503, message: "Service Unavailable", retryable: true }],
    };
  }

  it("applyFollowerSnapshot does not prune tracked items when the leader's results were truncated", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice");
    await leader.snapshot.clearSnapshot();
    const follower = await createTab("alice");
    // Module registry still holds the follower's (last created) stores.
    const { viewState, issue } = await seedTrackedIssue(811);
    leader.mount();
    follower.setFetchResult({ issues: [issue], pullRequests: [], workflowRuns: [], errors: [] });
    follower.mount();
    await follower.triggerPoll();
    // Let the follower's own snapshot land first, or it can overwrite the leader's.
    await vi.waitFor(async () => {
      expect((await follower.snapshot.loadSnapshot("alice"))?.issues.map((i) => i.id)).toEqual([811]);
    });

    leader.setFetchResult({
      issues: [makeIssue({ id: 812, title: "Other", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
      resultsTruncated: true,
    });
    await leader.triggerPoll();
    await vi.waitFor(() => {
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);
    });
    expect((await follower.snapshot.loadSnapshot("alice"))?.issues.map((i) => i.id)).toEqual([812]);
    dispatchVisibility("visible");
    await vi.waitFor(() => {
      expect(follower.markExternalRefreshSpy).toHaveBeenCalled();
    });

    expect(viewState.trackedItems.map((t) => t.id)).toEqual([811]);
  });

  it("keeps pins across partial and clean snapshots until this tab runs its own search", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice");
    await leader.snapshot.clearSnapshot();
    const follower = await createTab("alice", 811);
    // Module registry still holds the follower's (last created) stores.
    const { viewState, issue } = await seedTrackedIssue(811);
    leader.mount();
    follower.setFetchResult({ issues: [issue], pullRequests: [], workflowRuns: [], errors: [] });
    follower.mount();
    await follower.triggerPoll();
    // Let the follower's own snapshot land first, or it can overwrite the leader's.
    await vi.waitFor(async () => {
      expect((await follower.snapshot.loadSnapshot("alice"))?.issues.map((i) => i.id)).toEqual([811]);
    });

    // Issue/PR search failed with a 503 while workflow runs loaded.
    leader.setFetchResult(makePartial503Data());
    await leader.triggerPoll();
    await vi.waitFor(() => {
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);
    });
    expect((await follower.snapshot.loadSnapshot("alice"))?.workflowRuns.map((r) => r.id)).toEqual([813]);
    dispatchVisibility("visible");
    await vi.waitFor(() => {
      expect(follower.markExternalRefreshSpy).toHaveBeenCalled();
    });

    expect(viewState.trackedItems.map((t) => t.id)).toEqual([811]);

    // Even a clean leader refresh is only display data for the follower.
    dispatchVisibility("hidden");
    follower.markExternalRefreshSpy.mockClear();
    leader.setFetchResult({
      issues: [makeIssue({ id: 812, title: "Other", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await leader.triggerPoll();
    await vi.waitFor(() => {
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);
    });
    dispatchVisibility("visible");
    await vi.waitFor(() => {
      expect(follower.markExternalRefreshSpy).toHaveBeenCalled();
    });
    expect(viewState.trackedItems.map((t) => t.id)).toEqual([811]);
    follower.setFetchResult(emptyData);
    await follower.triggerPoll();
    expect(viewState.trackedItems).toHaveLength(0);
  });

  it("a stale queued write does not overwrite a newer leader partial snapshot in IndexedDB", async () => {
    const baseNow = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(baseNow - 60_000);
    try {
      setDocumentVisibility("hidden");
      const leader = await createTab("alice");
      await leader.snapshot.clearSnapshot();
      const follower = await createTab("alice");
      const laterFollower = await createTab("alice");
      // Module registry still holds the later follower's (last created) stores.
      const { viewState, issue } = await seedTrackedIssue(811);
      leader.mount();
      for (const tab of [follower, laterFollower]) {
        tab.setFetchResult({ issues: [{ ...issue }], pullRequests: [], workflowRuns: [], errors: [] });
        tab.mount();
        await tab.triggerPoll();
        await tab.snapshot.flushSnapshot();
      }

      // Advance clock deterministically so the leader's partial refresh has a strictly newer lastRefreshedAt.
      vi.setSystemTime(baseNow);
      leader.setFetchResult(makePartial503Data());
      await leader.triggerPoll();
      await vi.waitFor(() => {
        expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);
        expect(laterFollower.capturedShouldSkipCatchUp()?.()).toBe(true);
      });

      // The follower queues a debounced write of its older clean data, then applies the partial snapshot.
      follower.capturedOnTargetedData()?.(emptyData, ["org/repo"], follower.getCurrentEpoch());
      let resumeRead!: () => void;
      const readGate = new Promise<void>((resolve) => { resumeRead = resolve; });
      const load = laterFollower.snapshot.loadSnapshot;
      vi.spyOn(laterFollower.snapshot, "loadSnapshot").mockImplementationOnce(async (login) => {
        await readGate;
        return load(login);
      });
      dispatchVisibility("visible");
      await vi.waitFor(() => {
        expect(follower.markExternalRefreshSpy).toHaveBeenCalled();
      });

      // The queued stale write flushes before the later follower reads; it must NOT overwrite the leader's partial snapshot.
      await follower.snapshot.flushSnapshot();
      const storedAfterFlush = await laterFollower.snapshot.loadSnapshot("alice");
      expect(storedAfterFlush?.fetchHadErrors).toBe(true);
      expect(storedAfterFlush?.workflowRuns.map((r) => r.id)).toEqual([813]);
      expect(storedAfterFlush?.issues).toEqual([]);

      resumeRead();
      await vi.waitFor(() => {
        expect(laterFollower.markExternalRefreshSpy).toHaveBeenCalled();
      });
      expect(viewState.trackedItems.map((t) => t.id)).toEqual([811]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not check an older follower snapshot during a newer search that sees a reopened issue", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice");
    await leader.snapshot.clearSnapshot();
    const stale = Promise.withResolvers<unknown>();
    const lookup = vi.fn().mockReturnValue(stale.promise);
    const follower = await createTab("alice", 827, lookup);
    const { viewState, issue } = await seedTrackedIssue(827);
    leader.mount();
    follower.mount();
    await leader.triggerPoll();
    await vi.waitFor(() => expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true));

    const search = Promise.withResolvers<DashboardData>();
    leader.setFetchImplementation(() => search.promise);
    const refresh = leader.triggerPoll();
    dispatchVisibility("visible");
    await vi.waitFor(() => expect(follower.markExternalRefreshSpy).toHaveBeenCalled());
    search.resolve({ ...emptyData, issues: [issue] });
    await refresh;
    stale.resolve({ r0: { item: { databaseId: issue.id, state: "CLOSED" } } });
    await flushAsync();
    expect(viewState.trackedItems.map((item) => item.id)).toEqual([827]);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("does not spend another lookup from the follower after the leader exhausts quota", async () => {
    setDocumentVisibility("hidden");
    const lastRequest = vi.fn().mockResolvedValue({
      rateLimit: { remaining: 0, limit: 5000, cost: 1, resetAt: new Date(Date.now() + 60_000).toISOString() },
    });
    const leader = await createTab("alice", 828, lastRequest);
    await leader.snapshot.clearSnapshot();
    await seedTrackedIssue(828);
    const lookup = vi.fn();
    const follower = await createTab("alice", 828, lookup);
    await seedTrackedIssue(828);
    leader.mount();
    follower.mount();
    await leader.triggerPoll();
    expect(lastRequest).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true));
    dispatchVisibility("visible");
    await vi.waitFor(() => expect(follower.markExternalRefreshSpy).toHaveBeenCalled());
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each(["lock loss", "unmount"])("discards pending closure checks on leader %s", async (reason) => {
    setDocumentVisibility("hidden");
    const pending = Promise.withResolvers<unknown>();
    const lookup = vi.fn().mockReturnValue(pending.promise);
    const leader = await createTab("alice", 826, lookup);
    const { viewState } = await seedTrackedIssue(826);
    const { updateViewState } = await import("../../../src/app/stores/view");
    const pin = viewState.trackedItems[0];
    updateViewState({
      trackedItems: Array.from({ length: 51 }, (_, i) => ({ ...pin, id: pin.id + i, number: i + 1 })),
    });
    const { unmount } = leader.mount();
    await flushAsync();
    expect(leader.bgPoll.isLeader()).toBe(true);
    const refresh = leader.triggerPoll();
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
    if (reason === "unmount") unmount();
    else window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
    expect(leader.bgPoll.isLeader()).toBe(false);
    pending.resolve({ r0: { item: { databaseId: 826, state: "CLOSED" } } });
    if (reason === "unmount") await expect(refresh).rejects.toThrow("Stale identity");
    else await refresh;
    expect(viewState.trackedItems).toHaveLength(51);
    expect(lookup).toHaveBeenCalledOnce();
  });

  it("loads a legacy leader snapshot without a start time for display without removing pins", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice");
    await leader.snapshot.clearSnapshot();
    const follower = await createTab("alice");
    const { config, viewState } = await seedTrackedIssue(829);
    Object.assign(config, { monitoredRepos: config.selectedRepos });
    leader.mount();
    follower.mount();
    await flushAsync();
    const finished = new Date();
    await leader.snapshot.writeSnapshot({ ...emptyData, lastRefreshedAt: finished }, "alice", "immediate");
    leader.bgPoll.broadcast({ type: "refreshed", login: "alice", at: Date.now() });
    await vi.waitFor(() => expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true));
    dispatchVisibility("visible");
    await vi.waitFor(() => expect(follower.markExternalRefreshSpy).toHaveBeenCalledWith(finished));
    expect(viewState.trackedItems.map((item) => item.id)).toEqual([829]);
  });

  it.each([1000, 0, -1000])("keeps a reopened pin before the follower writes with a %i ms clock change", async (offset) => {
    setDocumentVisibility("hidden");
    const pending = Promise.withResolvers<unknown>();
    const lookup = vi.fn().mockReturnValue(pending.promise);
    const leader = await createTab("alice", 830, lookup);
    await leader.snapshot.clearSnapshot();
    const { viewState, issue } = await seedTrackedIssue(830);
    const follower = await createTab("alice");
    leader.mount();
    follower.setFetchResult({ ...emptyData, issues: [issue] });
    follower.mount();
    const write = Promise.withResolvers<boolean>();
    vi.spyOn(follower.snapshot, "writeSnapshot").mockReturnValueOnce(write.promise);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    const slow = leader.triggerPoll();
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
    vi.setSystemTime(start + offset);
    await follower.triggerPoll();
    pending.resolve({ r0: { item: { databaseId: 830, state: "CLOSED" } } });
    await slow;
    write.resolve(true);
    expect(viewState.trackedItems.map((item) => item.id)).toEqual([830]);
  });

  it("never replays a stored closure for a reopened issue", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice");
    await leader.snapshot.clearSnapshot();
    const follower = await createTab("alice");
    const { viewState, issue } = await seedTrackedIssue(832);
    leader.mount();
    follower.setFetchResult({ ...emptyData, issues: [issue] });
    follower.mount();
    await follower.triggerPoll();
    await follower.snapshot.flushSnapshot();
    const local = (await follower.snapshot.loadSnapshot("alice"))!;
    const legacy = { ...local, issues: [], cleanRefreshScope: { ...local.cleanRefreshScope!, closedPinKeys: ["issue:832"] } };
    vi.spyOn(follower.snapshot, "loadSnapshot").mockResolvedValueOnce(legacy);
    leader.bgPoll.broadcast({ type: "refreshed", login: "alice", at: Date.now() });
    await vi.waitFor(() => expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true));
    dispatchVisibility("visible");
    await vi.waitFor(() => expect(follower.markExternalRefreshSpy).toHaveBeenCalled());
    expect(viewState.trackedItems.map((item) => item.id)).toEqual([832]);
  });

  it("keeps the pin when the follower saw it before the leader finished searching", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice", 830);
    await leader.snapshot.clearSnapshot();
    const { config, viewState, issue } = await seedTrackedIssue(830);
    Object.assign(config, { monitoredRepos: config.selectedRepos });
    const follower = await createTab("alice");
    const pending = Promise.withResolvers<DashboardData>();
    leader.setFetchImplementation(() => pending.promise);
    leader.mount();
    follower.setFetchResult({ ...emptyData, issues: [issue] });
    follower.mount();

    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    const slow = leader.triggerPoll();
    vi.setSystemTime(start + 1000);
    await follower.triggerPoll();
    await follower.snapshot.flushSnapshot();
    vi.setSystemTime(start + 2000);
    pending.resolve(emptyData);
    await slow;
    await leader.snapshot.flushSnapshot();
    expect(viewState.trackedItems.map((item) => item.id)).toEqual([830]);
  });

  it("keeps a pin when an earlier leader refresh finishes after the follower saw it", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice");
    await leader.snapshot.clearSnapshot();
    const follower = await createTab("alice");
    const { config, viewState, issue } = await seedTrackedIssue(831);
    Object.assign(config, { monitoredRepos: config.selectedRepos });
    leader.mount();
    follower.setFetchResult({ ...emptyData, issues: [issue] });
    follower.mount();
    await follower.triggerPoll();
    await follower.snapshot.flushSnapshot();

    const local = (await follower.snapshot.loadSnapshot("alice"))!;
    const scope = local.cleanRefreshScope!;
    vi.spyOn(follower.snapshot, "loadSnapshot").mockResolvedValueOnce({
      ...local, issues: [],
      cleanRefreshScope: { ...scope, startedAt: scope.startedAt - 1000 },
      lastRefreshedAt: new Date(local.lastRefreshedAt!.getTime() + 1000),
    });
    leader.bgPoll.broadcast({ type: "refreshed", login: "alice", at: Date.now() });
    await vi.waitFor(() => expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true));
    dispatchVisibility("visible");
    await vi.waitFor(() => expect(follower.capturedShouldSkipCatchUp()?.()).toBe(false));
    expect(viewState.trackedItems.map((item) => item.id)).toEqual([831]);
    expect(follower.markExternalRefreshSpy).toHaveBeenCalled();
  });

  it("applyFollowerSnapshot rejects a snapshot whose lastRefreshedAt is older than local data even when savedAt is newer", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice");
    const follower = await createTab("alice");
    leader.mount();
    follower.setFetchResult({
      issues: [makeIssue({ id: 831, title: "Newer Local", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    follower.mount();
    await follower.triggerPoll();
    await follower.snapshot.flushSnapshot();

    const localSnap = await follower.snapshot.loadSnapshot("alice");
    const localRefreshedMs = localSnap!.lastRefreshedAt!.getTime();
    vi.spyOn(follower.snapshot, "loadSnapshot").mockResolvedValueOnce({
      _v: 1,
      login: "alice",
      savedAt: localRefreshedMs + 60_000, // savedAt is newer
      lastRefreshedAt: new Date(localRefreshedMs - 60_000), // lastRefreshedAt is older
      issues: [makeIssue({ id: 832, title: "Stale Remote", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
    });

    leader.bgPoll.broadcast({ type: "refreshed", login: "alice", at: Date.now() });
    await vi.waitFor(() => {
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);
    });
    dispatchVisibility("visible");
    await flushAsync();

    // Must not adopt the older-refreshed snapshot.
    expect(follower.markExternalRefreshSpy).not.toHaveBeenCalled();
  });

  it.each([
    {
      scope: "tracked users",
      extra: { trackedUsers: [
        { login: "renovate", avatarUrl: "https://avatars.githubusercontent.com/u/1", name: null, type: "bot" },
      ] },
    },
    {
      scope: "upstream repos",
      extra: { upstreamRepos: [{ owner: "org", name: "other", fullName: "org/other" }] },
    },
  ])("cold follower keeps pins across snapshots with different and matching $scope", async ({ extra }) => {
    const baseNow = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(baseNow - 60_000);
    try {
      setDocumentVisibility("hidden");
      const leader = await createTab("alice");
      const { config: leaderConfig } = await import("../../../src/app/stores/config");
      Object.assign(leaderConfig, { monitoredRepos: leaderConfig.selectedRepos });
      await leader.snapshot.clearSnapshot();
      const follower = await createTab("alice", 841);
      const { config, viewState } = await seedTrackedIssue(841);
      Object.assign(config, { monitoredRepos: config.selectedRepos });

      leader.mount();
      follower.mount();
      // Cold follower: never ran its own pollFetch.

      // Both tabs include the pinned repo, but the follower has a wider scope.
      Object.assign(config, extra);
      leader.setFetchResult({
        issues: [makeIssue({ id: 842, title: "Other", repoFullName: "org/repo" })],
        pullRequests: [],
        workflowRuns: [],
        errors: [],
      });
      await leader.triggerPoll();
      await vi.waitFor(() => {
        expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);
      });
      dispatchVisibility("visible");
      await vi.waitFor(() => {
        expect(follower.markExternalRefreshSpy).toHaveBeenCalled();
      });
      // Scope mismatch -> tracked item is kept.
      expect(viewState.trackedItems.map((t) => t.id)).toEqual([841]);

      // Matching scope still does not authorize a lookup.
      dispatchVisibility("hidden");
      follower.markExternalRefreshSpy.mockClear();
      Object.assign(config, { trackedUsers: [], upstreamRepos: [] });
      vi.setSystemTime(baseNow);
      await leader.triggerPoll();
      await vi.waitFor(() => {
        expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);
      });
      dispatchVisibility("visible");
      await vi.waitFor(() => {
        expect(follower.markExternalRefreshSpy).toHaveBeenCalled();
      });
      expect(viewState.trackedItems.map((t) => t.id)).toEqual([841]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("applyFollowerSnapshot discards a resolved snapshot if promoted to leader while loadSnapshot is suspended", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice");
    const follower = await createTab("alice");
    const { unmount: unmountLeader } = leader.mount();
    const { container: followerContainer } = follower.mount();
    await flushAsync();

    let resolveSnap!: (value: Awaited<ReturnType<typeof follower.snapshot.loadSnapshot>>) => void;
    vi.spyOn(follower.snapshot, "loadSnapshot").mockImplementation(
      () => new Promise((resolve) => { resolveSnap = resolve; }),
    );

    leader.bgPoll.broadcast({ type: "refreshed", login: "alice", at: Date.now() });
    await vi.waitFor(() => {
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);
    });

    dispatchVisibility("visible");
    await flushAsync();

    // Leader exits -> follower is promoted while loadSnapshot is suspended
    unmountLeader();
    await flushAsync();
    expect(follower.bgPoll.isLeader()).toBe(true);

    resolveSnap({
      _v: 1,
      login: "alice",
      savedAt: Date.now(),
      issues: [makeIssue({ id: 901, title: "Discarded On Promotion", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      lastRefreshedAt: new Date(),
    });
    await flushAsync();

    expect(follower.markExternalRefreshSpy).not.toHaveBeenCalled();
    expect(followerContainer.textContent).not.toContain("Discarded On Promotion");
  });

  it("applyFollowerSnapshot discards a resolved snapshot if cross-tab cleared arrives while loadSnapshot is suspended", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice");
    const follower = await createTab("alice");
    leader.mount();
    const { container: followerContainer } = follower.mount();
    await flushAsync();

    let resolveSnap!: (value: Awaited<ReturnType<typeof follower.snapshot.loadSnapshot>>) => void;
    vi.spyOn(follower.snapshot, "loadSnapshot").mockImplementation(
      () => new Promise((resolve) => { resolveSnap = resolve; }),
    );

    leader.bgPoll.broadcast({ type: "refreshed", login: "alice", at: Date.now() });
    await vi.waitFor(() => {
      expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);
    });

    dispatchVisibility("visible");
    await flushAsync();

    // Cross-tab cleared arrives while loadSnapshot is suspended
    leader.triggerClearAuth();
    await flushAsync();

    resolveSnap({
      _v: 1,
      login: "alice",
      savedAt: Date.now(),
      issues: [makeIssue({ id: 902, title: "Discarded On Clear", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      lastRefreshedAt: new Date(),
    });
    await flushAsync();

    expect(follower.markExternalRefreshSpy).not.toHaveBeenCalled();
    expect(followerContainer.textContent).not.toContain("Discarded On Clear");
  });

  it("leader suppresses refreshed broadcast when writeSnapshot resolves false", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice");
    const follower = await createTab("alice");
    leader.mount();
    follower.mount();
    await flushAsync();
    expect(leader.bgPoll.isLeader()).toBe(true);

    const refreshedMessages: SyncMessage[] = [];
    follower.bgPoll.onMessage((m) => {
      if (m.type === "refreshed") refreshedMessages.push(m);
    });

    vi.spyOn(leader.snapshot, "writeSnapshot").mockResolvedValue(false);
    leader.setFetchResult({
      issues: [makeIssue({ id: 1001, title: "Write Failed Issue", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await leader.triggerPoll();
    await flushAsync();

    expect(refreshedMessages).toHaveLength(0);
    expect(follower.capturedShouldSkipCatchUp()?.()).toBe(false);
  });

  it("leader suppresses refreshed broadcast if it loses leadership before writeSnapshot resolves", async () => {
    setDocumentVisibility("hidden");
    const leader = await createTab("alice");
    const follower = await createTab("alice");
    const { unmount: unmountLeader } = leader.mount();
    follower.mount();
    await flushAsync();
    expect(leader.bgPoll.isLeader()).toBe(true);

    const refreshedMessages: SyncMessage[] = [];
    follower.bgPoll.onMessage((m) => {
      if (m.type === "refreshed") refreshedMessages.push(m);
    });

    let resolveWrite!: (written: boolean) => void;
    vi.spyOn(leader.snapshot, "writeSnapshot").mockImplementation(
      () => new Promise<boolean>((resolve) => { resolveWrite = resolve; }),
    );
    leader.setFetchResult({
      issues: [makeIssue({ id: 1002, title: "Demoted Before Commit", repoFullName: "org/repo" })],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await leader.triggerPoll();

    // Leader unmounts (loses leadership) before writeSnapshot resolves true
    unmountLeader();
    await flushAsync();
    expect(leader.bgPoll.isLeader()).toBe(false);

    resolveWrite(true);
    await flushAsync();

    expect(refreshedMessages).toHaveLength(0);
  });
});
