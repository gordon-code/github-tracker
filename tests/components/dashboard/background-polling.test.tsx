import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@solidjs/testing-library";
import { makeIssue } from "../../helpers/index";
import type { DashboardData } from "../../../src/app/services/poll";
import type { SyncMessage } from "../../../src/app/lib/background-poll";

// ── Shared Fake Web Locks manager (shared across simulated tabs) ─────────────

interface ActiveLock {
  id: number;
  rejectPromise: (reason: unknown) => void;
  stolen: boolean;
}

interface QueuedLock {
  id: number;
  grant: () => void;
  rejectPromise: (reason: unknown) => void;
  signal?: AbortSignal;
  aborted: boolean;
  onAbort?: () => void;
}

class FakeLockManager {
  private nextId = 1;
  private active = new Map<string, ActiveLock>();
  private queues = new Map<string, QueuedLock[]>();

  request<T>(
    name: string,
    optionsOrCallback: LockOptions | LockGrantedCallback<T>,
    maybeCallback?: LockGrantedCallback<T>,
  ): Promise<T> {
    const options: LockOptions =
      typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
    const callback: LockGrantedCallback<T> =
      typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback!;

    if (options.steal && (options.signal !== undefined || options.ifAvailable !== undefined)) {
      return Promise.reject(
        new DOMException(
          "The 'steal' option may not be combined with 'signal' or 'ifAvailable'.",
          "NotSupportedError",
        ),
      );
    }

    const id = this.nextId++;

    return new Promise<T>((resolve, reject) => {
      const startHolder = (): void => {
        const lockEntry: ActiveLock = {
          id,
          rejectPromise: reject,
          stolen: false,
        };
        this.active.set(name, lockEntry);

        let result: Promise<T>;
        try {
          result = Promise.resolve(
            callback({ name, mode: options.mode ?? "exclusive" }),
          );
        } catch (err) {
          result = Promise.reject(err);
        }

        void (async () => {
          try {
            const value = await result;
            if (!lockEntry.stolen) {
              if (this.active.get(name)?.id === id) {
                this.active.delete(name);
              }
              resolve(value);
              this.grantNext(name);
            }
          } catch (err: unknown) {
            if (!lockEntry.stolen) {
              if (this.active.get(name)?.id === id) {
                this.active.delete(name);
              }
              reject(err);
              this.grantNext(name);
            }
          }
        })();
      };

      if (options.steal) {
        const incumbent = this.active.get(name);
        if (incumbent) {
          incumbent.stolen = true;
          this.active.delete(name);
          incumbent.rejectPromise(
            new DOMException(
              "Lock broken by another request with the 'steal' option.",
              "AbortError",
            ),
          );
        }
        startHolder();
        return;
      }

      const signal = options.signal;
      if (signal?.aborted) {
        reject(new DOMException("The lock request is aborted.", "AbortError"));
        return;
      }

      if (!this.active.has(name)) {
        startHolder();
        return;
      }

      const entry: QueuedLock = {
        id,
        grant: startHolder,
        rejectPromise: reject,
        signal,
        aborted: false,
      };
      if (signal) {
        const onAbort = () => {
          entry.aborted = true;
          const queue = this.queues.get(name);
          if (queue) {
            const idx = queue.indexOf(entry);
            if (idx !== -1) queue.splice(idx, 1);
          }
          reject(new DOMException("The lock request is aborted.", "AbortError"));
        };
        entry.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const queue = this.queues.get(name) ?? [];
      queue.push(entry);
      this.queues.set(name, queue);
    });
  }

  private grantNext(name: string): void {
    const queue = this.queues.get(name);
    if (!queue) return;
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (next.aborted) continue;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      next.grant();
      return;
    }
  }

