import "fake-indexeddb/auto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, createSignal } from "solid-js";
import {
  createPollCoordinator,
  processBackfillErrors,
  resetPollState,
  StaleIdentityError,
  WAKE_GRACE_MS,
  ONLINE_RECOVERY_GRACE_MS,
  type DashboardData,
} from "../../src/app/services/poll";
import { PR_ENRICHMENT_NOTIFICATION_SOURCE, PR_ENRICHMENT_DEGRADED_MESSAGE } from "../../src/shared/types";
import * as githubMod from "../../src/app/services/github";
import * as githubStatusMod from "../../src/app/services/github-status";
import { recordSecondaryRateLimit, resetSecondaryRateLimit, isSecondaryRateLimited } from "../../src/app/lib/secondary-rate-limit";
import * as versionMod from "../../src/app/lib/version";
import { makePullRequest } from "../helpers/factories";
import { pushApiErrors, rateLimitSkippedMessage } from "../../src/app/lib/api-errors";

// Mock pushError and pushNotification so we can spy on them
const mockPushError = vi.fn();
const mockPushNotification = vi.fn();
const mockDismissNotificationBySource = vi.fn();
const mockStartCycleTracking = vi.fn();
const mockEndCycleTracking = vi.fn(() => new Set<string>());
const mockGetNotifications = vi.fn(() => [] as import("../../src/app/lib/errors").AppNotification[]);
vi.mock("../../src/app/lib/errors", () => ({
  pushError: (...args: unknown[]) => mockPushError(...args),
  clearErrors: vi.fn(),
  getErrors: vi.fn(() => []),
  getNotifications: () => mockGetNotifications(),
  dismissNotificationBySource: (source: string) => mockDismissNotificationBySource(source),
  startCycleTracking: () => mockStartCycleTracking(),
  endCycleTracking: () => mockEndCycleTracking(),
  pushNotification: (...args: unknown[]) => mockPushNotification(...args),
  clearNotifications: vi.fn(),
  resetNotificationState: vi.fn(),
  addMutedSource: vi.fn(),
  removeMutedSource: vi.fn(),
  isMuted: vi.fn(() => false),
  clearMutedSources: vi.fn(),
  onNotificationDismissed: vi.fn(() => vi.fn()),
}));

// Mock notifications so doFetch doesn't fail on detectNewItems
vi.mock("../../src/app/lib/notifications", () => ({
  detectNewItems: vi.fn(() => []),
  dispatchNotifications: vi.fn(),
  _resetNotificationState: vi.fn(),
}));

// Mock github module — fetchRateLimitDetails runs concurrently (fire-and-forget) in doFetch
vi.mock("../../src/app/services/github", () => ({
  getClient: vi.fn(() => null),
  fetchRateLimitDetails: vi.fn(() => Promise.resolve(null)),
  onApiRequest: vi.fn(),
  initClientWatcher: vi.fn(),
}));

// Mock github-status module — fetchGitHubStatus runs concurrently (fire-and-forget)
// in doFetch, same pattern as fetchRateLimitDetails above.
const [mockApiOutage, setMockApiOutage] = createSignal(false);
vi.mock("../../src/app/services/github-status", () => ({
  fetchGitHubStatus: vi.fn(() => Promise.resolve()),
  isGitHubApiOutage: vi.fn(() => mockApiOutage()),
  getGitHubStatus: vi.fn(() => null),
}));

vi.mock("../../src/app/lib/sentry-facade", () => ({
  captureException: vi.fn(),
}));

const mockClearAuthOutageSuspension = vi.fn();
vi.mock("../../src/app/stores/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/app/stores/auth")>();
  return {
    ...actual,
    clearAuthOutageSuspension: (...args: unknown[]) => {
      mockClearAuthOutageSuspension(...args);
      return actual.clearAuthOutageSuspension();
    },
  };
});

const mockCheckPatExpiryReminder = vi.fn();
vi.mock("../../src/app/lib/pat-expiry", () => ({
  checkPatExpiryReminder: (...args: unknown[]) => mockCheckPatExpiryReminder(...args),
}));

// Mock version module — checkForUpdate runs concurrently (fire-and-forget) in doFetch.
vi.mock("../../src/app/lib/version", () => ({
  checkForUpdate: vi.fn(() => Promise.resolve()),
}));

// Mock config so doFetch doesn't fail when accessing config.selectedRepos
const mockConfig = vi.hoisted(() => ({
  selectedRepos: [] as unknown[],
  maxWorkflowsPerRepo: 5,
  maxRunsPerWorkflow: 3,
  authMethod: "oauth" as "oauth" | "pat",
  patExpiresAt: null as string | null,
}));
vi.mock("../../src/app/stores/config", () => ({
  config: mockConfig,
}));