  reset(): void {
    this.active.clear();
    this.queues.clear();
  }
}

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

  async function createTab(login = "alice"): Promise<SimulatedTab> {
    vi.resetModules();

    let currentUser: { login: string; avatar_url: string; name: string | null } | null = {
      login,
      avatar_url: "",
      name: login,
    };
    let currentEpoch = 0;
    let nextData: DashboardData = emptyData;
    let fetchCount = 0;
    let activeFetchAll: ((force?: boolean) => Promise<DashboardData>) | null = null;
    let activeOnPollComplete: ((data: DashboardData) => void) | undefined;
    let activeShouldSkipCatchUp: (() => boolean) | undefined;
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

    vi.doMock("../../../src/app/services/github", () => ({
      getCoreRateLimit: () => null,
      getGraphqlRateLimit: () => null,
      getClient: () => null,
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
        fetchAllData: vi.fn(async () => {
          fetchCount++;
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
              destroy: vi.fn(),
            };
          },
        ),
        createEventsPollCoordinator: vi.fn(() => ({ destroy: vi.fn() })),
        createHotPollCoordinator: vi.fn(() => ({ destroy: vi.fn() })),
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
        nextData = data;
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

  it("6. follower becoming visible after refreshed applies snapshot without calling fetchAll", async () => {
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
    // Wait for writeSnapshot's setTimeout(0) commit + BroadcastChannel delivery
    await new Promise((resolve) => setTimeout(resolve, 25));
    await flushAsync();

    // After leader broadcasts refreshed, shouldSkipCatchUp returns true
    expect(follower.capturedShouldSkipCatchUp()?.()).toBe(true);

    follower.resetFetchCount();
    const loadSpy = vi.spyOn(follower.snapshot, "loadSnapshot");

    // Follower becomes visible -> applies snapshot without calling fetchAll
    dispatchVisibility("visible");
    await new Promise((resolve) => setTimeout(resolve, 25));
    await flushAsync();

    expect(loadSpy).toHaveBeenCalledWith("alice");
    expect(follower.getFetchCount()).toBe(0);
    // Expand the collapsed repo group in follower's DOM and verify the new issue replaced the old one
    const expandBtn = Array.from(followerContainer.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("org/repo"),
    );
    expandBtn?.click();
    await flushAsync();
    expect(followerContainer.textContent).toContain("Leader Snapshot Issue");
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
    await new Promise((resolve) => setTimeout(resolve, 25));
    await flushAsync();

    const loadSpy = vi.spyOn(follower.snapshot, "loadSnapshot");

    // First visibility cycle applies the snapshot
    dispatchVisibility("visible");
    await new Promise((resolve) => setTimeout(resolve, 25));
    await flushAsync();
    expect(loadSpy).toHaveBeenCalledTimes(1);

    // Second hide/show cycle without a new refreshed broadcast does NOT re-apply
    loadSpy.mockClear();
    dispatchVisibility("hidden");
    await flushAsync();
    dispatchVisibility("visible");
    await new Promise((resolve) => setTimeout(resolve, 25));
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
    tabB.setFetchResult({
      issues: [secretIssue],
      pullRequests: [],
      workflowRuns: [],
      errors: [],
    });
    await tabB.triggerPoll();
    await new Promise((resolve) => setTimeout(resolve, 25));
    await flushAsync();

    // Expand repo group on tabB and confirm issue is rendered before logout
    const expandBtnB = Array.from(containerB.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("org/repo"),
    );
    expandBtnB?.click();
    await flushAsync();
    expect(containerB.textContent).toContain("Secret Issue");

    const clearSnapshotSpy = vi.spyOn(tabB.snapshot, "clearSnapshot");

    const receivedAtB: SyncMessage[] = [];
    tabB.bgPoll.onMessage((m) => receivedAtB.push(m));

    // Tab A logs out
    tabA.triggerClearAuth();
    await flushAsync();

    expect(tabA.bgPoll.isLeader()).toBe(false);
    expect(receivedAtB).toContainEqual({ type: "cleared", prevLogin: "alice" });
    expect(clearSnapshotSpy).toHaveBeenCalledTimes(1);
    expect(tabB.bgPoll.isLeader()).toBe(false);
    expect(containerB.textContent).not.toContain("Secret Issue");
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
    const clearSnapshotSpy = vi.spyOn(aliceTab.snapshot, "clearSnapshot");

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
});