async function flushPromises(): Promise<void> {
  // doFetch() awaits fetchAll and fires fetchRateLimitDetails concurrently;
  // 10 iterations ensures all chained microtasks settle regardless of depth.
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const emptyData: DashboardData = {
  issues: [],
  pullRequests: [],
  workflowRuns: [],
  errors: [],
};

function makeFetchAll(impl?: () => Promise<DashboardData>) {
  return vi.fn(impl ?? (() => Promise.resolve(emptyData)));
}

function makeGetInterval(sec: number) {
  return () => sec;
}

// Simulate document visibility change
function setDocumentVisible(visible: boolean) {
  Object.defineProperty(document, "visibilityState", {
    value: visible ? "visible" : "hidden",
    writable: true,
    configurable: true,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("createPollCoordinator", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetPollState();
    // Start with document visible and browser online
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      writable: true,
      configurable: true,
    });
    Object.defineProperty(navigator, "onLine", {
      value: true,
      writable: true,
      configurable: true,
    });
    // Reset mock functions
    setMockApiOutage(false);
    vi.mocked(githubStatusMod.isGitHubApiOutage).mockImplementation(() => mockApiOutage());
    vi.mocked(githubStatusMod.getGitHubStatus).mockReset().mockReturnValue(null);
    vi.mocked(githubStatusMod.fetchGitHubStatus).mockReset().mockResolvedValue(undefined);
    mockClearAuthOutageSuspension.mockClear();
    vi.mocked(githubMod.fetchRateLimitDetails).mockClear();
    mockPushError.mockClear();
    mockPushNotification.mockClear();
    mockDismissNotificationBySource.mockClear();
    mockStartCycleTracking.mockClear();
    mockEndCycleTracking.mockClear().mockReturnValue(new Set<string>());
    mockGetNotifications.mockClear().mockReturnValue([]);
    mockCheckPatExpiryReminder.mockClear();
    mockConfig.authMethod = "oauth";
    mockConfig.patExpiresAt = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("triggers an immediate fetch on init", async () => {
    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      createPollCoordinator(makeGetInterval(60), fetchAll);
      // Flush microtasks
      await Promise.resolve();
      dispose();
    });

    expect(fetchAll).toHaveBeenCalledTimes(1);
  });

  it("fires at the configured interval", async () => {
    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      createPollCoordinator(makeGetInterval(60), fetchAll);
      await flushPromises(); // initial fetch

      // Advance 1 full interval (with jitter ±30s, 60s is within [30s, 90s])
      // Use 90s to be safe and hit the interval regardless of jitter
      vi.advanceTimersByTime(90_000);
      await flushPromises();

      expect(fetchAll.mock.calls.length).toBeGreaterThanOrEqual(2);
      dispose();
    });
  });

  it("pauses polling when document is hidden (no 304 shortcut for GraphQL)", async () => {
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5); // jitter = 0
    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      createPollCoordinator(makeGetInterval(60), fetchAll);
      await flushPromises(); // initial fetch

      const callsAfterInit = fetchAll.mock.calls.length;

      // Hide document
      setDocumentVisible(false);

      // Advance past the interval (60s with 0 jitter)
      vi.advanceTimersByTime(61_000);
      await flushPromises();

      // Should NOT have fetched — background polls skipped (no 304 shortcut)
      expect(fetchAll.mock.calls.length).toBe(callsAfterInit);
      dispose();
    });

    randomSpy.mockRestore();
  });

  it("triggers immediate refresh on re-visible after >2 minutes hidden", async () => {
    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      createPollCoordinator(makeGetInterval(300), fetchAll);
      await flushPromises(); // initial fetch

      const callsAfterInit = fetchAll.mock.calls.length;

      // Hide the document
      setDocumentVisible(false);

      // Advance time past 2 minutes while hidden
      vi.advanceTimersByTime(130_000); // 2 min 10 sec

      // Restore visibility — catch-up waits WAKE_GRACE_MS (2_000ms)
      setDocumentVisible(true);
      await flushPromises();
      expect(fetchAll.mock.calls.length).toBe(callsAfterInit);

      vi.advanceTimersByTime(WAKE_GRACE_MS);
      await flushPromises();

      // Should have triggered a catch-up fetch after WAKE_GRACE_MS
      expect(fetchAll.mock.calls.length).toBeGreaterThanOrEqual(callsAfterInit + 1);
      dispose();
    });
  });

  it("does NOT trigger immediate refresh on re-visible within 2 minutes", async () => {
    // Pin jitter to 0 so 300s interval is exactly 300s (no background poll in 90s)
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5);
    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      createPollCoordinator(makeGetInterval(300), fetchAll);
      await Promise.resolve(); // initial fetch

      const callsAfterInit = fetchAll.mock.calls.length;

      // Hide for under 2 minutes
      setDocumentVisible(false);
      vi.advanceTimersByTime(90_000); // 1.5 min

      // Restore visibility
      setDocumentVisible(true);
      await Promise.resolve();

      // Should NOT have triggered an extra fetch
      expect(fetchAll.mock.calls.length).toBe(callsAfterInit);
      dispose();
    });

    randomSpy.mockRestore();
  });

  it("resets timer on re-visible after >2 min, fires catch-up then waits full interval", async () => {
    // Pin jitter to 0 so 60s interval is exactly 60s
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5);
    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      createPollCoordinator(makeGetInterval(60), fetchAll);
      await flushPromises(); // initial fetch

      const callsAfterInit = fetchAll.mock.calls.length;

      // Hide for >2 min — background polls are SKIPPED (no 304 shortcut)
      setDocumentVisible(false);
      vi.advanceTimersByTime(130_000);
      await flushPromises();

      // No polls while hidden
      expect(fetchAll.mock.calls.length).toBe(callsAfterInit);

      // Restore visibility — timer resets immediately, catch-up fires after WAKE_GRACE_MS
      setDocumentVisible(true);
      await flushPromises();
      expect(fetchAll.mock.calls.length).toBe(callsAfterInit);

      vi.advanceTimersByTime(WAKE_GRACE_MS);
      await flushPromises();

      const callsAfterRevisible = fetchAll.mock.calls.length;
      expect(callsAfterRevisible).toBeGreaterThan(callsAfterInit);

      // Advance 30s — should NOT fire (timer was reset to full 60s interval)
      vi.advanceTimersByTime(30_000);
      await Promise.resolve();
      expect(fetchAll.mock.calls.length).toBe(callsAfterRevisible);

      // Advance another 31s (past 60s from reset) — timer fires
      vi.advanceTimersByTime(31_000);
      await flushPromises();
      expect(fetchAll.mock.calls.length).toBeGreaterThan(callsAfterRevisible);

      dispose();
    });

    randomSpy.mockRestore();
  });

  it("manual refresh triggers fetch and resets the timer", async () => {
    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(60), fetchAll);
      await flushPromises(); // initial fetch

      const callsAfterInit = fetchAll.mock.calls.length;

      coordinator.manualRefresh();
      await flushPromises();

      expect(fetchAll.mock.calls.length).toBe(callsAfterInit + 1);
      dispose();
    });
  });

  it("config change (interval change) restarts the interval", async () => {
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5); // jitter = 0
    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      const [interval, setInterval] = createSignal(300);

      createPollCoordinator(interval, fetchAll);
      await Promise.resolve(); // initial fetch

      const callsAfterInit = fetchAll.mock.calls.length;

      // At 300s interval, 90s should NOT fire
      vi.advanceTimersByTime(90_000);
      await Promise.resolve();
      expect(fetchAll.mock.calls.length).toBe(callsAfterInit);

      // Change interval to 60s — createEffect re-fires, timer restarts
      setInterval(60);
      await Promise.resolve(); // let effect run

      // Advance 61s — new 60s interval should fire
      vi.advanceTimersByTime(61_000);
      await Promise.resolve();
      expect(fetchAll.mock.calls.length).toBeGreaterThan(callsAfterInit);

      dispose();
    });

    randomSpy.mockRestore();
  });

  it("interval=0 disables auto-refresh (no setInterval)", async () => {
    const fetchAll = makeFetchAll();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");

    await createRoot(async (dispose) => {
      createPollCoordinator(makeGetInterval(0), fetchAll);
      await Promise.resolve(); // initial fetch

      // Advance a long time
      vi.advanceTimersByTime(600_000);
      await Promise.resolve();

      // setInterval should NOT have been called (interval=0 means no auto-poll)
      expect(setIntervalSpy).not.toHaveBeenCalled();

      // But initial fetch still happened
      expect(fetchAll).toHaveBeenCalledTimes(1);

      dispose();
    });

    setIntervalSpy.mockRestore();
  });

  it("exposes isRefreshing signal that is true during fetch", async () => {
    let resolvePromise!: () => void;
    const fetchAll = vi.fn(
      () =>
        new Promise<DashboardData>((resolve) => {
          resolvePromise = () => resolve(emptyData);
        })
    );

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);

      // During the in-flight fetch, isRefreshing should be true
      expect(coordinator.isRefreshing()).toBe(true);

      await Promise.resolve(); // flush microtasks so fetchAll is called
      resolvePromise();
      await Promise.resolve();
      await Promise.resolve(); // allow finally block to run

      expect(coordinator.isRefreshing()).toBe(false);
      dispose();
    });
  });

  it("exposes lastRefreshAt signal updated after each fetch", async () => {
    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      const before = Date.now();
      const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
      await Promise.resolve();
      await Promise.resolve();

      const after = Date.now();
      const refreshAt = coordinator.lastRefreshAt();
      expect(refreshAt).not.toBeNull();
      expect(refreshAt!.getTime()).toBeGreaterThanOrEqual(before);
      expect(refreshAt!.getTime()).toBeLessThanOrEqual(after + 10);
      dispose();
    });
  });

  // ── qa-3: fetchAll rejection pushes error and clears isRefreshing ────────────

  it("pushes error to pushError and clears isRefreshing when fetchAll rejects", async () => {
    mockPushError.mockClear();
    const fetchAll = vi.fn().mockRejectedValue(new Error("fetch blew up"));

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);

      // isRefreshing should be true immediately (fetch in flight)
      expect(coordinator.isRefreshing()).toBe(true);

      // Let the rejection propagate through the catch block
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(coordinator.isRefreshing()).toBe(false);
      expect(mockPushError).toHaveBeenCalledWith(
        "poll",
        "fetch blew up",
        true
      );
      dispose();
    });
  });

  // ── qa-4: Concurrent doFetch guard — second call while first is in-flight ───

  it("concurrent doFetch guard: second manualRefresh while first is in-flight queues a force retry", async () => {
    const resolvers: Array<() => void> = [];
    const fetchAll = vi.fn(
      () =>
        new Promise<DashboardData>((resolve) => {
          resolvers.push(() => resolve(emptyData));
        })
    );

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);

      // First fetch is in-flight (unresolved)
      expect(coordinator.isRefreshing()).toBe(true);
      await Promise.resolve(); // flush microtasks so fetchAll is called
      expect(fetchAll).toHaveBeenCalledTimes(1);

      // Trigger a second fetch while the first is still in-flight
      coordinator.manualRefresh();
      await Promise.resolve();

      // Guard should prevent a second concurrent invocation — pendingForce queued instead
      expect(fetchAll).toHaveBeenCalledTimes(1);

      // Resolve the first fetch — the finally block fires the queued force retry
      resolvers[0]();
      await flushPromises();

      // The force retry should now be in-flight (fetchAll called twice)
      expect(fetchAll).toHaveBeenCalledTimes(2);
      expect(coordinator.isRefreshing()).toBe(true);

      // Resolve the second (forced) fetch
      resolvers[1]();
      await flushPromises();

      expect(coordinator.isRefreshing()).toBe(false);
      dispose();
    });
  });

  // ── qa-3b: reconciliation — resolved error is dismissed ───────────────────────

  it("dismisses resolved errors: source in previous cycle but not pushed in current cycle", async () => {
    mockPushError.mockClear();
    mockDismissNotificationBySource.mockClear();

    // Simulate "graphql" was present in previous cycle
    mockGetNotifications.mockReturnValue([
      { id: "n1", source: "graphql", message: "Rate limited", timestamp: Date.now(), retryable: true, severity: "error" as const, read: false },
    ]);
    // endCycleTracking returns only "poll" — "graphql" was NOT pushed this cycle
    mockEndCycleTracking.mockReturnValue(new Set(["poll"]));

    const fetchAll = vi.fn().mockResolvedValue(emptyData);

    await createRoot(async (dispose) => {
      createPollCoordinator(makeGetInterval(0), fetchAll);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(mockDismissNotificationBySource).toHaveBeenCalledWith("graphql");
      dispose();
    });

    mockGetNotifications.mockReturnValue([]);
    mockEndCycleTracking.mockReturnValue(new Set());
  });

  // ── qa-3c: reconciliation — persistent error not dismissed ────────────────────

  it("does not dismiss persistent errors pushed in both cycles", async () => {
    mockDismissNotificationBySource.mockClear();

    // "graphql" in previous cycle
    mockGetNotifications.mockReturnValue([
      { id: "n1", source: "graphql", message: "Rate limited", timestamp: Date.now(), retryable: true, severity: "error" as const, read: false },
    ]);
    // endCycleTracking includes "graphql" — it was pushed this cycle too
    mockEndCycleTracking.mockReturnValue(new Set(["graphql"]));

    const fetchAll = vi.fn().mockResolvedValue(emptyData);

    await createRoot(async (dispose) => {
      createPollCoordinator(makeGetInterval(0), fetchAll);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(mockDismissNotificationBySource).not.toHaveBeenCalledWith("graphql");
      dispose();
    });

    mockGetNotifications.mockReturnValue([]);
    mockEndCycleTracking.mockReturnValue(new Set());
  });


  // ── qa-11: Jitter test with fixed Math.random to make interval deterministic ──

  it("fires at the configured interval with deterministic jitter (Math.random = 0)", async () => {
    // Math.random() = 0 → jitter = (0 * 2 - 1) * 30_000 = -30_000
    // withJitter(60_000) = max(60_000 + (-30_000), 1000) = 30_000ms
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      createPollCoordinator(makeGetInterval(60), fetchAll);
      await flushPromises(); // initial fetch

      const callsAfterInit = fetchAll.mock.calls.length;

      // Advance exactly past the deterministic 30s interval
      vi.advanceTimersByTime(30_001);
      await flushPromises();

      expect(fetchAll.mock.calls.length).toBe(callsAfterInit + 1);
      dispose();
    });

    randomSpy.mockRestore();
  });

  it("destroy() stops future fetches and removes visibility listener", async () => {
    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(60), fetchAll);
      await Promise.resolve(); // initial fetch

      const callsAfterInit = fetchAll.mock.calls.length;

      coordinator.destroy();

      // Advance past the interval — no fetch should fire
      vi.advanceTimersByTime(90_000);
      await Promise.resolve();
      expect(fetchAll.mock.calls.length).toBe(callsAfterInit);

      // Visibility change should not trigger a fetch either
      setDocumentVisible(false);
      vi.advanceTimersByTime(130_000);
      setDocumentVisible(true);
      await Promise.resolve();
      expect(fetchAll.mock.calls.length).toBe(callsAfterInit);

      // Manual refresh should also be blocked (doFetch checks destroyed flag)
      coordinator.manualRefresh();
      await Promise.resolve();
      expect(fetchAll.mock.calls.length).toBe(callsAfterInit);

      dispose();
    });
  });

  it("destroy() clears pendingForce: queued retry does not fire after destroy", async () => {
    const resolvers: Array<() => void> = [];
    const fetchAll = vi.fn(
      () =>
        new Promise<DashboardData>((resolve) => {
          resolvers.push(() => resolve(emptyData));
        })
    );

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);

      await Promise.resolve();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      coordinator.manualRefresh();
      await Promise.resolve();

      expect(fetchAll).toHaveBeenCalledTimes(1);

      coordinator.destroy();

      resolvers[0]();
      await flushPromises();

      expect(fetchAll).toHaveBeenCalledTimes(1);

      dispose();
    });
  });

  it("fetchRateLimitDetails is called exactly once per doFetch cycle", async () => {
    const fetchRateLimitDetailsSpy = vi.mocked(githubMod.fetchRateLimitDetails);
    fetchRateLimitDetailsSpy.mockClear();

    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      createPollCoordinator(makeGetInterval(0), fetchAll);
      await flushPromises();

      expect(fetchRateLimitDetailsSpy).toHaveBeenCalledTimes(1);
      dispose();
    });
  });

  it("fetchGitHubStatus is called once on initial mount", async () => {
    const fetchGitHubStatusSpy = vi.mocked(githubStatusMod.fetchGitHubStatus);
    fetchGitHubStatusSpy.mockClear();

    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      createPollCoordinator(makeGetInterval(0), fetchAll);
      await flushPromises();

      expect(fetchGitHubStatusSpy).toHaveBeenCalledTimes(1);
      dispose();
    });
  });

  it("manualRefresh() triggers another fetchGitHubStatus call", async () => {
    const fetchGitHubStatusSpy = vi.mocked(githubStatusMod.fetchGitHubStatus);
    fetchGitHubStatusSpy.mockClear();

    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
      await flushPromises();
      expect(fetchGitHubStatusSpy).toHaveBeenCalledTimes(1);

      coordinator.manualRefresh();
      await flushPromises();

      expect(fetchGitHubStatusSpy).toHaveBeenCalledTimes(2);
      dispose();
    });
  });

  it("checkForUpdate is called once per doFetch cycle", async () => {
    const checkForUpdateSpy = vi.mocked(versionMod.checkForUpdate);
    checkForUpdateSpy.mockClear();

    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
      await flushPromises();
      expect(checkForUpdateSpy).toHaveBeenCalledTimes(1);
      // Poll-driven checks are throttled so they stay off the boot path and don't repeat.
      expect(checkForUpdateSpy).toHaveBeenCalledWith({ throttled: true });

      coordinator.manualRefresh();
      await flushPromises();

      expect(checkForUpdateSpy).toHaveBeenCalledTimes(2);
      dispose();
    });
  });

  it("threads force = false on automatic polls and force = true on manualRefresh()", async () => {
    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
      await flushPromises();

      expect(fetchAll).toHaveBeenCalledTimes(1);
      expect(fetchAll).toHaveBeenLastCalledWith(false);

      coordinator.manualRefresh();
      await flushPromises();

      expect(fetchAll).toHaveBeenCalledTimes(2);
      expect(fetchAll).toHaveBeenLastCalledWith(true);
      dispose();
    });
  });

  it("cancels pending wake grace timer on re-hide (preserving hiddenAt), manualRefresh(), and destroy()", async () => {
    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      // Hide > 2m, become visible, then re-hide within WAKE_GRACE_MS
      setDocumentVisible(false);
      vi.advanceTimersByTime(130_000);
      setDocumentVisible(true);
      vi.advanceTimersByTime(500);
      setDocumentVisible(false);

      // Advancing past WAKE_GRACE_MS while hidden does not fire catch-up
      vi.advanceTimersByTime(WAKE_GRACE_MS + 1_000);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      // Becoming visible again still remembers the >2m hiddenAt obligation
      setDocumentVisible(true);
      vi.advanceTimersByTime(WAKE_GRACE_MS);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(2);

      // manualRefresh() during wake grace window cancels pending wake timer
      setDocumentVisible(false);
      vi.advanceTimersByTime(130_000);
      setDocumentVisible(true);
      vi.advanceTimersByTime(500);
      coordinator.manualRefresh();
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(3);
      expect(fetchAll).toHaveBeenLastCalledWith(true);

      // Elapsing the remainder of WAKE_GRACE_MS must NOT fire a duplicate fetch
      vi.advanceTimersByTime(WAKE_GRACE_MS + 500);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(3);

      // destroy() during wake grace window cancels pending wake timer
      setDocumentVisible(false);
      vi.advanceTimersByTime(130_000);
      setDocumentVisible(true);
      vi.advanceTimersByTime(500);
      coordinator.destroy();
      vi.advanceTimersByTime(WAKE_GRACE_MS + 500);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(3);

      dispose();
    });
  });

  it("skips automatic polls and wake catch-up while navigator.onLine === false and recovers after ONLINE_RECOVERY_GRACE_MS on 'online' event", async () => {
    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(60), fetchAll);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      // Go offline
      Object.defineProperty(navigator, "onLine", {
        value: false,
        writable: true,
        configurable: true,
      });

      // Interval tick while offline is skipped
      vi.advanceTimersByTime(95_000);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      // Wake catch-up while offline is also skipped
      setDocumentVisible(false);
      vi.advanceTimersByTime(130_000);
      setDocumentVisible(true);
      vi.advanceTimersByTime(WAKE_GRACE_MS);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      // Restore online state and fire window 'online' event
      Object.defineProperty(navigator, "onLine", {
        value: true,
        writable: true,
        configurable: true,
      });
      window.dispatchEvent(new Event("online"));

      // Does not fire before ONLINE_RECOVERY_GRACE_MS (1_500ms)
      vi.advanceTimersByTime(ONLINE_RECOVERY_GRACE_MS - 100);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(100);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(2);

      // Manual refresh (force = true) still runs even if navigator.onLine is false
      Object.defineProperty(navigator, "onLine", {
        value: false,
        writable: true,
        configurable: true,
      });
      coordinator.manualRefresh();
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(3);

      dispose();
    });
  });

  it("implements 3-Tier backfill-batch-* escalation, retains Tier 1 across search failures only while PRs are degraded, and auto-dismisses on clean poll", async () => {
    const enrichedPR = makePullRequest({ id: 1, enriched: true, checkStatus: "success" });
    const unenrichedPR = makePullRequest({ id: 2, enriched: false, checkStatus: null });
    const backfillErr = {
      repo: "backfill-batch-1/1",
      statusCode: null,
      message: "Failed to fetch",
      retryable: true,
    };

    let nextResult: DashboardData = {
      issues: [],
      pullRequests: [enrichedPR],
      workflowRuns: [],
      errors: [backfillErr],
    };
    const fetchAll = vi.fn(async () => nextResult);

    await createRoot(async (dispose) => {
      // Poll 1 (failure #1 with all PRs enriched via cache/fallback): Tier 0 silent
      const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
      await flushPromises();

      expect(mockPushError).not.toHaveBeenCalled();
      expect(mockPushNotification).not.toHaveBeenCalled();

      // Poll 2 (failure #2 with all PRs enriched): Tier 0 silent
      coordinator.manualRefresh();
      await flushPromises();
      expect(mockPushError).not.toHaveBeenCalled();
      expect(mockPushNotification).not.toHaveBeenCalled();

      // Poll 3 (failure #3 consecutive): escalates to Tier 1 silentToast warning
      coordinator.manualRefresh();
      await flushPromises();
      expect(mockPushError).not.toHaveBeenCalled();
      expect(mockPushNotification).toHaveBeenCalledWith(
        PR_ENRICHMENT_NOTIFICATION_SOURCE,
        PR_ENRICHMENT_DEGRADED_MESSAGE,
        "warning",
        true,
        undefined,
        { silentToast: true }
      );

      // Poll 4: light-search total failure (pullRequests: [], errors: [light-batch-1/1])
      // Surfaces 'light-batch-1/1' via pushError; with no degraded PRs on screen the
      // 'pr-enrichment' warning is not re-pushed (cycle tracking then dismisses it)
      mockPushNotification.mockClear();
      mockPushError.mockClear();
      mockGetNotifications.mockReturnValue([
        {
          id: "n-pr",
          source: PR_ENRICHMENT_NOTIFICATION_SOURCE,
          message: PR_ENRICHMENT_DEGRADED_MESSAGE,
          timestamp: Date.now(),
          retryable: true,
          severity: "warning",
          read: false,
          silentToast: true,
        },
      ]);
      mockEndCycleTracking.mockReturnValue(
        new Set(["light-batch-1/1", PR_ENRICHMENT_NOTIFICATION_SOURCE])
      );
      nextResult = {
        issues: [],
        pullRequests: [],
        workflowRuns: [],
        errors: [{ repo: "light-batch-1/1", statusCode: 500, message: "Server Error", retryable: true }],
      };
      coordinator.manualRefresh();
      await flushPromises();
      expect(mockPushError).toHaveBeenCalledWith("light-batch-1/1", "Server Error", true);
      expect(mockPushNotification).not.toHaveBeenCalled();

      // Partial light-search failure with only enriched PRs: warning not re-pushed either
      mockPushError.mockClear();
      nextResult = {
        issues: [],
        pullRequests: [enrichedPR],
        workflowRuns: [],
        errors: [{ repo: "light-batch-2/2", statusCode: 502, message: "Bad Gateway", retryable: true }],
      };
      coordinator.manualRefresh();
      await flushPromises();
      expect(mockPushError).toHaveBeenCalledWith("light-batch-2/2", "Bad Gateway", true);
      expect(mockPushNotification).not.toHaveBeenCalled();

      // Partial light-search failure that leaves a degraded PR: retains Tier 1 'pr-enrichment'
      mockPushNotification.mockClear();
      mockPushError.mockClear();
      nextResult = {
        issues: [],
        pullRequests: [enrichedPR, unenrichedPR],
        workflowRuns: [],
        errors: [{ repo: "light-batch-2/2", statusCode: 502, message: "Bad Gateway", retryable: true }],
      };
      coordinator.manualRefresh();
      await flushPromises();
      expect(mockPushError).toHaveBeenCalledWith("light-batch-2/2", "Bad Gateway", true);
      expect(mockPushNotification).toHaveBeenCalledWith(
        PR_ENRICHMENT_NOTIFICATION_SOURCE,
        PR_ENRICHMENT_DEGRADED_MESSAGE,
        "warning",
        true,
        undefined,
        { silentToast: true }
      );
      expect(mockDismissNotificationBySource).not.toHaveBeenCalledWith(
        PR_ENRICHMENT_NOTIFICATION_SOURCE
      );

      // Poll 5: clean poll with enriched PRs resets streak and auto-dismisses 'pr-enrichment'
      mockPushNotification.mockClear();
      mockPushError.mockClear();
      mockEndCycleTracking.mockReturnValue(new Set());
      nextResult = {
        issues: [],
        pullRequests: [enrichedPR],
        workflowRuns: [],
        errors: [],
      };
      coordinator.manualRefresh();
      await flushPromises();
      expect(mockPushNotification).not.toHaveBeenCalled();
      expect(mockDismissNotificationBySource).toHaveBeenCalledWith(
        PR_ENRICHMENT_NOTIFICATION_SOURCE
      );

      // Poll 6: cold-start failure #1 with an unenriched PR (enriched: false) escalates immediately to Tier 1
      mockGetNotifications.mockReturnValue([]);
      mockDismissNotificationBySource.mockClear();
      nextResult = {
        issues: [],
        pullRequests: [unenrichedPR],
        workflowRuns: [],
        errors: [backfillErr],
      };
      coordinator.manualRefresh();
      await flushPromises();
      expect(mockPushError).not.toHaveBeenCalled();
      expect(mockPushNotification).toHaveBeenCalledWith(
        PR_ENRICHMENT_NOTIFICATION_SOURCE,
        PR_ENRICHMENT_DEGRADED_MESSAGE,
        "warning",
        true,
        undefined,
        { silentToast: true }
      );

      // Poll 7: reset streak, then verify failure #1 with checkStatusStale: true also escalates immediately to Tier 1
      resetPollState();
      mockPushNotification.mockClear();
      const stalePR = makePullRequest({
        id: 3,
        repoFullName: "owner/repo",
        enriched: true,
        checkStatus: null,
        checkStatusStale: true,
      });
      nextResult = {
        issues: [],
        pullRequests: [stalePR],
        workflowRuns: [],
        errors: [backfillErr],
      };
      coordinator.manualRefresh();
      await flushPromises();
      expect(mockPushNotification).toHaveBeenCalledWith(
        PR_ENRICHMENT_NOTIFICATION_SOURCE,
        PR_ENRICHMENT_DEGRADED_MESSAGE,
        "warning",
        true,
        undefined,
        { silentToast: true }
      );

      // Poll 8: reset streak, then verify failure #1 with a non-retryable backfill error escalates immediately to Tier 1
      resetPollState();
      mockPushNotification.mockClear();
      nextResult = {
        issues: [],
        pullRequests: [enrichedPR],
        workflowRuns: [],
        errors: [{ ...backfillErr, statusCode: 403, retryable: false }],
      };
      coordinator.manualRefresh();
      await flushPromises();
      expect(mockPushNotification).toHaveBeenCalledWith(
        PR_ENRICHMENT_NOTIFICATION_SOURCE,
        PR_ENRICHMENT_DEGRADED_MESSAGE,
        "warning",
        true,
        undefined,
        { silentToast: true }
      );

      dispose();
    });
  });

  it("defers online recovery fetch when tab is hidden and catches up after WAKE_GRACE_MS on tab focus", async () => {
    await createRoot(async (dispose) => {
      const fetchAll = vi.fn().mockResolvedValue({
        issues: [],
        pullRequests: [],
        workflowRuns: [],
        errors: [],
      });
      const coordinator = createPollCoordinator(() => 300, fetchAll);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      // Go offline and trigger an interval tick while offline so the 'online' listener registers
      Object.defineProperty(navigator, "onLine", {
        value: false,
        writable: true,
        configurable: true,
      });
      vi.advanceTimersByTime(360_000);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      // Hide tab (< 2m) before online recovery fires
      setDocumentVisible(false);
      Object.defineProperty(navigator, "onLine", {
        value: true,
        writable: true,
        configurable: true,
      });
      window.dispatchEvent(new Event("online"));
      vi.advanceTimersByTime(ONLINE_RECOVERY_GRACE_MS);
      await flushPromises();
      // Should NOT fetch while hidden, but should backdate hiddenAt
      expect(fetchAll).toHaveBeenCalledTimes(1);

      // Become visible 5 seconds later (< 2m since last hide, but backdated by online recovery)
      vi.advanceTimersByTime(5_000);
      setDocumentVisible(true);
      vi.advanceTimersByTime(WAKE_GRACE_MS);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(2);

      // Go offline again, fire 'online', then flap back to offline before ONLINE_RECOVERY_GRACE_MS elapses
      Object.defineProperty(navigator, "onLine", {
        value: false,
        writable: true,
        configurable: true,
      });
      vi.advanceTimersByTime(360_000);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(2);

      window.dispatchEvent(new Event("online"));
      vi.advanceTimersByTime(ONLINE_RECOVERY_GRACE_MS);
      await flushPromises();
      // Still offline -> did not fetch, but re-registered 'online' listener
      expect(fetchAll).toHaveBeenCalledTimes(2);

      // Now genuinely come back online -> second 'online' event triggers recovery fetch
      Object.defineProperty(navigator, "onLine", {
        value: true,
        writable: true,
        configurable: true,
      });
      window.dispatchEvent(new Event("online"));
      vi.advanceTimersByTime(ONLINE_RECOVERY_GRACE_MS);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(3);

      coordinator.destroy();
      dispose();
    });
  });

  it("treats StaleIdentityError from fetchAll as a silent no-op without pushing errors or dispatching notifications", async () => {
    const notificationsMod = await import("../../src/app/lib/notifications");
    vi.mocked(notificationsMod.detectNewItems).mockClear();
    vi.mocked(notificationsMod.dispatchNotifications).mockClear();
    mockPushError.mockClear();
    mockPushNotification.mockClear();

    const fetchAll = vi.fn().mockRejectedValue(new StaleIdentityError());

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
      await flushPromises();

      expect(fetchAll).toHaveBeenCalledTimes(1);
      expect(mockPushError).not.toHaveBeenCalled();
      expect(mockPushNotification).not.toHaveBeenCalled();
      expect(notificationsMod.detectNewItems).not.toHaveBeenCalled();
      expect(notificationsMod.dispatchNotifications).not.toHaveBeenCalled();
      expect(coordinator.isRefreshing()).toBe(false);

      coordinator.destroy();
      dispose();
    });
  });

  it("exits silently on epoch-mismatched raw 401 without pushing errors or calling captureException", async () => {
    const authMod = await import("../../src/app/stores/auth");
    const sentryMod = await import("../../src/app/lib/sentry-facade");
    vi.mocked(sentryMod.captureException).mockClear();
    mockPushError.mockClear();
    mockPushNotification.mockClear();

    const fetchAll = vi.fn().mockImplementation(async () => {
      authMod.expireToken();
      throw Object.assign(new Error("Bad credentials"), { status: 401 });
    });

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
      await flushPromises();

      expect(fetchAll).toHaveBeenCalledTimes(1);
      expect(mockPushError).not.toHaveBeenCalled();
      expect(mockPushNotification).not.toHaveBeenCalled();
      expect(sentryMod.captureException).not.toHaveBeenCalled();
      expect(coordinator.isRefreshing()).toBe(false);

      coordinator.destroy();
      dispose();
    });
  });

  it("preserved same-epoch 401 skips captureException, suppresses toast during outage, and pushes sanitized transient warning outside outage", async () => {
    const sentryMod = await import("../../src/app/lib/sentry-facade");
    const fetchAll = vi.fn().mockRejectedValue(Object.assign(new Error("Bad credentials"), { status: 401 }));

    // 1. Outage active -> manual refresh 401 suppresses error toast and skips captureException
    vi.mocked(sentryMod.captureException).mockClear();
    mockPushError.mockClear();
    setMockApiOutage(true);

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
      await flushPromises();
      coordinator.manualRefresh();
      await flushPromises();

      expect(fetchAll).toHaveBeenCalledTimes(1);
      expect(mockPushError).not.toHaveBeenCalled();
      expect(sentryMod.captureException).not.toHaveBeenCalled();

      coordinator.destroy();
      dispose();
    });

    // 2. Outside outage -> pushes sanitized transient warning and skips captureException
    vi.mocked(sentryMod.captureException).mockClear();
    mockPushError.mockClear();
    setMockApiOutage(false);

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
      await flushPromises();

      expect(mockPushError).toHaveBeenCalledWith(
        "poll",
        "GitHub authentication check failed temporarily — will retry",
        true
      );
      expect(sentryMod.captureException).not.toHaveBeenCalled();

      coordinator.destroy();
      dispose();
    });
  });

  it("pauses scheduled doFetch(false) during API outage, probes status, invokes onOutagePaused, and preserves notifications", async () => {
    setMockApiOutage(true);
    const fetchAll = makeFetchAll();
    const onOutagePaused = vi.fn();
    mockGetNotifications.mockReturnValue([
      { id: "n1", source: "owner/repo", message: "Existing", severity: "warning", timestamp: Date.now(), retryable: true, read: false },
    ]);

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(60), fetchAll, { onOutagePaused });
      await flushPromises();

      expect(githubStatusMod.fetchGitHubStatus).toHaveBeenCalledTimes(1);
      expect(onOutagePaused).toHaveBeenCalledTimes(1);
      expect(fetchAll).not.toHaveBeenCalled();
      expect(githubMod.fetchRateLimitDetails).not.toHaveBeenCalled();
      expect(coordinator.isRefreshing()).toBe(false);
      expect(mockDismissNotificationBySource).not.toHaveBeenCalled();

      coordinator.destroy();
      dispose();
    });
  });

  it("skips overlapping doFetch(false) triggers while statusProbeInFlight is true", async () => {
    setMockApiOutage(true);
    let resolveProbe!: () => void;
    vi.mocked(githubStatusMod.fetchGitHubStatus).mockImplementation(
      () => new Promise<void>((r) => { resolveProbe = r; }),
    );
    const fetchAll = makeFetchAll();
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5); // jitter = 0

    try {
      await createRoot(async (dispose) => {
        const coordinator = createPollCoordinator(makeGetInterval(60), fetchAll);
        await Promise.resolve();
        expect(githubStatusMod.fetchGitHubStatus).toHaveBeenCalledTimes(1);

        // Interval tick while first probe is still in flight
        vi.advanceTimersByTime(60_000);
        await Promise.resolve();
        expect(githubStatusMod.fetchGitHubStatus).toHaveBeenCalledTimes(1);

        resolveProbe();
        await flushPromises();
        expect(fetchAll).not.toHaveBeenCalled();

        coordinator.destroy();
        dispose();
      });
    } finally {
      randomSpy.mockRestore();
    }
  });

  it("auto-resumes fetchAll(false) on the same tick when fetchGitHubStatus clears outage without double-probing", async () => {
    setMockApiOutage(true);
    vi.mocked(githubStatusMod.fetchGitHubStatus).mockImplementation(async () => {
      setMockApiOutage(false);
    });
    const fetchAll = makeFetchAll();
    const onOutagePaused = vi.fn();

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(60), fetchAll, { onOutagePaused });
      await flushPromises();

      expect(githubStatusMod.fetchGitHubStatus).toHaveBeenCalledTimes(1);
      expect(onOutagePaused).not.toHaveBeenCalled();
      expect(fetchAll).toHaveBeenCalledTimes(1);
      expect(fetchAll).toHaveBeenCalledWith(false);

      coordinator.destroy();
      dispose();
    });
  });

  it("manual refresh doFetch(true) bypasses outage pause without invoking onOutagePaused", async () => {
    setMockApiOutage(true);
    const fetchAll = makeFetchAll();
    const onOutagePaused = vi.fn();

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(60), fetchAll, { onOutagePaused });
      await flushPromises();
      expect(fetchAll).not.toHaveBeenCalled();
      expect(onOutagePaused).toHaveBeenCalledTimes(1);

      vi.mocked(githubStatusMod.fetchGitHubStatus).mockClear();
      onOutagePaused.mockClear();

      coordinator.manualRefresh();
      await flushPromises();

      expect(fetchAll).toHaveBeenCalledTimes(1);
      expect(fetchAll).toHaveBeenCalledWith(true);
      expect(githubStatusMod.fetchGitHubStatus).toHaveBeenCalledTimes(1);
      expect(onOutagePaused).not.toHaveBeenCalled();

      coordinator.destroy();
      dispose();
    });
  });

  it("manual doFetch(true) during an awaiting statusProbeInFlight runs immediately and background tick does not double-fetch", async () => {
    setMockApiOutage(true);
    let resolveProbe!: () => void;
    vi.mocked(githubStatusMod.fetchGitHubStatus)
      .mockImplementationOnce(() => new Promise<void>((r) => { resolveProbe = r; }))
      .mockResolvedValue(undefined);
    const fetchAll = makeFetchAll();
    const onOutagePaused = vi.fn();

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(60), fetchAll, { onOutagePaused });
      await Promise.resolve();
      expect(githubStatusMod.fetchGitHubStatus).toHaveBeenCalledTimes(1);

      // Manual refresh invoked while background probe is still awaiting; completes first
      coordinator.manualRefresh();
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);
      expect(fetchAll).toHaveBeenCalledWith(true);

      // Now background probe resolves (even if outage cleared), background tick must not double-fetch
      setMockApiOutage(false);
      resolveProbe();
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);
      expect(onOutagePaused).not.toHaveBeenCalled();

      coordinator.destroy();
      dispose();
    });
  });

  describe("refreshInterval === 0 outage-recovery probe", () => {
    it("schedules 60s setTimeout (never setInterval), skips when hidden/offline, stops on recovery, and cleans up on destroy", async () => {
      const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
      setMockApiOutage(true);
      const fetchAll = makeFetchAll();

      try {
        await createRoot(async (dispose) => {
          const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
          await flushPromises();
          expect(setIntervalSpy).not.toHaveBeenCalled();
          expect(githubStatusMod.fetchGitHubStatus).toHaveBeenCalledTimes(1);
          expect(fetchAll).not.toHaveBeenCalled();

          // Hidden: 60s tick skips network call but re-arms
          setDocumentVisible(false);
          vi.advanceTimersByTime(60_000);
          await flushPromises();
          expect(githubStatusMod.fetchGitHubStatus).toHaveBeenCalledTimes(1);

          // Offline (while visible): 60s tick skips network call but re-arms
          setDocumentVisible(true);
          Object.defineProperty(navigator, "onLine", { value: false, writable: true, configurable: true });
          vi.advanceTimersByTime(60_000);
          await flushPromises();
          expect(githubStatusMod.fetchGitHubStatus).toHaveBeenCalledTimes(1);

          // Online + visible: 60s tick probes fetchGitHubStatus without calling fetchAll
          Object.defineProperty(navigator, "onLine", { value: true, writable: true, configurable: true });
          vi.advanceTimersByTime(60_000);
          await flushPromises();
          expect(githubStatusMod.fetchGitHubStatus).toHaveBeenCalledTimes(2);
          expect(fetchAll).not.toHaveBeenCalled();

          // Recovery: fetchGitHubStatus clears outage -> stops probing
          vi.mocked(githubStatusMod.fetchGitHubStatus).mockImplementationOnce(async () => {
            setMockApiOutage(false);
          });
          vi.advanceTimersByTime(60_000);
          await flushPromises();
          expect(githubStatusMod.fetchGitHubStatus).toHaveBeenCalledTimes(3);

          vi.advanceTimersByTime(120_000);
          await flushPromises();
          expect(githubStatusMod.fetchGitHubStatus).toHaveBeenCalledTimes(3);

          // Re-entering outage arms probe again; destroy() cleans it up
          setMockApiOutage(true);
          await Promise.resolve();
          coordinator.destroy();
          vi.advanceTimersByTime(120_000);
          await flushPromises();
          expect(githubStatusMod.fetchGitHubStatus).toHaveBeenCalledTimes(3);

          dispose();
        });
      } finally {
        setIntervalSpy.mockRestore();
      }
    });

    it("re-arms 60s timer when racing with manual doFetch(true) while outage persists", async () => {
      setMockApiOutage(true);
      let resolveProbe!: () => void;
      vi.mocked(githubStatusMod.fetchGitHubStatus)
        .mockImplementationOnce(() => new Promise<void>((r) => { resolveProbe = r; }))
        .mockResolvedValue(undefined);
      const fetchAll = makeFetchAll();

      await createRoot(async (dispose) => {
        const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
        await Promise.resolve();

        // Manual refresh races with initial awaiting doFetch(false) probe
        coordinator.manualRefresh();
        await flushPromises();
        expect(fetchAll).toHaveBeenCalledTimes(1);

        // Initial probe settles while outage still persists -> 60s timer must stay armed
        resolveProbe();
        await flushPromises();

        vi.mocked(githubStatusMod.fetchGitHubStatus).mockClear();
        vi.advanceTimersByTime(60_000);
        await flushPromises();
        expect(githubStatusMod.fetchGitHubStatus).toHaveBeenCalledTimes(1);

        coordinator.destroy();
        dispose();
      });
    });

    it("re-arms 60s timer when a runOutageProbe() tick overlaps an in-flight statusProbeInFlight", async () => {
      setMockApiOutage(true);
      let resolveProbe!: () => void;
      vi.mocked(githubStatusMod.fetchGitHubStatus)
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(() => new Promise<void>((r) => { resolveProbe = r; }))
        .mockResolvedValue(undefined);
      const fetchAll = makeFetchAll();

      await createRoot(async (dispose) => {
        const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
        await flushPromises(); // initial doFetch(false) completes & schedules 60s probe

        // Trigger a second doFetch(false) via visibility wake that leaves statusProbeInFlight = true
        setDocumentVisible(false);
        vi.advanceTimersByTime(125_000);
        setDocumentVisible(true);
        // Wake timer is WAKE_GRACE_MS (2s), while the 60s outage probe is already scheduled at t=60s.
        // Wait: instead, let's advance to t=60s? No, wake fires at 2s.
        // At t=125s + 2s, wake fires doFetch(false) -> starts probe #2 (hangs).
        // Actually, the 60s timer fired at t=60s while hidden (skipped & re-armed for t=120s),
        // then at t=180s it fires while probe #2 is still in flight!
        vi.advanceTimersByTime(2_000);
        await Promise.resolve(); // probe #2 now in flight
        expect(githubStatusMod.fetchGitHubStatus).toHaveBeenCalledTimes(2);

        // Advance past the next 60s outage probe tick while probe #2 is still in flight
        vi.advanceTimersByTime(60_000);
        await Promise.resolve();
        // Should not start a 3rd overlapping probe, AND must re-arm the 60s timer
        expect(githubStatusMod.fetchGitHubStatus).toHaveBeenCalledTimes(2);

        resolveProbe();
        await flushPromises();

        // Next 60s tick fires probe #3 (proving the timer was re-armed)
        vi.advanceTimersByTime(60_000);
        await flushPromises();
        expect(githubStatusMod.fetchGitHubStatus).toHaveBeenCalledTimes(3);

        coordinator.destroy();
        dispose();
      });
    });

    it("skips automatic polls and manualRefresh() during a GraphQL secondary rate limit cooldown, showing the time remaining", async () => {
      recordSecondaryRateLimit("graphql", 60);
      const fetchAll = makeFetchAll();
      const onRateLimitPaused = vi.fn();

      try {
        await createRoot(async (dispose) => {
          const coordinator = createPollCoordinator(makeGetInterval(30), fetchAll, { onRateLimitPaused });
          try {
            await flushPromises();

            // Initial automatic fetch skipped; with nothing loaded yet, the pause is explained
            // and the dashboard's loading state is released.
            expect(fetchAll).not.toHaveBeenCalled();
            expect(onRateLimitPaused).toHaveBeenCalledTimes(1);
            expect(mockPushNotification).toHaveBeenCalledWith(
              "rate-limit",
              expect.stringMatching(/refresh available in \d+s/),
              "warning",
              true,
            );
            mockPushNotification.mockClear();

            // Manual refresh honors the cooldown: no fetch, cooldown intact, time remaining shown
            coordinator.manualRefresh();
            await flushPromises();
            expect(fetchAll).not.toHaveBeenCalled();
            expect(isSecondaryRateLimited("graphql")).toBe(true);
            expect(mockPushNotification).toHaveBeenCalledWith(
              "rate-limit",
              expect.stringMatching(/refresh available in \d+s/),
              "warning",
              true,
            );
          } finally {
            coordinator.destroy();
            dispose();
          }
        });
      } finally {
        resetSecondaryRateLimit();
      }
    });

    it("collapses every secondary-rate-limit error into one rate-limit warning, while other errors keep one entry per source", () => {
      mockPushError.mockClear();
      mockPushNotification.mockClear();
      const paused = "GitHub secondary rate limit active — pausing search requests until cooldown expires";
      pushApiErrors([
        { repo: "light-batch-1/3", statusCode: 403, message: "You have exceeded a secondary rate limit", retryable: false },
        { repo: "light-batch-2/3", statusCode: 403, message: paused, retryable: false },
        { repo: "light-batch-3/3", statusCode: 403, message: paused, retryable: false },
        { repo: "tracked-user:alice", statusCode: 403, message: paused, retryable: false },
        { repo: "workflow-runs", statusCode: 403, message: "GitHub secondary rate limit active — pausing workflow run fetches until cooldown expires", retryable: false },
        { repo: "org/a", statusCode: 502, message: "Bad Gateway", retryable: true },
        { repo: "org/b", statusCode: 502, message: "Bad Gateway", retryable: true },
      ]);

      expect(mockPushError.mock.calls.map((c) => c[0])).toEqual(["org/a", "org/b"]);
      expect(mockPushNotification).toHaveBeenCalledTimes(1);
      // No cooldown active in this test, so the message has no countdown.
      expect(mockPushNotification).toHaveBeenCalledWith("rate-limit", rateLimitSkippedMessage(0), "warning", true);
      expect(rateLimitSkippedMessage(59_200)).toMatch(/will load in 60s$/);
    });

    it("collapses HTTP 429 generic Too Many Requests tagged as secondaryRateLimit while keeping primary-quota 429 distinct", () => {
      mockPushError.mockClear();
      mockPushNotification.mockClear();
      pushApiErrors([
        { repo: "workflow-runs", statusCode: 429, message: "Too Many Requests", retryable: false, secondaryRateLimit: true },
        { repo: "light-batch-1/2", statusCode: 429, message: "Too Many Requests", retryable: false, secondaryRateLimit: true },
        { repo: "org/primary", statusCode: 429, message: "API rate limit exceeded", retryable: false },
      ]);

      expect(mockPushError.mock.calls).toEqual([["org/primary", "API rate limit exceeded", false]]);
      expect(mockPushNotification).toHaveBeenCalledTimes(1);
      expect(mockPushNotification).toHaveBeenCalledWith("rate-limit", rateLimitSkippedMessage(0), "warning", true);
    });

    it("shows one rate-limit warning when a poll cycle's fetchAll resolves with rate-limit errors under several repo labels", async () => {
      mockPushError.mockClear();
      mockPushNotification.mockClear();
      const paused = "GitHub secondary rate limit active — pausing search requests until cooldown expires";
      const fetchAll = makeFetchAll(() => Promise.resolve({
        ...emptyData,
        errors: [
          { repo: "light-batch-1/3", statusCode: 403, message: paused, retryable: false },
          { repo: "light-batch-2/3", statusCode: 403, message: paused, retryable: false },
          { repo: "tracked-user:alice", statusCode: 403, message: paused, retryable: false },
        ],
      }));

      await createRoot(async (dispose) => {
        const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
        await flushPromises();

        expect(fetchAll).toHaveBeenCalledTimes(1);
        expect(mockPushError.mock.calls.filter((c) => c[1] === paused)).toHaveLength(0);
        expect(mockPushNotification.mock.calls.filter((c) => c[0] === "rate-limit")).toEqual([
          ["rate-limit", rateLimitSkippedMessage(0), "warning", true],
        ]);

        coordinator.destroy();
        dispose();
      });
    });

    it("keeps the automatic schedule when manualRefresh() is blocked by the GraphQL cooldown", async () => {
      vi.useFakeTimers();
      recordSecondaryRateLimit("graphql", 250);
      const fetchAll = makeFetchAll();

      try {
        await createRoot(async (dispose) => {
          // 300s interval: the first automatic tick lands at 270–330s (±30s jitter).
          const coordinator = createPollCoordinator(makeGetInterval(300), fetchAll);
          try {
            await flushPromises();
            expect(fetchAll).not.toHaveBeenCalled();

            vi.advanceTimersByTime(200_000);
            const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
            coordinator.manualRefresh(); // blocked: cooldown runs until 250s
            await flushPromises();
            expect(fetchAll).not.toHaveBeenCalled();
            // Blocked manualRefresh() must not push the 300s interval timer out from 200s.
            expect(
              setTimeoutSpy.mock.calls.some(([, ms]) => typeof ms === "number" && ms >= 270_000),
            ).toBe(false);
            setTimeoutSpy.mockRestore();

            // By 340s: the end-of-pause refresh (~251s) ran and reset the next automatic
            // tick to ~521–581s so we do not fire a duplicate back-to-back poll.
            await vi.advanceTimersByTimeAsync(140_000);
            expect(fetchAll).toHaveBeenCalledTimes(1);
            expect(fetchAll).toHaveBeenCalledWith(false);

            // By 582s: the rescheduled automatic tick after the 251s recovery fires.
            await vi.advanceTimersByTimeAsync(242_000);
            expect(fetchAll).toHaveBeenCalledTimes(2);
          } finally {
            coordinator.destroy();
            dispose();
          }
        });
      } finally {
        resetSecondaryRateLimit();
        vi.useRealTimers();
      }
    });

    it("refreshes once the GraphQL cooldown ends even when automatic refresh is Off", async () => {
      vi.useFakeTimers();
      recordSecondaryRateLimit("graphql", 90);
      const fetchAll = makeFetchAll();

      try {
        await createRoot(async (dispose) => {
          const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
          try {
            await flushPromises();
            expect(fetchAll).not.toHaveBeenCalled();

            await vi.advanceTimersByTimeAsync(85_000);
            expect(fetchAll).not.toHaveBeenCalled();

            await vi.advanceTimersByTimeAsync(10_000);
            expect(fetchAll).toHaveBeenCalledTimes(1);
            expect(fetchAll).toHaveBeenCalledWith(false);
          } finally {
            coordinator.destroy();
            dispose();
          }
        });
      } finally {
        resetSecondaryRateLimit();
        vi.useRealTimers();
      }
    });

    it("runs manualRefresh() normally once the GraphQL cooldown has expired", async () => {
      vi.useFakeTimers();
      recordSecondaryRateLimit("graphql", 30);
      const fetchAll = makeFetchAll();

      try {
        await createRoot(async (dispose) => {
          const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
          await flushPromises();
          expect(fetchAll).not.toHaveBeenCalled();

          vi.advanceTimersByTime(30_000);
          coordinator.manualRefresh();
          await flushPromises();
          expect(fetchAll).toHaveBeenCalledTimes(1);
          expect(fetchAll).toHaveBeenCalledWith(true);

          coordinator.destroy();
          dispose();
        });
      } finally {
        resetSecondaryRateLimit();
        vi.useRealTimers();
      }
    });

    it("does not pause the full poll for a REST-only cooldown", async () => {
      recordSecondaryRateLimit("rest", 60);
      const fetchAll = makeFetchAll();

      try {
        await createRoot(async (dispose) => {
          const coordinator = createPollCoordinator(makeGetInterval(30), fetchAll);
          await flushPromises();
          expect(fetchAll).toHaveBeenCalledTimes(1);

          coordinator.destroy();
          dispose();
        });
      } finally {
        resetSecondaryRateLimit();
      }
    });

    it("arms and extends recovery refresh when fetchAll itself trips a GraphQL cooldown with auto-refresh Off", async () => {
      vi.useFakeTimers();
      let calls = 0;
      const fetchAll = makeFetchAll(async () => {
        calls++;
        if (calls === 1) {
          recordSecondaryRateLimit("graphql", 30);
          // A second concurrent request extending Retry-After pushes recovery to 60s.
          recordSecondaryRateLimit("graphql", 60);
        }
        return emptyData;
      });

      try {
        await createRoot(async (dispose) => {
          const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
          try {
            await flushPromises();
            expect(fetchAll).toHaveBeenCalledTimes(1);

            // Original 30s deadline passes without firing because cooldown was extended to 60s.
            await vi.advanceTimersByTimeAsync(35_000);
            expect(fetchAll).toHaveBeenCalledTimes(1);

            // Extended 60s + 1s buffer triggers automatic recovery refresh.
            await vi.advanceTimersByTimeAsync(27_000);
            expect(fetchAll).toHaveBeenCalledTimes(2);
          } finally {
            coordinator.destroy();
            dispose();
          }
        });
      } finally {
        resetSecondaryRateLimit();
        vi.useRealTimers();
      }
    });

    it("arms recovery refresh for REST-only cooldowns (both pre-existing and tripped mid-fetch) with auto-refresh Off", async () => {
      vi.useFakeTimers();
      recordSecondaryRateLimit("rest", 40);
      const fetchAll = makeFetchAll();

      try {
        await createRoot(async (dispose) => {
          const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
          try {
            await flushPromises();
            expect(fetchAll).toHaveBeenCalledTimes(1);

            await vi.advanceTimersByTimeAsync(39_000);
            expect(fetchAll).toHaveBeenCalledTimes(1);

            await vi.advanceTimersByTimeAsync(3_000);
            expect(fetchAll).toHaveBeenCalledTimes(2);

            // A REST cooldown tripped during a later fetch also arms recovery.
            recordSecondaryRateLimit("rest", 25);
            await vi.advanceTimersByTimeAsync(27_000);
            expect(fetchAll).toHaveBeenCalledTimes(3);

            // When GraphQL has a shorter cooldown than REST, refresh once GraphQL clears
            // and then re-arm for the remaining REST cooldown.
            recordSecondaryRateLimit("graphql", 20);
            recordSecondaryRateLimit("rest", 60);
            await vi.advanceTimersByTimeAsync(22_000);
            expect(fetchAll).toHaveBeenCalledTimes(4);
            await vi.advanceTimersByTimeAsync(41_000);
            expect(fetchAll).toHaveBeenCalledTimes(5);
          } finally {
            coordinator.destroy();
            dispose();
          }
        });
      } finally {
        resetSecondaryRateLimit();
        vi.useRealTimers();
      }
    });

    it("queues a recovery refresh when the rate-limit retry timer fires while a refresh is still in flight", async () => {
      vi.useFakeTimers();
      let resolveFirst!: (data: DashboardData) => void;
      let calls = 0;
      const fetchAll = makeFetchAll(() => {
        calls++;
        if (calls === 1) {
          recordSecondaryRateLimit("rest", 10);
          return new Promise<DashboardData>((resolve) => { resolveFirst = resolve; });
        }
        return Promise.resolve(emptyData);
      });

      try {
        await createRoot(async (dispose) => {
          const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
          try {
            await flushPromises();
            expect(fetchAll).toHaveBeenCalledTimes(1);

            // Cooldown + 1s buffer expires while the first fetch is still in flight.
            await vi.advanceTimersByTimeAsync(12_000);
            expect(fetchAll).toHaveBeenCalledTimes(1);

            // Completing the in-flight fetch drains pendingRateLimitRecovery immediately.
            resolveFirst(emptyData);
            await flushPromises();
            expect(fetchAll).toHaveBeenCalledTimes(2);
          } finally {
            coordinator.destroy();
            dispose();
          }
        });
      } finally {
        resetSecondaryRateLimit();
        vi.useRealTimers();
      }
    });

    it("defers pendingRateLimitRecovery when hidden and clears it when a newer cooldown re-arms the timer", async () => {
      vi.useFakeTimers();
      let resolveFirst!: (data: DashboardData) => void;
      let calls = 0;
      const fetchAll = makeFetchAll(() => {
        calls++;
        if (calls === 1) {
          recordSecondaryRateLimit("rest", 10);
          return new Promise<DashboardData>((resolve) => { resolveFirst = resolve; });
        }
        return Promise.resolve(emptyData);
      });

      try {
        await createRoot(async (dispose) => {
          const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
          try {
            await flushPromises();
            expect(fetchAll).toHaveBeenCalledTimes(1);

            // First retry timer fires while fetchAll is in flight (sets pendingRateLimitRecovery = true).
            await vi.advanceTimersByTimeAsync(12_000);
            expect(fetchAll).toHaveBeenCalledTimes(1);

            // A newer REST cooldown re-arms the timer and must clear stale pendingRateLimitRecovery.
            recordSecondaryRateLimit("rest", 60);
            resolveFirst(emptyData);
            await flushPromises();
            expect(fetchAll).toHaveBeenCalledTimes(1);

            // Switch to hidden before the new 60s timer fires: should not poll in background.
            setDocumentVisible(false);
            await vi.advanceTimersByTimeAsync(62_000);
            expect(fetchAll).toHaveBeenCalledTimes(1);

            // Returning to visible triggers the wake catch-up fetch.
            setDocumentVisible(true);
            await vi.advanceTimersByTimeAsync(WAKE_GRACE_MS + 100);
            expect(fetchAll).toHaveBeenCalledTimes(2);
          } finally {
            setDocumentVisible(true);
            coordinator.destroy();
            dispose();
          }
        });
      } finally {
        resetSecondaryRateLimit();
        vi.useRealTimers();
      }
    });

    it("does not run pendingRateLimitRecovery while tab became hidden before in-flight refresh finished", async () => {
      vi.useFakeTimers();
      let resolveFirst!: (data: DashboardData) => void;
      let calls = 0;
      const fetchAll = makeFetchAll(() => {
        calls++;
        if (calls === 1) {
          recordSecondaryRateLimit("rest", 10);
          return new Promise<DashboardData>((resolve) => { resolveFirst = resolve; });
        }
        return Promise.resolve(emptyData);
      });

      try {
        await createRoot(async (dispose) => {
          const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
          try {
            await flushPromises();
            expect(fetchAll).toHaveBeenCalledTimes(1);

            // Timer fires while visible and in-flight -> pendingRateLimitRecovery = true.
            await vi.advanceTimersByTimeAsync(12_000);
            expect(fetchAll).toHaveBeenCalledTimes(1);

            // Tab becomes hidden before fetchAll resolves -> finally must defer to wake catch-up.
            setDocumentVisible(false);
            resolveFirst(emptyData);
            await flushPromises();
            expect(fetchAll).toHaveBeenCalledTimes(1);

            // Returning to visible triggers wake catch-up fetch.
            setDocumentVisible(true);
            await vi.advanceTimersByTimeAsync(WAKE_GRACE_MS + 100);
            expect(fetchAll).toHaveBeenCalledTimes(2);
          } finally {
            setDocumentVisible(true);
            coordinator.destroy();
            dispose();
          }
        });
      } finally {
        resetSecondaryRateLimit();
        vi.useRealTimers();
      }
    });

    it("recovers skipped workflow runs when a pre-existing REST cooldown expires while the initial fetch is still in flight", async () => {
      vi.useFakeTimers();
      recordSecondaryRateLimit("rest", 10);
      let resolveFirst!: (data: DashboardData) => void;
      let calls = 0;
      const fetchAll = makeFetchAll(() => {
        calls++;
        if (calls === 1) {
          return new Promise<DashboardData>((resolve) => { resolveFirst = resolve; });
        }
        return Promise.resolve(emptyData);
      });

      try {
        await createRoot(async (dispose) => {
          const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
          try {
            await flushPromises();
            expect(fetchAll).toHaveBeenCalledTimes(1);

            // Pre-existing REST cooldown expires while fetchAll is still running.
            await vi.advanceTimersByTimeAsync(12_000);
            expect(isSecondaryRateLimited("rest")).toBe(false);
            expect(fetchAll).toHaveBeenCalledTimes(1);

            // Resolving the initial fetch drains pendingRateLimitRecovery so workflow runs reload.
            resolveFirst(emptyData);
            await flushPromises();
            expect(fetchAll).toHaveBeenCalledTimes(2);
          } finally {
            coordinator.destroy();
            dispose();
          }
        });
      } finally {
        resetSecondaryRateLimit();
        vi.useRealTimers();
      }
    });
  });

  describe("PAT expiry reminder checks", () => {
    it("doFetch() invokes checkPatExpiryReminder even when offline", async () => {
      mockConfig.authMethod = "pat";
      mockConfig.patExpiresAt = "2026-12-01";
      Object.defineProperty(navigator, "onLine", {
        value: false,
        writable: true,
        configurable: true,
      });
      const fetchAll = makeFetchAll();

      await createRoot(async (dispose) => {
        const coordinator = createPollCoordinator(makeGetInterval(60), fetchAll);
        await flushPromises();

        expect(mockCheckPatExpiryReminder).toHaveBeenCalledWith("pat", "2026-12-01");
        expect(fetchAll).not.toHaveBeenCalled();

        coordinator.destroy();
        dispose();
      });
    });

    it("doFetch() invokes checkPatExpiryReminder even when paused for a GitHub API outage", async () => {
      mockConfig.authMethod = "pat";
      mockConfig.patExpiresAt = "2026-11-28";
      setMockApiOutage(true);
      const fetchAll = makeFetchAll();

      await createRoot(async (dispose) => {
        const coordinator = createPollCoordinator(makeGetInterval(60), fetchAll);
        await flushPromises();

        expect(mockCheckPatExpiryReminder).toHaveBeenCalledWith("pat", "2026-11-28");
        expect(fetchAll).not.toHaveBeenCalled();

        coordinator.destroy();
        dispose();
      });
    });

    it("visibilitychange -> visible invokes checkPatExpiryReminder even when hidden < 2 minutes and in manual mode (refreshInterval === 0)", async () => {
      mockConfig.authMethod = "pat";
      mockConfig.patExpiresAt = "2026-11-27";
      const fetchAll = makeFetchAll();

      await createRoot(async (dispose) => {
        const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
        await flushPromises();
        mockCheckPatExpiryReminder.mockClear();
        fetchAll.mockClear();

        setDocumentVisible(false);
        vi.advanceTimersByTime(30_000); // hidden < 2 minutes
        setDocumentVisible(true);

        expect(mockCheckPatExpiryReminder).toHaveBeenCalledTimes(1);
        expect(mockCheckPatExpiryReminder).toHaveBeenCalledWith("pat", "2026-11-27");
        // Manual mode + < 2 min hidden must not trigger a network fetch
        expect(fetchAll).not.toHaveBeenCalled();

        coordinator.destroy();
        dispose();
      });
    });

    it("STRUCT-001: calls clearAuthOutageSuspension() on true -> false outage transition only when getGitHubStatus() is non-null", async () => {
      const fetchAll = makeFetchAll();

      // 1. Transition true -> false with non-null status -> calls clearAuthOutageSuspension()
      setMockApiOutage(true);
      vi.mocked(githubStatusMod.getGitHubStatus).mockReturnValue({
        indicator: "none",
        description: "All Systems Operational",
        affectedComponents: [],
      } as never);

      await createRoot(async (dispose) => {
        const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
        await flushPromises();
        expect(mockClearAuthOutageSuspension).not.toHaveBeenCalled();

        setMockApiOutage(false);
        expect(mockClearAuthOutageSuspension).toHaveBeenCalledTimes(1);

        coordinator.destroy();
        dispose();
      });

      // 2. Transition true -> false with null status (3-failure reset) -> does NOT call clearAuthOutageSuspension()
      mockClearAuthOutageSuspension.mockClear();
      setMockApiOutage(true);
      vi.mocked(githubStatusMod.getGitHubStatus).mockReturnValue(null);

      await createRoot(async (dispose) => {
        const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
        await flushPromises();

        setMockApiOutage(false);
        expect(mockClearAuthOutageSuspension).not.toHaveBeenCalled();

        coordinator.destroy();
        dispose();
      });
    });

    it("preserves wasApiOutage across transient status === null (3x githubstatus failure) and clears suspension when operational status returns", async () => {
      const fetchAll = makeFetchAll();
      const [mockStatus, setMockStatus] = createSignal<unknown>({
        indicator: "major",
        description: "Major Outage",
        affectedComponents: [],
      });

      setMockApiOutage(true);
      vi.mocked(githubStatusMod.getGitHubStatus).mockImplementation(() => mockStatus() as never);

      await createRoot(async (dispose) => {
        const coordinator = createPollCoordinator(makeGetInterval(0), fetchAll);
        await flushPromises();
        expect(mockClearAuthOutageSuspension).not.toHaveBeenCalled();

        // 3x githubstatus failure resets status to null and flips isGitHubApiOutage() to false
        setMockStatus(null);
        setMockApiOutage(false);
        expect(mockClearAuthOutageSuspension).not.toHaveBeenCalled();

        // When operational status later returns (non-null, currentOutage stays false),
        // suspension MUST clear because wasApiOutage was preserved across status === null
        setMockStatus({
          indicator: "none",
          description: "All Systems Operational",
          affectedComponents: [],
        });
        expect(mockClearAuthOutageSuspension).toHaveBeenCalledTimes(1);

        coordinator.destroy();
        dispose();
      });
    });
  });
});

describe("processBackfillErrors", () => {
  const backfillErr = { repo: "backfill-batch-1/1", statusCode: null, message: "Failed to fetch", retryable: true };
  const enrichedPR = makePullRequest({ id: 1, enriched: true, checkStatus: "success" });
  const degradedArgs = [
    PR_ENRICHMENT_NOTIFICATION_SOURCE,
    PR_ENRICHMENT_DEGRADED_MESSAGE,
    "warning",
    true,
    undefined,
    { silentToast: true },
  ] as const;

  beforeEach(() => {
    resetPollState();
    mockPushNotification.mockClear();
    mockGetNotifications.mockClear().mockReturnValue([]);
  });

  it("resets the consecutive-failure streak on a clean poll", () => {
    processBackfillErrors([backfillErr], [enrichedPR]);
    processBackfillErrors([backfillErr], [enrichedPR]);
    expect(processBackfillErrors([], [enrichedPR])).toEqual([]);
    // Without the reset this would be failure #3 and escalate.
    processBackfillErrors([backfillErr], [enrichedPR]);
    expect(mockPushNotification).not.toHaveBeenCalled();
  });

  it("keeps the streak on an unfiltered-batch search error and re-pushes an active warning only while a PR is degraded", () => {
    const stalePR = makePullRequest({ id: 2, enriched: true, checkStatus: null, checkStatusStale: true });
    processBackfillErrors([backfillErr], [enrichedPR]);
    processBackfillErrors([backfillErr], [enrichedPR]);
    expect(mockPushNotification).not.toHaveBeenCalled();

    mockGetNotifications.mockReturnValue([
      {
        id: "n-pr",
        source: PR_ENRICHMENT_NOTIFICATION_SOURCE,
        message: PR_ENRICHMENT_DEGRADED_MESSAGE,
        timestamp: Date.now(),
        retryable: true,
        severity: "warning",
        read: false,
        silentToast: true,
      },
    ]);
    const unfilteredErr = { repo: "unfiltered-batch-1/1", statusCode: 502, message: "Bad Gateway", retryable: true };
    // Every PR fully enriched: the active warning is not kept alive by the search error
    expect(processBackfillErrors([unfilteredErr], [enrichedPR])).toEqual([unfilteredErr]);
    expect(mockPushNotification).not.toHaveBeenCalled();
    // A degraded PR on screen: the active warning is re-pushed
    processBackfillErrors([unfilteredErr], [enrichedPR, stalePR]);
    expect(mockPushNotification).toHaveBeenCalledWith(...degradedArgs);

    // Streak was kept at 2, so the next backfill failure is #3 and escalates.
    mockPushNotification.mockClear();
    mockGetNotifications.mockReturnValue([]);
    processBackfillErrors([backfillErr], [enrichedPR]);
    expect(mockPushNotification).toHaveBeenCalledWith(...degradedArgs);
  });
});

describe("createPollCoordinator background polling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetPollState();
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      writable: true,
      configurable: true,
    });
    Object.defineProperty(navigator, "onLine", {
      value: true,
      writable: true,
      configurable: true,
    });
    setMockApiOutage(false);
    vi.mocked(githubStatusMod.isGitHubApiOutage).mockImplementation(() => mockApiOutage());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("does not fetch on init when mounted hidden, and respects shouldSkipCatchUp on becoming visible", async () => {
    setDocumentVisible(false);
    const fetchAll = makeFetchAll();
    let skipCatchUp = false;

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(300), fetchAll, {
        getBackgroundInterval: () => 300,
        isBackgroundEligible: () => false,
        shouldSkipCatchUp: () => skipCatchUp,
      });
      await flushPromises();
      expect(fetchAll).not.toHaveBeenCalled();

      // If shouldSkipCatchUp() is true when becoming visible, no catch-up fetch fires
      skipCatchUp = true;
      setDocumentVisible(true);
      vi.advanceTimersByTime(WAKE_GRACE_MS + 100);
      await flushPromises();
      expect(fetchAll).not.toHaveBeenCalled();

      // Hide again, then become visible with shouldSkipCatchUp() false -> catch-up fires
      setDocumentVisible(false);
      skipCatchUp = false;
      setDocumentVisible(true);
      vi.advanceTimersByTime(WAKE_GRACE_MS);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      coordinator.destroy();
      dispose();
    });
  });

  it("polls at getBackgroundInterval() when hidden and eligible", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    setDocumentVisible(false);
    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(60), fetchAll, {
        getBackgroundInterval: () => 300,
        isBackgroundEligible: () => true,
      });
      await flushPromises();
      expect(fetchAll).not.toHaveBeenCalled();

      // Foreground interval (60s) must not trigger while hidden
      vi.advanceTimersByTime(120_000);
      await flushPromises();
      expect(fetchAll).not.toHaveBeenCalled();

      // Background interval (300s) triggers fetch
      vi.advanceTimersByTime(180_000);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      // Next background fetch runs after another 300s
      vi.advanceTimersByTime(300_000);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(2);

      coordinator.destroy();
      dispose();
    });
  });

  it("does not poll while hidden when ineligible or when foreground refreshInterval is 0", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    setDocumentVisible(false);
    const fetchAllIneligible = makeFetchAll();
    const fetchAllOff = makeFetchAll();

    await createRoot(async (dispose) => {
      const c1 = createPollCoordinator(makeGetInterval(300), fetchAllIneligible, {
        getBackgroundInterval: () => 300,
        isBackgroundEligible: () => false,
      });
      const c2 = createPollCoordinator(makeGetInterval(0), fetchAllOff, {
        getBackgroundInterval: () => 300,
        isBackgroundEligible: () => true,
      });

      vi.advanceTimersByTime(1_800_000);
      await flushPromises();
      expect(fetchAllIneligible).not.toHaveBeenCalled();
      expect(fetchAllOff).not.toHaveBeenCalled();

      c1.destroy();
      c2.destroy();
      dispose();
    });
  });

  it("fires a single fetch on a throttled wake spanning multiple intervals", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    setDocumentVisible(false);
    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(300), fetchAll, {
        getBackgroundInterval: () => 300,
        isBackgroundEligible: () => true,
      });
      await flushPromises();

      // Simulate browser freezing the tab and waking 20 min later in a single clock jump
      vi.setSystemTime(Date.now() + 20 * 60_000);
      vi.advanceTimersByTime(300_000);
      await flushPromises();

      expect(fetchAll).toHaveBeenCalledTimes(1);

      coordinator.destroy();
      dispose();
    });
  });

  it("does not refetch when becoming visible 30s after a background fetch", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    setDocumentVisible(false);
    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(300), fetchAll, {
        getBackgroundInterval: () => 300,
        isBackgroundEligible: () => true,
      });

      // Trigger first background fetch at 300s
      vi.advanceTimersByTime(300_000);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      // Become visible 30s later (< REVISIT_THRESHOLD_MS)
      vi.advanceTimersByTime(30_000);
      setDocumentVisible(true);
      vi.advanceTimersByTime(WAKE_GRACE_MS + 1_000);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      // Remaining foreground time is ~267s — does not fire early
      vi.advanceTimersByTime(200_000);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      // Fires once the full 300s foreground interval has elapsed since lastFetchAt
      vi.advanceTimersByTime(70_000);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(2);

      coordinator.destroy();
      dispose();
    });
  });

  it("reschedules when getBackgroundInterval() or isBackgroundEligible() changes reactively", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    setDocumentVisible(false);
    const fetchAll = makeFetchAll();
    const [eligible, setEligible] = createSignal(false);
    const [bgInterval, setBgInterval] = createSignal(1800);

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(300), fetchAll, {
        getBackgroundInterval: bgInterval,
        isBackgroundEligible: eligible,
      });

      vi.advanceTimersByTime(600_000);
      await flushPromises();
      expect(fetchAll).not.toHaveBeenCalled();

      // Become eligible with 1800s background interval
      setEligible(true);
      await Promise.resolve();
      vi.advanceTimersByTime(600_000);
      await flushPromises();
      expect(fetchAll).not.toHaveBeenCalled();

      // Shorten background interval to 300s -> reschedules and fires after 300s
      setBgInterval(300);
      await Promise.resolve();
      vi.advanceTimersByTime(300_000);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      // Lose eligibility -> stops background polling
      setEligible(false);
      await Promise.resolve();
      vi.advanceTimersByTime(600_000);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      coordinator.destroy();
      dispose();
    });
  });

  it("schedules background polling when isBackgroundEligible flips true synchronously before the first effect flush", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    setDocumentVisible(false);
    const fetchAll = makeFetchAll();
    const [eligible, setEligible] = createSignal(false);

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(300), fetchAll, {
        getBackgroundInterval: () => 300,
        isBackgroundEligible: eligible,
      });

      // Simulate navigator.locks unavailable calling setIsLeader(true) synchronously
      // inside onMount before SolidJS flushes the coordinator's queued createEffect.
      setEligible(true);

      await flushPromises();
      expect(fetchAll).not.toHaveBeenCalled();

      // Background poll timer must have been scheduled by the first effect flush
      vi.advanceTimersByTime(300_000);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      coordinator.destroy();
      dispose();
    });
  });

  it("polls at the 15s floor when a hidden follower with stale lastFetchAt is promoted to leader", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    setDocumentVisible(true);
    const fetchAll = makeFetchAll();
    const [eligible, setEligible] = createSignal(false);

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(300), fetchAll, {
        getBackgroundInterval: () => 300,
        isBackgroundEligible: eligible,
      });

      // Initial visible fetch establishes lastFetchAt > 0
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      // Tab hides while ineligible (follower) -> nextDueAt becomes 0
      setDocumentVisible(false);
      await flushPromises();

      // More than the background interval (300s) elapses while hidden and ineligible
      vi.advanceTimersByTime(600_000);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      // Failover promotes the follower to leader
      setEligible(true);
      await flushPromises();

      // Must NOT fetch immediately before the 15s floor
      vi.advanceTimersByTime(14_999);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      // Polls at the 15s floor instead of waiting another full 300s background interval
      vi.advanceTimersByTime(1);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(2);

      coordinator.destroy();
      dispose();
    });
  });

  it("QA-001: does not trigger catch-up when visible >2 min then briefly hidden (<2 min) in normal or manual mode", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);

    // 1. Normal interval mode (300s)
    const fetchNormal = makeFetchAll();
    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(300), fetchNormal);
      await flushPromises();
      expect(fetchNormal).toHaveBeenCalledTimes(1);

      // Stay visible past REVISIT_THRESHOLD_MS (2m) so lastFetchAt > 2m ago
      vi.advanceTimersByTime(150_000);
      await flushPromises();
      expect(fetchNormal).toHaveBeenCalledTimes(1);

      // Hide briefly (30s < 2m), then become visible
      setDocumentVisible(false);
      vi.advanceTimersByTime(30_000);
      setDocumentVisible(true);
      vi.advanceTimersByTime(WAKE_GRACE_MS + 1_000);
      await flushPromises();
      expect(fetchNormal).toHaveBeenCalledTimes(1);

      coordinator.destroy();
      dispose();
    });

    // 2. Manual mode (refreshInterval === 0)
    const fetchManual = makeFetchAll();
    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(0), fetchManual);
      await flushPromises();
      expect(fetchManual).toHaveBeenCalledTimes(1);

      // Stay visible past REVISIT_THRESHOLD_MS (2m)
      vi.advanceTimersByTime(150_000);
      await flushPromises();
      expect(fetchManual).toHaveBeenCalledTimes(1);

      // Hide for 1s (< 2m), return visible
      setDocumentVisible(false);
      vi.advanceTimersByTime(1_000);
      setDocumentVisible(true);
      vi.advanceTimersByTime(WAKE_GRACE_MS + 1_000);
      await flushPromises();
      expect(fetchManual).toHaveBeenCalledTimes(1);

      // Hide for 30s (< 2m), return visible
      setDocumentVisible(false);
      vi.advanceTimersByTime(30_000);
      setDocumentVisible(true);
      vi.advanceTimersByTime(WAKE_GRACE_MS + 1_000);
      await flushPromises();
      expect(fetchManual).toHaveBeenCalledTimes(1);

      coordinator.destroy();
      dispose();
    });
  });

  it("STRUCT-C07: rate-limit recovery doFetch() resets nextDueAt so no duplicate back-to-back poll fires", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5); // jitter = 0
    recordSecondaryRateLimit("graphql", 50);
    const fetchAll = makeFetchAll();

    try {
      await createRoot(async (dispose) => {
        const coordinator = createPollCoordinator(makeGetInterval(60), fetchAll);
        try {
          await flushPromises();
          expect(fetchAll).not.toHaveBeenCalled();

          // At t=51s (50s cooldown + 1s buffer), recovery doFetch() fires
          await vi.advanceTimersByTimeAsync(51_000);
          expect(fetchAll).toHaveBeenCalledTimes(1);

          // At t=60s (original scheduled nextDueAt), NO duplicate back-to-back poll fires
          await vi.advanceTimersByTimeAsync(15_000);
          expect(fetchAll).toHaveBeenCalledTimes(1);

          // Fires once the full 60s interval elapses after the t=51s recovery fetch
          await vi.advanceTimersByTimeAsync(46_000);
          expect(fetchAll).toHaveBeenCalledTimes(2);
        } finally {
          coordinator.destroy();
          dispose();
        }
      });
    } finally {
      resetSecondaryRateLimit();
    }
  });

  it("STRUCT-C07: reactive eligibility change during WAKE_GRACE_MS does not trigger a duplicate poll 13s after the wake fetch", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5); // jitter = 0
    const fetchAll = makeFetchAll();
    const [eligible, setEligible] = createSignal(false);

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(300), fetchAll, {
        getBackgroundInterval: () => 300,
        isBackgroundEligible: eligible,
      });
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      // Hide > 2m so becoming visible schedules a wake fetch after WAKE_GRACE_MS (2s)
      setDocumentVisible(false);
      vi.advanceTimersByTime(150_000);
      setDocumentVisible(true);

      // Flip eligibility reactively inside the 2s WAKE_GRACE_MS window
      vi.advanceTimersByTime(500);
      setEligible(true);
      await flushPromises();

      // Wake fetch fires at +2s
      vi.advanceTimersByTime(WAKE_GRACE_MS - 500);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(2);

      // Must NOT fire a duplicate poll ~13s later (MIN_POLL_CHECK_MS=15s from stale lastFetchAt)
      vi.advanceTimersByTime(20_000);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(2);

      // Fires once the full 300s interval elapses after the wake fetch
      vi.advanceTimersByTime(281_000);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(3);

      coordinator.destroy();
      dispose();
    });
  });

  it("STRUCT-C08: markExternalRefresh(at) updates lastRefreshAt(), prevents immediate catch-up, and ignores older timestamps", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5); // jitter = 0
    setDocumentVisible(false);
    const fetchAll = makeFetchAll();

    await createRoot(async (dispose) => {
      const coordinator = createPollCoordinator(makeGetInterval(300), fetchAll);
      await flushPromises();
      expect(fetchAll).not.toHaveBeenCalled();
      expect(coordinator.lastRefreshAt()).toBeNull();

      const externalTime = new Date(Date.now());
      coordinator.markExternalRefresh(externalTime);
      expect(coordinator.lastRefreshAt()).toEqual(externalTime);

      // Becoming visible right after external refresh must NOT trigger a catch-up fetch
      setDocumentVisible(true);
      vi.advanceTimersByTime(WAKE_GRACE_MS + 1_000);
      await flushPromises();
      expect(fetchAll).not.toHaveBeenCalled();

      // Passing an older timestamp must not regress lastFetchAt to force an early poll
      const olderTime = new Date(externalTime.getTime() - 600_000);
      coordinator.markExternalRefresh(olderTime);
      vi.advanceTimersByTime(200_000);
      await flushPromises();
      expect(fetchAll).not.toHaveBeenCalled();

      // Full 300s interval from externalTime triggers the next scheduled poll
      vi.advanceTimersByTime(100_000);
      await flushPromises();
      expect(fetchAll).toHaveBeenCalledTimes(1);

      coordinator.destroy();
      dispose();
    });
  });
});
