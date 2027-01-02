import { createSignal, createEffect, createRoot, untrack, onCleanup } from "solid-js";
import { captureException } from "../lib/sentry-facade";
import { getClient, fetchRateLimitDetails } from "./github";
import {
  isSecondaryRateLimited,
  isSecondaryRateLimitError,
  extractRetryAfterSeconds,
  getSecondaryRateLimitRemainingMs,
  getSecondaryRateLimitTripCount,
  onSecondaryRateLimitChange,
  recordSecondaryRateLimit,
  resetSecondaryRateLimit,
} from "../lib/secondary-rate-limit";
import { fetchGitHubStatus, isGitHubApiOutage, getGitHubStatus } from "./github-status";
import { checkForUpdate } from "../lib/version";
import { config } from "../stores/config";
import { user, onAuthCleared, identityEpoch, clearAuthOutageSuspension } from "../stores/auth";
import { isUnauthorizedError } from "../lib/http-errors";
import { checkAndResetIfExpired } from "./api-usage";
import { checkPatExpiryReminder } from "../lib/pat-expiry";
import {
  fetchIssuesAndPullRequests,
  fetchWorkflowRuns,
  fetchHotPRStatus,
  fetchWorkflowRunById,
  pooledAllSettled,
  type Issue,
  type PullRequest,
  type WorkflowRun,
  type ApiError,
  type FetchIssuesAndPRsOptions,
  type HotPRStatusUpdate,
  type HotWorkflowRunUpdate,
  resetEmptyActionRepos,
  resetPREnrichmentCache,
  invalidatePREnrichmentCacheForRepos,
  setPREnrichmentCacheRefreshInterval,
  isBackfillError,
  hasDegradedEnrichment,
  pushEnrichmentDegraded,
} from "./api";
import { fetchUserEvents, parseRepoEvents, resetEventsState, type RepoEventSummary } from "./events";
import { PR_ENRICHMENT_NOTIFICATION_SOURCE } from "../../shared/types";
import { detectNewItems, dispatchNotifications, _resetNotificationState } from "../lib/notifications";
import { pushApiErrors } from "../lib/api-errors";
import {
  pushError,
  pushNotification,
  getNotifications,
  dismissNotificationBySource,
  startCycleTracking,
  endCycleTracking,
  resetNotificationState,
} from "../lib/errors";

// ── Types ────────────────────────────────────────────────────────────────────

export interface DashboardData {
  issues: Issue[];
  pullRequests: PullRequest[];
  workflowRuns: WorkflowRun[];
  errors: ApiError[];
  /**
   * Set when a secondary-rate-limit cooldown was active at the start of the fetch
   * or tripped during it, per API. The flagged data is partial: consumers should
   * merge it with previously loaded items instead of replacing them. GraphQL
   * covers issues and pull requests; REST covers workflow runs.
   */
  rateLimitInterrupted?: { graphql: boolean; rest: boolean };
  /** Set when an issue/PR search hit a result limit, so open items may be missing. */
  resultsTruncated?: boolean;
}

export interface PollCoordinator {
  isRefreshing: () => boolean;
  lastRefreshAt: () => Date | null;
  manualRefresh: () => void;
  markExternalRefresh: (at: Date) => void;
  destroy: () => void;
}

export class StaleIdentityError extends Error {
  constructor() {
    super("Stale identity");
    this.name = "StaleIdentityError";
  }
}

// ── Hot poll state ────────────────────────────────────────────────────────────

/** PRs with running/stale/pinned/pending-grace check status: maps GraphQL node ID → databaseId */
const _hotPRs = new Map<string, number>();
/** Inverse index for O(1) eviction: maps databaseId → nodeId */
const _hotPRsByDbId = new Map<number, string>();
const MAX_HOT_PRS = 200;
const HOT_PR_MUTATION_PIN_TTL_MS = 60_000;
/** Post-mutation pin deadlines: maps databaseId → expiry timestamp (ms) */
const _hotPRPinnedUntil = new Map<number, number>();
/**
 * How long a PR whose checks are "pending" (queued, or a pending commit status) keeps
 * hot-polling. Covers runner pickup, gaps between dependent jobs, and commit-status CI
 * that reports "pending" while building, without hot-polling PRs parked on a condition
 * (review, draft, labels) indefinitely.
 */
export const HOT_PR_PENDING_GRACE_MS = 180_000;
/** First observation of a continuous "pending" streak: maps databaseId → head commit + timestamp (ms) */
const _hotPRPendingSince = new Map<number, { headSha: string; since: number }>();

/** In-progress workflow runs: maps run ID → repo descriptor */
const _hotRuns = new Map<number, { owner: string; repo: string }>();
const MAX_HOT_RUNS = 30;
const HOT_RUNS_CONCURRENCY = 10;

/** Consecutive prior hot-poll cycle failures required before a fetch error is
 * reported to Sentry. Backoff/retry already self-heals isolated network blips
 * (e.g. TypeError: Failed to fetch) — only escalate once it's clearly stuck. */
const HOT_POLL_SENTRY_THRESHOLD = 3;

/** Incremented each time rebuildHotSets() is called (full refresh completed).
 * Allows hot poll callbacks to detect stale results that overlap with a fresh
 * full refresh — if the captured generation no longer matches the current one,
 * the hot data is discarded. */
let _hotPollGeneration = 0;

export function getHotPollGeneration(): number {
  return _hotPollGeneration;
}

export function clearHotSets(): void {
  _hotPRs.clear();
  _hotPRsByDbId.clear();
  _hotRuns.clear();
  _hotPRPinnedUntil.clear();
  _hotPRPendingSince.clear();
}

export const WAKE_GRACE_MS = 2_000;
export const ONLINE_RECOVERY_GRACE_MS = 1_500;

/** Consecutive cycles with a backfill batch failure before the degraded-enrichment
 * warning is shown even when every PR still has carried-forward enrichment. */
const BACKFILL_FAILURE_NOTIFICATION_THRESHOLD = 3;

let _consecutiveBackfillFailures = 0;

export function processBackfillErrors(
  errors: ApiError[],
  pullRequests: PullRequest[],
): ApiError[] {
  const backfillErrors = errors.filter(isBackfillError);
  const otherErrors = errors.filter((e) => !isBackfillError(e));

  if (backfillErrors.length > 0) {
    _consecutiveBackfillFailures++;
    if (
      backfillErrors.some((e) => !e.retryable) ||
      _consecutiveBackfillFailures >= BACKFILL_FAILURE_NOTIFICATION_THRESHOLD ||
      hasDegradedEnrichment(pullRequests)
    ) {
      pushEnrichmentDegraded();
    }
  } else {
    // Light/unfiltered search failures (pagination follow-ups report under the
    // same batch label) leave PRs missing, so they don't reset the streak. They
    // keep an active warning alive only while some PR is still degraded; the
    // search failure itself is surfaced through its own error entry.
    const hasSearchError = otherErrors.some(
      (e) => e.repo.startsWith("light-batch-") || e.repo.startsWith("unfiltered-batch-"),
    );
    if (!hasSearchError && (pullRequests.length > 0 || otherErrors.length === 0)) {
      _consecutiveBackfillFailures = 0;
    } else if (
      hasDegradedEnrichment(pullRequests) &&
      (_consecutiveBackfillFailures >= BACKFILL_FAILURE_NOTIFICATION_THRESHOLD ||
        getNotifications().some((n) => n.source === PR_ENRICHMENT_NOTIFICATION_SOURCE))
    ) {
      pushEnrichmentDegraded();
    }
  }

  return otherErrors;
}

export function resetPollState(): void {
  clearHotSets();
  _hotPollGeneration = 0;
  _consecutiveBackfillFailures = 0;
  resetPREnrichmentCache();
  resetSecondaryRateLimit();
  _resetNotificationState();
  resetEmptyActionRepos();
  resetNotificationState();
  resetEventsState();
  _repoLastTargeted.clear();
}

// Auto-reset poll state on logout (avoids circular dep with auth.ts)
onAuthCleared(resetPollState);

// When tracked users or monitored repos change, reset notification state so the
// next poll cycle silently seeds items without flooding "new item" notifications.
// Tracks a serialized key (sorted logins/fullNames) so swapping entries at the
// same array length still triggers the reset. Boolean mount flags ensure the
// initial effect run is always skipped (key="" is a valid state for empty arrays).
// NOTE: Mount flags are intentionally permanent (module lifetime) and NOT cleared
// by resetPollState(). The createRoot runs once at module load; the effects
// continue tracking config changes across auth cycles without re-mounting.
let _userLoginMounted = false;
let _userLoginKey = "";
let _trackedUsersMounted = false;
let _trackedUsersKey = "";
let _monitoredReposMounted = false;
let _monitoredReposKey = "";
let _repoScopeMounted = false;
let _repoScopeKey = "";
let _enableActionsMounted = false;
let _enableActionsKey = true;
createRoot(() => {
  createEffect(() => {
    const key = user()?.login ?? "";
    if (!_userLoginMounted) {
      _userLoginMounted = true;
      _userLoginKey = key;
      return;
    }
    if (key !== _userLoginKey) {
      _userLoginKey = key;
      untrack(() => resetEventsState());
    }
  });

  createEffect(() => {
    const key = (config.trackedUsers ?? []).map((u) => u.login).toSorted().join(",");
    if (!_trackedUsersMounted) {
      _trackedUsersMounted = true;
      _trackedUsersKey = key;
      return;
    }
    if (key !== _trackedUsersKey) {
      _trackedUsersKey = key;
      untrack(() => {
        _resetNotificationState();
        resetEventsState();
      });
    }
  });

  createEffect(() => {
    const key = (config.monitoredRepos ?? []).map((r) => r.fullName.toLowerCase()).toSorted().join(",");
    if (!_monitoredReposMounted) {
      _monitoredReposMounted = true;
      _monitoredReposKey = key;
      return;
    }
    if (key !== _monitoredReposKey) {
      _monitoredReposKey = key;
      untrack(() => {
        _resetNotificationState();
        resetEventsState();
      });
    }
  });

  // Repos added from another tab (config syncs live across tabs) or from Settings would
  // otherwise notify for every item that already existed in them.
  createEffect(() => {
    const key = [...(config.selectedRepos ?? []), ...(config.upstreamRepos ?? [])]
      .map((r) => r.fullName.toLowerCase())
      .toSorted()
      .join(",");
    if (!_repoScopeMounted) {
      _repoScopeMounted = true;
      _repoScopeKey = key;
      return;
    }
    if (key !== _repoScopeKey) {
      _repoScopeKey = key;
      untrack(() => {
        _resetNotificationState();
        resetEventsState();
      });
    }
  });

  createEffect(() => {
    const key = config.enableActions;
    if (!_enableActionsMounted) {
      _enableActionsMounted = true;
      _enableActionsKey = key;
      return;
    }
    if (key !== _enableActionsKey) {
      _enableActionsKey = key;
      untrack(() => {
        if (key) {
          _resetNotificationState();
          resetEventsState();
        } else {
          clearHotSets();
        }
      });
    }
  });
});

// ── fetchAllData orchestrator ─────────────────────────────────────────────────

/**
 * Fetches all dashboard data. Supports two-phase progressive rendering:
 * - If onLightData is provided, fires with light issues+PRs as soon as
 *   phase 1 completes (before enrichment and workflow runs finish).
 * - The returned promise resolves with fully enriched data.
 */
export async function fetchAllData(
  onLightData?: (data: DashboardData) => void,
  force = false,
): Promise<DashboardData> {
  const octokit = getClient();
  if (!octokit) {
    return { issues: [], pullRequests: [], workflowRuns: [], errors: [] };
  }

  const userLogin = user()?.login ?? "";

  // Combine selectedRepos + upstreamRepos for issues/PRs, dedup by fullName.
  // Upstream repos are excluded from workflow runs (Actions not supported there).
  const selectedRepos = config.selectedRepos;
  const upstreamRepos = config.upstreamRepos ?? [];
  const seenFullNames = new Set<string>(selectedRepos.map((r) => r.fullName.toLowerCase()));
  const combinedRepos = [...selectedRepos];
  for (const repo of upstreamRepos) {
    if (!seenFullNames.has(repo.fullName.toLowerCase())) {
      seenFullNames.add(repo.fullName.toLowerCase());
      combinedRepos.push(repo);
    }
  }

  const trackedUsers = config.trackedUsers ?? [];
  const monitoredRepos = config.monitoredRepos ?? [];
  setPREnrichmentCacheRefreshInterval(config.refreshInterval);

  // Issues + PRs use a two-phase approach: light query first (phase 1),
  // then heavy backfill (phase 2). Workflow runs use REST core.
  // All streams run in parallel (GraphQL 5000 pts/hr + REST core 5000/hr).
  // Note: monitoredRepos are NOT added to combinedRepos for workflow runs —
  // Actions fetches are already per selectedRepo.
  // Phase 1: forward light issues + PRs to the caller (no workflow runs yet)
  const forwardLightData: FetchIssuesAndPRsOptions["onLightData"] = onLightData
    ? (lightData) =>
        onLightData({
          issues: lightData.issues,
          pullRequests: lightData.pullRequests,
          workflowRuns: [],
          errors: lightData.errors,
        })
    : undefined;

  // Snapshot secondary-rate-limit state so a fetch interrupted by a cooldown can be
  // flagged as partial (see DashboardData.rateLimitInterrupted).
  const tripsBefore = {
    graphql: getSecondaryRateLimitTripCount("graphql"),
    rest: getSecondaryRateLimitTripCount("rest"),
  };
  const coolingAtStart = {
    graphql: isSecondaryRateLimited("graphql"),
    rest: isSecondaryRateLimited("rest"),
  };

  const [issuesAndPrsResult, runResult] = await Promise.allSettled([
    fetchIssuesAndPullRequests(octokit, combinedRepos, userLogin, {
      onLightData: forwardLightData,
      trackedUsers,
      monitoredRepos,
      force,
    }),
    config.enableActions
      ? fetchWorkflowRuns(octokit, selectedRepos, config.maxWorkflowsPerRepo, config.maxRunsPerWorkflow)
      : Promise.resolve({ workflowRuns: [] as WorkflowRun[], errors: [] as ApiError[] }),
  ]);

  // Collect top-level errors (total function failures)
  const topLevelErrors: ApiError[] = [];
  const settled: [PromiseSettledResult<unknown>, string][] = [
    [issuesAndPrsResult, "issues-and-prs"],
    [runResult, "workflow-runs"],
  ];
  for (const [result, label] of settled) {
    if (result.status === "rejected") {
      const err = result.reason;
      // Propagate 401 to outer handler for re-auth (don't absorb as generic error)
      if (isUnauthorizedError(err)) throw err;
      const statusCode = typeof err === "object" && err !== null && typeof (err as Record<string, unknown>).status === "number"
        ? (err as Record<string, unknown>).status as number
        : null;
      const message = err instanceof Error ? err.message : String(err);
      const isSecondaryRl = isSecondaryRateLimitError(err);
      topLevelErrors.push({
        repo: label,
        statusCode,
        message,
        retryable: !isSecondaryRl && (statusCode === null || statusCode >= 500),
        ...(isSecondaryRl ? { secondaryRateLimit: true } : {}),
      });
    }
  }

  // Extract data and per-batch errors from successful results
  const issuesAndPrsData = issuesAndPrsResult.status === "fulfilled" ? issuesAndPrsResult.value : null;
  const runData = runResult.status === "fulfilled" ? runResult.value : null;

  // Merge all error sources: top-level failures + per-batch partial failures
  const errors = [
    ...topLevelErrors,
    ...(issuesAndPrsData?.errors ?? []),
    ...(runData?.errors ?? []),
  ];

  const rateLimitInterrupted = {
    graphql: coolingAtStart.graphql || getSecondaryRateLimitTripCount("graphql") !== tripsBefore.graphql,
    rest: config.enableActions &&
      (coolingAtStart.rest || getSecondaryRateLimitTripCount("rest") !== tripsBefore.rest),
  };

  return {
    issues: issuesAndPrsData?.issues ?? [],
    pullRequests: issuesAndPrsData?.pullRequests ?? [],
    workflowRuns: runData?.workflowRuns ?? [],
    errors,
    ...(rateLimitInterrupted.graphql || rateLimitInterrupted.rest ? { rateLimitInterrupted } : {}),
    ...(issuesAndPrsData?.resultsTruncated ? { resultsTruncated: true } : {}),
  };
}

// ── Poll coordinator ──────────────────────────────────────────────────────────

const REJITTER_WINDOW_MS = 30_000; // ±30 seconds jitter
export const REVISIT_THRESHOLD_MS = 2 * 60 * 1000; // 2 minutes
const OUTAGE_PROBE_INTERVAL_MS = 60_000; // 60s status probe when refreshInterval === 0 during API outage
const MIN_POLL_CHECK_MS = 15_000; // Minimum reschedule floor for timer wakes
const DEFAULT_BACKGROUND_INTERVAL_SEC = 300; // 5 minutes

export interface PollCoordinatorOptions {
  onOutagePaused?: () => void;
  onRateLimitPaused?: () => void;
  getBackgroundInterval?: () => number;
  isBackgroundEligible?: () => boolean;
  shouldSkipCatchUp?: () => boolean;
  onPollComplete?: (data: DashboardData) => void;
}

// Sources managed by the poll coordinator — used for reconciliation
const POLL_MANAGED_SOURCES = new Set([
  "poll",
  "graphql",
  "rate-limit",
  "workflow-runs",
  "search/issues",
  "search/prs",
  PR_ENRICHMENT_NOTIFICATION_SOURCE,
]);

function withJitter(intervalMs: number): number {
  const jitter = (Math.random() * 2 - 1) * REJITTER_WINDOW_MS;
  return Math.max(Math.round(intervalMs + jitter), 1000);
}

/**
 * Creates a poll coordinator that:
 * - Triggers an immediate fetch on init when visible
 * - Polls at getInterval() seconds while visible, or getBackgroundInterval() seconds
 *   when hidden and isBackgroundEligible() returns true
 * - Uses a setTimeout chain checking due-ness against lastFetchAt so throttled wakes
 *   fire at most one fetch instead of bursting
 * - If getInterval() === 0, disables auto-polling (including background polling)
 * - On re-visible when Date.now() - lastFetchAt > 2 min (unless shouldSkipCatchUp() is true)
 *   or after a deferred hidden recovery, fires catch-up fetch after WAKE_GRACE_MS
 * - Applies ±30 second jitter to poll interval
 *
 * Must be called inside a reactive root (e.g., createRoot or component body).
 */
export function createPollCoordinator(
  getInterval: () => number,
  fetchAll: (force?: boolean) => Promise<DashboardData>,
  options?: PollCoordinatorOptions,
): PollCoordinator {
  const [isRefreshing, setIsRefreshing] = createSignal(false);
  const [lastRefreshAt, setLastRefreshAt] = createSignal<Date | null>(null);

  const getBackgroundInterval = options?.getBackgroundInterval ?? (() => DEFAULT_BACKGROUND_INTERVAL_SEC);
  const isBackgroundEligible = options?.isBackgroundEligible ?? (() => false);
  const shouldSkipCatchUp = options?.shouldSkipCatchUp ?? (() => false);

  let timerId: ReturnType<typeof setTimeout> | null = null;
  let wakeTimeoutId: ReturnType<typeof setTimeout> | null = null;
  let onlineTimeoutId: ReturnType<typeof setTimeout> | null = null;
  let onlineListener: (() => void) | null = null;
  let lastFetchAt = 0;
  let nextDueAt = 0;
  let hiddenAt: number | null = isHidden() ? Date.now() : null;
  let catchUpPending = false;
  let destroyed = false;
  let pendingForce = false;
  let pendingRateLimitRecovery = false;
  let statusProbeInFlight = false;
  let fetchStartCount = 0;
  let outageProbeTimeoutId: ReturnType<typeof setTimeout> | null = null;
  let rateLimitRetryTimeoutId: ReturnType<typeof setTimeout> | null = null;

  function isHidden(): boolean {
    return typeof document !== "undefined" && document.visibilityState === "hidden";
  }

  function getActiveIntervalMs(): number {
    const fgSec = getInterval();
    if (fgSec <= 0) return 0;
    if (!isHidden()) return fgSec * 1000;
    if (!isBackgroundEligible()) return 0;
    const bgSec = getBackgroundInterval();
    return bgSec > 0 ? bgSec * 1000 : 0;
  }

  function clearRateLimitRetryTimer(): void {
    if (rateLimitRetryTimeoutId !== null) {
      clearTimeout(rateLimitRetryTimeoutId);
      rateLimitRetryTimeoutId = null;
    }
  }

  /**
   * One-shot refresh right after a cooldown ends. When GraphQL is cooling, wait
   * for GraphQL (a full refresh is blocked until it clears); if REST is still
   * cooling after that refresh runs, finally re-arms for the REST deadline.
   */
  function scheduleRateLimitRetry(): void {
    clearRateLimitRetryTimer();
    if (destroyed) return;
    const graphqlMs = getSecondaryRateLimitRemainingMs("graphql");
    const restMs = getSecondaryRateLimitRemainingMs("rest");
    const remainingMs = graphqlMs > 0 ? graphqlMs : restMs;
    if (remainingMs <= 0) return;
    pendingRateLimitRecovery = false;
    rateLimitRetryTimeoutId = setTimeout(() => {
      rateLimitRetryTimeoutId = null;
      if (destroyed) return;
      if (isHidden()) {
        // Hidden tabs don't run recovery fetches; mark so returning to the tab catches up.
        catchUpPending = true;
        return;
      }
      if (isRefreshing()) {
        pendingRateLimitRecovery = true;
        return;
      }
      void doFetch();
    }, remainingMs + 1_000);
  }

  const unsubscribeRateLimit = onSecondaryRateLimitChange(() => {
    scheduleRateLimitRetry();
  });

  function clearOutageProbeTimer(): void {
    if (outageProbeTimeoutId !== null) {
      clearTimeout(outageProbeTimeoutId);
      outageProbeTimeoutId = null;
    }
  }

  function scheduleOutageProbe(): void {
    clearOutageProbeTimer();
    if (destroyed || getInterval() !== 0 || !isGitHubApiOutage()) return;
    outageProbeTimeoutId = setTimeout(() => {
      outageProbeTimeoutId = null;
      void runOutageProbe();
    }, OUTAGE_PROBE_INTERVAL_MS);
  }

  async function runOutageProbe(): Promise<void> {
    if (destroyed || getInterval() !== 0 || !isGitHubApiOutage()) return;
    if (document.visibilityState === "hidden" || (typeof navigator !== "undefined" && !navigator.onLine)) {
      scheduleOutageProbe();
      return;
    }
    if (!statusProbeInFlight) {
      statusProbeInFlight = true;
      try {
        await fetchGitHubStatus();
      } finally {
        statusProbeInFlight = false;
      }
    }
    if (!destroyed && getInterval() === 0 && isGitHubApiOutage()) {
      scheduleOutageProbe();
    }
  }

  function clearWakeAndOnlineTimers(): void {
    if (wakeTimeoutId !== null) {
      clearTimeout(wakeTimeoutId);
      wakeTimeoutId = null;
    }
    if (onlineTimeoutId !== null) {
      clearTimeout(onlineTimeoutId);
      onlineTimeoutId = null;
    }
    if (onlineListener !== null && typeof window !== "undefined") {
      window.removeEventListener("online", onlineListener);
      onlineListener = null;
    }
  }

  async function doFetch(force = false): Promise<void> {
    if (destroyed) return;
    checkPatExpiryReminder(config.authMethod, config.patExpiresAt);
    if (isRefreshing()) {
      if (force) pendingForce = true;
      return;
    }
    if (!force && typeof navigator !== "undefined" && !navigator.onLine) {
      if (!onlineListener && !onlineTimeoutId && typeof window !== "undefined") {
        onlineListener = () => {
          if (onlineListener) {
            window.removeEventListener("online", onlineListener);
            onlineListener = null;
          }
          if (onlineTimeoutId !== null) clearTimeout(onlineTimeoutId);
          onlineTimeoutId = setTimeout(() => {
            onlineTimeoutId = null;
            if (destroyed) return;
            if (typeof navigator !== "undefined" && !navigator.onLine) {
              void doFetch();
              return;
            }
            if (isHidden()) {
              catchUpPending = true;
              return;
            }
            void doFetch();
            scheduleNext({ resetDueAt: true });
          }, ONLINE_RECOVERY_GRACE_MS);
        };
        window.addEventListener("online", onlineListener);
      }
      return;
    }
    // A full refresh is GraphQL-heavy, so a GraphQL secondary-rate-limit cooldown
    // pauses it — including manual Refresh, since GitHub asks clients not to retry
    // before Retry-After elapses. A REST-only cooldown lets the tick run; workflow
    // run fetches short-circuit themselves.
    if (isSecondaryRateLimited("graphql")) {
      // Explain the pause on a manual Refresh, or when nothing has loaded yet this
      // page (e.g. reloaded during a persisted cooldown), and refresh once it ends —
      // also when automatic refresh is Off or the interval is long.
      if (force || lastRefreshAt() === null) {
        const seconds = Math.ceil(getSecondaryRateLimitRemainingMs("graphql") / 1000);
        pushNotification(
          "rate-limit",
          `GitHub secondary rate limit — refresh available in ${seconds}s`,
          "warning",
          true,
        );
      }
      options?.onRateLimitPaused?.();
      scheduleRateLimitRetry();
      return;
    }
    let probedStatusThisTick = false;
    if (!force && isGitHubApiOutage()) {
      if (statusProbeInFlight) return;
      const priorFetchStarts = fetchStartCount;
      statusProbeInFlight = true;
      try {
        await fetchGitHubStatus();
      } finally {
        statusProbeInFlight = false;
      }
      if (destroyed || isRefreshing() || fetchStartCount !== priorFetchStarts) {
        if (!destroyed && getInterval() === 0 && isGitHubApiOutage() && outageProbeTimeoutId === null) {
          scheduleOutageProbe();
        }
        return;
      }
      if (isGitHubApiOutage()) {
        options?.onOutagePaused?.();
        if (getInterval() === 0) scheduleOutageProbe();
        return;
      }
      probedStatusThisTick = true;
    }
    checkAndResetIfExpired();
    if (isSecondaryRateLimited("rest")) {
      if (rateLimitRetryTimeoutId === null) scheduleRateLimitRetry();
    } else {
      clearRateLimitRetryTimer();
    }
    fetchStartCount++;
    lastFetchAt = Date.now();
    catchUpPending = false;
    scheduleNext({ resetDueAt: true });
    setIsRefreshing(true);
    // Fire-and-forget: seeds footer signals concurrently with fetchAll. If GET /rate_limit
    // resolves after a GraphQL response, the footer briefly shows pre-query remaining (cosmetic).
    void fetchRateLimitDetails();
    // Fire-and-forget, same pattern as above: checks GitHub's own status page for
    // outages affecting tracked components. Fully self-contained (own try/catch,
    // own notification push/dismiss) — no interaction with this cycle's error
    // handling or the fetchAll() try/catch below.
    if (!probedStatusThisTick) {
      void fetchGitHubStatus();
    }
    void checkForUpdate({ throttled: true });

    // Snapshot sources of notifications from previous cycle (for reconciliation)
    const previousSources = new Set(
      getNotifications()
        .filter((n) => POLL_MANAGED_SOURCES.has(n.source) || n.source.includes("/") || n.source.startsWith("tracked-user:"))
        .map((n) => n.source)
    );
    const cycleToken = startCycleTracking();
    const cycleEpoch = identityEpoch();

    try {
      const data = await fetchAll(force);
      if (destroyed || cycleEpoch !== identityEpoch()) {
        return;
      }
      setLastRefreshAt(new Date());
      // Surface per-repo API errors globally, routing backfill-batch-* through 3-Tier escalation
      pushApiErrors(processBackfillErrors(data.errors, data.pullRequests));
      // Reconcile: dismiss notifications for sources that didn't push this cycle
      const pushedThisCycle = endCycleTracking(cycleToken);
      for (const source of previousSources) {
        if (!pushedThisCycle.has(source)) {
          dismissNotificationBySource(source);
        }
      }
      const newItems = detectNewItems(data);
      dispatchNotifications(newItems, config);
      options?.onPollComplete?.(data);
    } catch (err) {
      if (err instanceof StaleIdentityError || cycleEpoch !== identityEpoch()) {
        return;
      }
      if (isUnauthorizedError(err)) {
        if (!isGitHubApiOutage()) {
          pushError("poll", "GitHub authentication check failed temporarily — will retry", true);
        }
        return;
      }
      const message = err instanceof Error ? err.message : "Unknown error during data fetch";
      captureException(err, { tags: { source: "poll-cycle" } });
      pushError("poll", message, true);
      // No reconciliation on catch — can't know what resolved
    } finally {
      endCycleTracking(cycleToken); // Safe to call twice (returns empty Set if already ended)
      setIsRefreshing(false);
      if (pendingForce) {
        pendingForce = false;
        pendingRateLimitRecovery = false;
        void doFetch(true);
      } else if (pendingRateLimitRecovery) {
        pendingRateLimitRecovery = false;
        if (!destroyed) {
          if (isHidden()) {
            catchUpPending = true;
          } else {
            void doFetch();
          }
        }
      } else if (
        !destroyed &&
        (isSecondaryRateLimited("graphql") || isSecondaryRateLimited("rest")) &&
        rateLimitRetryTimeoutId === null
      ) {
        scheduleRateLimitRetry();
      }
    }
  }

  function clearTimer(): void {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  }

  function scheduleNext(scheduleOptions?: { resetDueAt?: boolean }): void {
    clearTimer();
    if (destroyed) return;
    const baseMs = getActiveIntervalMs();
    if (baseMs <= 0) {
      nextDueAt = 0;
      return;
    }
    const now = Date.now();
    let delayMs: number;
    if (scheduleOptions?.resetDueAt || lastFetchAt === 0) {
      delayMs = withJitter(baseMs);
    } else {
      const minDelay = Math.min(MIN_POLL_CHECK_MS, baseMs);
      const remainingMs = baseMs - (now - lastFetchAt);
      delayMs = Math.max(minDelay, remainingMs);
    }
    nextDueAt = now + delayMs;
    timerId = setTimeout(onTimerWake, delayMs);
  }

  function onTimerWake(): void {
    timerId = null;
    if (destroyed) return;
    const baseMs = getActiveIntervalMs();
    if (baseMs <= 0) {
      nextDueAt = 0;
      return;
    }
    const now = Date.now();
    const isDue =
      now >= nextDueAt || (lastFetchAt > 0 && now - lastFetchAt >= baseMs);
    if (isDue) {
      // Advance schedule even if doFetch short-circuits (offline / outage / rate-limit)
      // so wakes do not spin in a tight loop.
      scheduleNext({ resetDueAt: true });
      void doFetch();
    } else {
      scheduleNext();
    }
  }

  function handleVisibilityChange(): void {
    if (isHidden()) {
      if (hiddenAt === null) {
        hiddenAt = Date.now();
      }
      if (wakeTimeoutId !== null) {
        clearTimeout(wakeTimeoutId);
        wakeTimeoutId = null;
        catchUpPending = true;
      }
      scheduleNext();
      return;
    }

    // Became visible
    const wasHiddenFor = hiddenAt !== null ? Date.now() - hiddenAt : 0;
    hiddenAt = null;
    checkPatExpiryReminder(config.authMethod, config.patExpiresAt);
    const skipCatchUp = shouldSkipCatchUp();
    const needsCatchUp =
      catchUpPending ||
      (!skipCatchUp &&
        (lastFetchAt === 0 ||
          (wasHiddenFor > REVISIT_THRESHOLD_MS && Date.now() - lastFetchAt > REVISIT_THRESHOLD_MS)));

    if (needsCatchUp) {
      // Reset the poll timer immediately so a scheduled wake cannot fire
      // inside the WAKE_GRACE_MS post-wake grace window.
      scheduleNext({ resetDueAt: true });
      if (wakeTimeoutId !== null) {
        clearTimeout(wakeTimeoutId);
      }
      wakeTimeoutId = setTimeout(() => {
        wakeTimeoutId = null;
        catchUpPending = false;
        if (!destroyed && !isHidden()) {
          void doFetch();
        }
      }, WAKE_GRACE_MS);
    } else {
      scheduleNext({ resetDueAt: skipCatchUp });
    }
  }

  document.addEventListener("visibilitychange", handleVisibilityChange);

  // Reactive effect: reschedule timer chain when foreground interval, background
  // interval, or background eligibility changes. Skip only when the tuple matches
  // what init scheduled explicitly (avoiding a post-doFetch overwrite when
  // createRoot flushes queued effects, while still picking up synchronous flips
  // between init and the first effect flush such as navigator.locks unavailable).
  let scheduledFg = 0;
  let scheduledBg = 0;
  let scheduledEligible = false;
  createEffect(() => {
    const fg = getInterval();
    const bg = getBackgroundInterval();
    const eligible = isBackgroundEligible();
    if (fg === scheduledFg && bg === scheduledBg && eligible === scheduledEligible) {
      return;
    }
    scheduledFg = fg;
    scheduledBg = bg;
    scheduledEligible = eligible;
    scheduleNext({ resetDueAt: wakeTimeoutId !== null });
  });

  // Reactive effect: run 60s status probe in manual mode (interval === 0) during API outage
  createEffect(() => {
    if (getInterval() === 0 && isGitHubApiOutage() && !destroyed) {
      scheduleOutageProbe();
    } else {
      clearOutageProbeTimer();
    }
  });

  // Reactive effect: clear auth outage suspension when GitHub API recovers
  // (requiring getGitHubStatus() !== null so 3x-failure status reset doesn't falsely clear suspension)
  let wasApiOutage = isGitHubApiOutage();
  createEffect(() => {
    const currentOutage = isGitHubApiOutage();
    const status = getGitHubStatus();
    if (status !== null) {
      if (wasApiOutage && !currentOutage) {
        clearAuthOutageSuspension();
      }
      wasApiOutage = currentOutage;
    }
  });

  // Schedule the initial timer synchronously, and only fire an immediate
  // foreground fetch if visible on mount; a tab mounting while hidden waits
  // for leader election or visibility before polling.
  scheduledFg = untrack(getInterval);
  scheduledBg = untrack(getBackgroundInterval);
  scheduledEligible = untrack(isBackgroundEligible);
  scheduleNext({ resetDueAt: true });
  if (!isHidden()) {
    void doFetch();
  }

  function destroy(): void {
    destroyed = true;
    pendingForce = false;
    pendingRateLimitRecovery = false;
    catchUpPending = false;
    unsubscribeRateLimit();
    clearTimer();
    clearOutageProbeTimer();
    clearRateLimitRetryTimer();
    clearWakeAndOnlineTimers();
    document.removeEventListener("visibilitychange", handleVisibilityChange);
  }

  onCleanup(destroy);

  function manualRefresh(): void {
    clearWakeAndOnlineTimers();
    catchUpPending = false;
    // doFetch skips a refresh blocked by the GraphQL cooldown; keep the existing
    // schedule so the next automatic refresh isn't pushed a full interval out.
    const blockedByRateLimit = isSecondaryRateLimited("graphql");
    void doFetch(true);
    if (!blockedByRateLimit) {
      scheduleNext({ resetDueAt: true });
    }
  }

  function markExternalRefresh(at: Date): void {
    if (destroyed) return;
    setLastRefreshAt(at);
    const ms = at.getTime();
    if (Number.isFinite(ms)) {
      lastFetchAt = Math.max(lastFetchAt, ms);
    }
    if (!isHidden()) {
      scheduleNext();
    }
  }

  return { isRefreshing, lastRefreshAt, manualRefresh, markExternalRefresh, destroy };
}

// ── Hot poll: targeted refresh for in-flight items ───────────────────────────

function pruneExpiredHotPRPins(now: number): void {
  for (const [id, untilMs] of _hotPRPinnedUntil) {
    if (untilMs <= now) _hotPRPinnedUntil.delete(id);
  }
}

/**
 * Records a "pending" observation for a PR and reports whether it is still within
 * HOT_PR_PENDING_GRACE_MS of the start of its current pending streak. Any other status
 * ends the streak. A new head commit starts a new streak; an unknown ("") head SHA
 * keeps the current one.
 */
function isWithinPendingGrace(
  id: number,
  checkStatus: PullRequest["checkStatus"],
  headSha: string | undefined,
  now: number,
): boolean {
  if (checkStatus !== "pending") {
    _hotPRPendingSince.delete(id);
    return false;
  }
  const sha = headSha ?? "";
  const streak = _hotPRPendingSince.get(id);
  if (!streak || (sha !== "" && streak.headSha !== "" && streak.headSha !== sha)) {
    _hotPRPendingSince.set(id, { headSha: sha || (streak?.headSha ?? ""), since: now });
    return true;
  }
  if (streak.headSha === "" && sha !== "") streak.headSha = sha;
  return now - streak.since < HOT_PR_PENDING_GRACE_MS;
}

function syncHotPRPinAndCheckEligibility(pr: PullRequest, now: number): boolean {
  const isTerminal = pr.state === "CLOSED" || pr.state === "MERGED";
  if (!isTerminal && pr.hotPollPinned) {
    if ((_hotPRPinnedUntil.get(pr.id) ?? 0) <= now) {
      _hotPRPinnedUntil.set(pr.id, now + HOT_PR_MUTATION_PIN_TTL_MS);
    }
  } else if (_hotPRPinnedUntil.has(pr.id)) {
    _hotPRPinnedUntil.delete(pr.id);
  }

  // Terminal PRs and post-mutation clones (whose checkStatus is synthetic) end any
  // pending streak; stale or unenriched PRs carry no fresh status and leave it untouched.
  let inPendingGrace = false;
  if (isTerminal || pr.hotPollPinned) {
    _hotPRPendingSince.delete(pr.id);
  } else if (pr.enriched && pr.checkStatusStale !== true) {
    inPendingGrace = isWithinPendingGrace(pr.id, pr.checkStatus, pr.headSha, now);
  }

  return (
    !isTerminal &&
    Boolean(pr.enriched && pr.nodeId) &&
    (pr.checkStatus === "running" ||
      pr.checkStatusStale === true ||
      inPendingGrace ||
      (_hotPRPinnedUntil.get(pr.id) ?? 0) > now)
  );
}

/**
 * Rebuilds hot item sets from fresh full refresh data. Called after each full
 * poll cycle completes. Clears and replaces both sets (full replacement, not
 * incremental). Enrolls PRs whose checkStatus is actively "running", whose
 * checkStatusStale flag is set, whose post-mutation hotPollPinned window is
 * active, or whose "pending" streak is within HOT_PR_PENDING_GRACE_MS.
 * Increments the generation counter so stale hot poll results from the
 * previous cycle can be detected and discarded.
 */
export function rebuildHotSets(data: DashboardData): void {
  _hotPollGeneration++;
  _hotPRs.clear();
  _hotPRsByDbId.clear();
  _hotRuns.clear();

  const now = Date.now();
  pruneExpiredHotPRPins(now);
  // Full refresh data is authoritative: drop pending streaks for PRs no longer present.
  const presentIds = new Set(data.pullRequests.map((pr) => pr.id));
  for (const id of _hotPRPendingSince.keys()) {
    if (!presentIds.has(id)) _hotPRPendingSince.delete(id);
  }

  for (const pr of data.pullRequests) {
    if (syncHotPRPinAndCheckEligibility(pr, now) && pr.nodeId) {
      if (_hotPRs.size >= MAX_HOT_PRS) {
        console.warn(`[hot-poll] PR cap reached (${MAX_HOT_PRS}), skipping remaining`);
        break;
      }
      _hotPRs.set(pr.nodeId, pr.id);
      _hotPRsByDbId.set(pr.id, pr.nodeId);
    }
  }

  for (const run of data.workflowRuns) {
    if (run.status === "queued" || run.status === "in_progress") {
      if (_hotRuns.size >= MAX_HOT_RUNS) {
        console.warn(`[hot-poll] Run cap reached (${MAX_HOT_RUNS}), skipping remaining`);
        break;
      }
      const parts = run.repoFullName.split("/");
      if (parts.length === 2) {
        _hotRuns.set(run.id, { owner: parts[0], repo: parts[1] });
      }
    }
  }
}

/**
 * Fetches updated status for all hot items (running/stale/pinned/pending-grace PRs +
 * in-progress/queued runs). Evicts items from the hot sets when they leave active execution
 * (PR closed/merged, or checkStatus !== "running" outside a post-mutation pin window and
 * outside a HOT_PR_PENDING_GRACE_MS "pending" streak; workflow run status no longer
 * "in_progress" or "queued", e.g. "waiting" or "completed"). Returns captured generation
 * alongside results so callers can detect staleness.
 *
 * @param priorConsecutiveFailures - Failures from prior cycles (before this one).
 * Below HOT_POLL_SENTRY_THRESHOLD, fetch errors are logged/surfaced to the user
 * but not reported to Sentry — retry/backoff already self-heals isolated blips.
 */
export async function fetchHotData(priorConsecutiveFailures = 0): Promise<{
  prUpdates: Map<number, HotPRStatusUpdate>;
  runUpdates: Map<number, HotWorkflowRunUpdate>;
  generation: number;
  hadErrors: boolean;
  /** True when hadErrors is set only because of secondary-rate-limit skips or trips. */
  rateLimitOnly: boolean;
}> {
  const reportToSentry = priorConsecutiveFailures >= HOT_POLL_SENTRY_THRESHOLD;
  // Capture generation BEFORE any async work so callers can detect if a full
  // refresh occurred while this fetch was in flight.
  const generation = _hotPollGeneration;

  const prUpdates = new Map<number, HotPRStatusUpdate>();
  const runUpdates = new Map<number, HotWorkflowRunUpdate>();
  let hadErrors = false;
  let sawOtherError = false;

  const octokit = getClient();
  if (!octokit || (_hotPRs.size === 0 && _hotRuns.size === 0)) {
    return { prUpdates, runUpdates, generation, hadErrors, rateLimitOnly: false };
  }

  // A cooldown already active when the cycle starts skips that API silently (the
  // pause was surfaced when it tripped); a limit tripped mid-cycle marks hadErrors.
  const skipPRStatus = isSecondaryRateLimited("graphql");
  const skipRuns = isSecondaryRateLimited("rest");

  // PR status fetch — wrap in try/catch so failures don't crash the hot poll
  const nodeIds = skipPRStatus ? [] : [..._hotPRs.keys()];
  try {
    const prResult = await fetchHotPRStatus(octokit, nodeIds, { reportToSentry });
    if (prResult.hadErrors) {
      hadErrors = true;
      if (prResult.hadNonRateLimitErrors) sawOtherError = true;
    }
    for (const [id, update] of prResult.results) {
      prUpdates.set(id, update);
    }
  } catch (err) {
    if (isUnauthorizedError(err)) throw err;
    hadErrors = true;
    if (!isSecondaryRateLimitError(err)) sawOtherError = true;
    console.warn("[hot-poll] PR status fetch failed:", err);
    if (reportToSentry && !isSecondaryRateLimitError(err)) {
      captureException(err, { tags: { source: "hot-poll-pr-fetch" } });
    }
    // Items stay in _hotPRs for retry next cycle
  }

  // Workflow run fetches (REST) — bounded concurrency via pooledAllSettled. A REST
  // cooldown that tripped earlier in this cycle skips them and marks hadErrors.
  if (!skipRuns && isSecondaryRateLimited("rest")) {
    if (_hotRuns.size > 0) hadErrors = true;
  } else if (!skipRuns) {
    const runEntries = [..._hotRuns.entries()];
    const runTasks = runEntries.map(([runId, descriptor]) => async () => {
      if (isSecondaryRateLimited("rest")) return null;
      try {
        return await fetchWorkflowRunById(octokit, { id: runId, ...descriptor });
      } catch (err) {
        if (isSecondaryRateLimitError(err)) {
          recordSecondaryRateLimit("rest", extractRetryAfterSeconds(err));
        }
        throw err;
      }
    });
    const runResults = await pooledAllSettled(runTasks, HOT_RUNS_CONCURRENCY);
    for (const result of runResults) {
      if (result.status === "fulfilled") {
        if (result.value === null) {
          hadErrors = true;
        } else {
          runUpdates.set(result.value.id, result.value);
        }
      } else {
        if (isUnauthorizedError(result.reason)) throw result.reason;
        const isSecondaryRl = isSecondaryRateLimitError(result.reason);
        if (isSecondaryRl) {
          recordSecondaryRateLimit("rest", extractRetryAfterSeconds(result.reason));
        } else {
          sawOtherError = true;
        }
        hadErrors = true;
        console.warn("[hot-poll] Workflow run fetch failed:", result.reason);
        if (reportToSentry && !isSecondaryRl) {
          captureException(result.reason, { tags: { source: "hot-poll-run-fetch" } });
        }
      }
    }
  }

  // Skip eviction if a full refresh rebuilt the hot sets during our async work.
  // The freshly rebuilt sets are authoritative — evicting from them based on
  // stale fetch results would corrupt the new data.
  if (generation === _hotPollGeneration) {
    // Evict PRs that are no longer actively running, unless within a 60s post-mutation
    // pin window or a HOT_PR_PENDING_GRACE_MS "pending" streak
    const now = Date.now();
    for (const [databaseId, upd] of prUpdates) {
      const isTerminal = upd.state === "CLOSED" || upd.state === "MERGED";
      const pinnedUntil = _hotPRPinnedUntil.get(databaseId) ?? 0;
      if (pinnedUntil > 0 && (isTerminal || now >= pinnedUntil)) {
        _hotPRPinnedUntil.delete(databaseId);
      }
      const isPinned = !isTerminal && now < pinnedUntil;
      let inPendingGrace = false;
      if (isTerminal) {
        _hotPRPendingSince.delete(databaseId);
      } else {
        inPendingGrace = isWithinPendingGrace(databaseId, upd.checkStatus, upd.headSha, now);
      }
      if (isTerminal || (upd.checkStatus !== "running" && !isPinned && !inPendingGrace)) {
        const nodeId = _hotPRsByDbId.get(databaseId);
        if (nodeId) {
          _hotPRs.delete(nodeId);
          _hotPRsByDbId.delete(databaseId);
        }
      }
    }

    // Evict workflow runs that are no longer actively executing or queued (e.g. waiting or completed)
    for (const [runId, runUpdate] of runUpdates) {
      if (runUpdate.status !== "in_progress" && runUpdate.status !== "queued") {
        _hotRuns.delete(runId);
      }
    }
  }

  return { prUpdates, runUpdates, generation, hadErrors, rateLimitOnly: hadErrors && !sawOtherError };
}

/**
 * Creates a hot poll coordinator that fires at configurable intervals to refresh
 * in-flight items without a full poll cycle. Uses setTimeout chains to avoid
 * overlapping concurrent fetches.
 *
 * - Pauses when document is hidden (visual-only feedback has no value in background tabs)
 * - Resumes on next scheduled cycle when tab becomes visible
 *
 * Must be called inside a SolidJS reactive root (uses createEffect + onCleanup).
 *
 * @param getInterval - Reactive accessor returning interval in seconds
 * @param onHotData - Callback invoked with fresh updates after each cycle
 */
export function createHotPollCoordinator(
  getInterval: () => number,
  onHotData: (
    prUpdates: Map<number, HotPRStatusUpdate>,
    runUpdates: Map<number, HotWorkflowRunUpdate>,
    generation: number,
    epoch: number
  ) => void,
  options?: {
    onStart?: (prDbIds: ReadonlySet<number>, runIds: ReadonlySet<number>) => void;
    onEnd?: () => void;
  }
): { destroy: () => void } {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let chainGeneration = 0;
  let consecutiveFailures = 0;
  let startedCycle = false; // tracks whether onStart was called for the active chain
  const MAX_BACKOFF_MULTIPLIER = 8; // caps at 8× the base interval

  function destroy(): void {
    // Invalidates any in-flight cycle(); createEffect captures the new value as the next chain's seed
    chainGeneration++;
    consecutiveFailures = 0;
    // Clear shimmer only if an onStart was active (avoids spurious onEnd on init)
    if (startedCycle) {
      startedCycle = false;
      options?.onEnd?.();
    }
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
  }

  async function cycle(myGeneration: number): Promise<void> {
    if (myGeneration !== chainGeneration) return; // Stale chain
    checkAndResetIfExpired();

    // No-op cycle when nothing to poll
    if (_hotPRs.size === 0 && _hotRuns.size === 0) {
      schedule(myGeneration);
      return;
    }

    // Skip fetch when page is hidden — hot poll provides visual feedback
    // (shimmer, status changes) that has no value in a background tab.
    // The full poll continues in background for data freshness.
    if (document.visibilityState === "hidden") {
      schedule(myGeneration);
      return;
    }

    if (isGitHubApiOutage() || (isSecondaryRateLimited("graphql") && isSecondaryRateLimited("rest"))) {
      consecutiveFailures = 0;
      schedule(myGeneration);
      return;
    }

    // Skip fetch when no authenticated client (e.g., mid-logout)
    // Guarded: getClient() can throw during auth state transitions
    let client: ReturnType<typeof getClient>;
    try {
      client = getClient();
    } catch {
      schedule(myGeneration);
      return;
    }
    if (!client) {
      schedule(myGeneration);
      return;
    }

    const cycleEpoch = identityEpoch();
    startedCycle = true;
    options?.onStart?.(new Set(_hotPRs.values()), new Set(_hotRuns.keys()));
    try {
      const { prUpdates, runUpdates, generation, hadErrors, rateLimitOnly } = await fetchHotData(consecutiveFailures);
      // Chain destroyed or identity changed during fetch
      if (myGeneration !== chainGeneration || cycleEpoch !== identityEpoch()) return;
      if (hadErrors) {
        consecutiveFailures++;
        // A secondary rate limit is already surfaced under "rate-limit".
        if (!rateLimitOnly) {
          pushError("hot-poll", "Some status updates failed — retrying with backoff", true);
        }
      } else {
        consecutiveFailures = 0;
        dismissNotificationBySource("hot-poll");
      }
      if (prUpdates.size > 0 || runUpdates.size > 0) {
        onHotData(prUpdates, runUpdates, generation, cycleEpoch);
      }
    } catch (err) {
      // A cycle started under a previous identity must not expire the current
      // identity's token or surface errors to it.
      if (myGeneration !== chainGeneration || cycleEpoch !== identityEpoch()) return;
      if (isUnauthorizedError(err)) {
        if (!isGitHubApiOutage()) {
          consecutiveFailures++;
          pushError("hot-poll", "GitHub authentication check failed temporarily — retrying", true);
        }
      } else {
        consecutiveFailures++;
        const message = err instanceof Error ? err.message : "Unknown hot-poll error";
        pushError("hot-poll", message, true);
      }
    } finally {
      if (myGeneration === chainGeneration) {
        startedCycle = false;
        options?.onEnd?.();
      }
    }

    schedule(myGeneration);
  }

  function schedule(myGeneration: number): void {
    const baseMs = getInterval() * 1000;
    if (baseMs <= 0 || myGeneration !== chainGeneration) return;
    const backoff = Math.min(2 ** consecutiveFailures, MAX_BACKOFF_MULTIPLIER);
    const ms = baseMs * backoff;
    timeoutId = setTimeout(() => void cycle(myGeneration), ms);
  }

  // Reactive effect: restart chain when interval changes
  createEffect(() => {
    const intervalSec = getInterval();
    destroy();
    if (intervalSec > 0) {
      const gen = chainGeneration;
      timeoutId = setTimeout(() => void cycle(gen), intervalSec * 1000);
    }
  });

  onCleanup(destroy);

  return { destroy };
}

// ── Targeted refresh (events-driven) ─────────────────────────────────────────

const MAX_TARGETED_REPOS = 10;
const TARGETED_COOLDOWN_MS = 2 * 60 * 1000;
const _repoLastTargeted = new Map<string, number>();

export async function fetchTargetedRepoData(
  repoSummaries: Map<string, RepoEventSummary>,
): Promise<DashboardData> {
  const octokit = getClient();
  if (!octokit) {
    return { issues: [], pullRequests: [], workflowRuns: [], errors: [] };
  }

  const userLogin = user()?.login ?? "";

  // Skip repos refreshed recently — prevents API amplification when multiple events fire for the same repo
  const now = Date.now();
  let entries = [...repoSummaries.entries()].filter(([key]) => {
    const lastTargeted = _repoLastTargeted.get(key);
    return !lastTargeted || (now - lastTargeted) >= TARGETED_COOLDOWN_MS;
  });

  // Cap targeted repos per cycle — prioritize by most recent event to focus on active work
  if (entries.length > MAX_TARGETED_REPOS) {
    entries.sort((a, b) => b[1].latestEventAt.localeCompare(a[1].latestEventAt));
    entries = entries.slice(0, MAX_TARGETED_REPOS);
  }

  if (entries.length === 0) {
    return { issues: [], pullRequests: [], workflowRuns: [], errors: [] };
  }

  // Record cooldown timestamps for ALL entries before filtering
  for (const [key] of entries) {
    _repoLastTargeted.set(key, now);
  }

  // When Actions is disabled, skip repos whose only event activity is workflow-related.
  // These repos have no issue/PR changes to refresh — fetching them wastes API calls.
  const filteredEntries = config.enableActions
    ? entries
    : entries.filter(([, summary]) => summary.hasIssueActivity || summary.hasPRActivity);

  if (filteredEntries.length === 0) {
    return { issues: [], pullRequests: [], workflowRuns: [], errors: [] };
  }

  const targetRepos = filteredEntries
    .map(([, summary]) => {
      const parts = summary.repoFullName.split("/");
      if (parts.length !== 2) return null;
      return { owner: parts[0], name: parts[1], fullName: summary.repoFullName };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);

  const workflowRepos = config.enableActions
    ? entries
        .filter(([, summary]) => summary.hasWorkflowActivity)
        .map(([, summary]) => {
          const parts = summary.repoFullName.split("/");
          if (parts.length !== 2) return null;
          return { owner: parts[0], name: parts[1], fullName: summary.repoFullName };
        })
        .filter((r): r is NonNullable<typeof r> => r !== null)
    : [];

  setPREnrichmentCacheRefreshInterval(config.refreshInterval);
  invalidatePREnrichmentCacheForRepos(targetRepos.map((r) => r.fullName));

  const trackedUsers = config.trackedUsers ?? [];
  const monitoredRepos = config.monitoredRepos ?? [];
  const [issuesAndPrsResult, runResult] = await Promise.allSettled([
    fetchIssuesAndPullRequests(octokit, targetRepos, userLogin, { trackedUsers, monitoredRepos }),
    workflowRepos.length > 0
      ? fetchWorkflowRuns(octokit, workflowRepos, config.maxWorkflowsPerRepo, config.maxRunsPerWorkflow)
      : Promise.resolve({ workflowRuns: [] as WorkflowRun[], errors: [] as ApiError[] }),
  ]);

  const errors: ApiError[] = [];
  if (issuesAndPrsResult.status === "rejected") {
    const err = issuesAndPrsResult.reason;
    if (isUnauthorizedError(err)) throw err;
    const statusCode = typeof err === "object" && err !== null && typeof (err as Record<string, unknown>).status === "number"
      ? ((err as Record<string, unknown>).status as number)
      : null;
    const isSecondaryRl = isSecondaryRateLimitError(err);
    errors.push({
      repo: "targeted-issues",
      statusCode,
      message: err instanceof Error ? err.message : String(err),
      retryable: !isSecondaryRl && (statusCode === null || statusCode >= 500),
      ...(isSecondaryRl ? { secondaryRateLimit: true } : {}),
    });
  }
  if (runResult.status === "rejected") {
    const err = runResult.reason;
    if (isUnauthorizedError(err)) throw err;
    const statusCode = typeof err === "object" && err !== null && typeof (err as Record<string, unknown>).status === "number"
      ? ((err as Record<string, unknown>).status as number)
      : null;
    const isSecondaryRl = isSecondaryRateLimitError(err);
    errors.push({
      repo: "targeted-runs",
      statusCode,
      message: err instanceof Error ? err.message : String(err),
      retryable: !isSecondaryRl && (statusCode === null || statusCode >= 500),
      ...(isSecondaryRl ? { secondaryRateLimit: true } : {}),
    });
  }

  const issuesAndPrsData = issuesAndPrsResult.status === "fulfilled" ? issuesAndPrsResult.value : null;
  const runData = runResult.status === "fulfilled" ? runResult.value : null;

  return {
    issues: issuesAndPrsData?.issues ?? [],
    pullRequests: issuesAndPrsData?.pullRequests ?? [],
    workflowRuns: runData?.workflowRuns ?? [],
    errors: [...errors, ...(issuesAndPrsData?.errors ?? []), ...(runData?.errors ?? [])],
  };
}

// ── Hot set seeding from targeted refresh ────────────────────────────────────

/**
 * Updates hot item sets incrementally from a targeted refresh or post-mutation seed.
 * Enrolls eligible running, stale, post-mutation pinned, or pending-grace PRs and
 * queued/in_progress workflow runs, and evicts already-enrolled items in the targeted
 * payload that have transitioned out of active execution (e.g. to "waiting", "success",
 * "pending" past HOT_PR_PENDING_GRACE_MS, or CLOSED/MERGED) without disturbing hot items
 * in unaffected repositories.
 */
export function seedHotSetsFromTargeted(data: DashboardData): void {
  const now = Date.now();
  pruneExpiredHotPRPins(now);

  for (const pr of data.pullRequests) {
    const isTerminal = pr.state === "CLOSED" || pr.state === "MERGED";
    const isEligible = syncHotPRPinAndCheckEligibility(pr, now);

    if (isEligible && pr.nodeId) {
      if (!_hotPRs.has(pr.nodeId) && _hotPRs.size < MAX_HOT_PRS) {
        _hotPRs.set(pr.nodeId, pr.id);
        _hotPRsByDbId.set(pr.id, pr.nodeId);
      }
    } else if (isTerminal || pr.enriched) {
      const existingNodeId = _hotPRsByDbId.get(pr.id) ?? pr.nodeId;
      if (existingNodeId) _hotPRs.delete(existingNodeId);
      _hotPRsByDbId.delete(pr.id);
    }
  }

  for (const run of data.workflowRuns) {
    if (run.status === "queued" || run.status === "in_progress") {
      if (!_hotRuns.has(run.id) && _hotRuns.size < MAX_HOT_RUNS) {
        const parts = run.repoFullName.split("/");
        if (parts.length === 2) {
          _hotRuns.set(run.id, { owner: parts[0], repo: parts[1] });
        }
      }
    } else {
      _hotRuns.delete(run.id);
    }
  }
}

// ── Events poll coordinator ──────────────────────────────────────────────────

// Fixed at 60s: GitHub's Events API has a ~60s server-side cache, so polling
// more frequently returns stale data and wastes rate-limit quota.
const EVENTS_POLL_INTERVAL_MS = 60_000;

function mergeRepoEventSummaries(
  existing: Map<string, RepoEventSummary> | null,
  incoming: Map<string, RepoEventSummary>,
  trackedRepoNames: Set<string>,
): Map<string, RepoEventSummary> {
  const merged = new Map<string, RepoEventSummary>();
  if (existing) {
    for (const [key, summary] of existing) {
      if (!trackedRepoNames.has(key)) continue;
      merged.set(key, {
        ...summary,
        eventTypes: new Set(summary.eventTypes),
      });
    }
  }
  for (const [key, summary] of incoming) {
    const prev = merged.get(key);
    if (!prev) {
      merged.set(key, {
        ...summary,
        eventTypes: new Set(summary.eventTypes),
      });
      continue;
    }
    for (const t of summary.eventTypes) prev.eventTypes.add(t);
    prev.hasIssueActivity = prev.hasIssueActivity || summary.hasIssueActivity;
    prev.hasPRActivity = prev.hasPRActivity || summary.hasPRActivity;
    prev.hasWorkflowActivity = prev.hasWorkflowActivity || summary.hasWorkflowActivity;
    if (summary.latestEventAt > prev.latestEventAt) {
      prev.latestEventAt = summary.latestEventAt;
    }
  }
  return merged;
}

export function createEventsPollCoordinator(
  getUsername: () => string,
  getTrackedRepoNames: () => Set<string>,
  isFullRefreshing: () => boolean,
  onTargetedData: (data: DashboardData, affectedRepos: string[], epoch: number) => void,
  options?: { shouldPauseWhenHidden?: () => boolean; getSessionEpoch?: () => number },
): { destroy: () => void } {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let chainGeneration = 0;
  let consecutiveFailures = 0;
  let pendingRepoSummaries: Map<string, RepoEventSummary> | null = null;
  let pendingUsername = "";
  const MAX_BACKOFF_MULTIPLIER = 8;

  function destroy(): void {
    chainGeneration++;
    consecutiveFailures = 0;
    pendingRepoSummaries = null;
    pendingUsername = "";
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
  }

  function schedule(myGeneration: number, delayMs: number): void {
    if (myGeneration !== chainGeneration) return;
    const backoff = Math.min(2 ** consecutiveFailures, MAX_BACKOFF_MULTIPLIER);
    timeoutId = setTimeout(() => void cycle(myGeneration), delayMs * backoff);
  }

  async function cycle(myGeneration: number): Promise<void> {
    if (myGeneration !== chainGeneration) return;

    if (
      typeof document !== "undefined" &&
      document.visibilityState === "hidden" &&
      options?.shouldPauseWhenHidden?.()
    ) {
      schedule(myGeneration, EVENTS_POLL_INTERVAL_MS);
      return;
    }

    const username = getUsername();
    if (!username) {
      pendingRepoSummaries = null;
      pendingUsername = "";
      consecutiveFailures = 0;
      schedule(myGeneration, EVENTS_POLL_INTERVAL_MS);
      return;
    }
    if (username !== pendingUsername) {
      pendingRepoSummaries = null;
      pendingUsername = username;
    }

    const octokit = getClient();
    if (!octokit) {
      consecutiveFailures = 0;
      schedule(myGeneration, EVENTS_POLL_INTERVAL_MS);
      return;
    }

    if (isFullRefreshing()) {
      pendingRepoSummaries = null;
      consecutiveFailures = 0;
      schedule(myGeneration, EVENTS_POLL_INTERVAL_MS);
      return;
    }

    // The events feed is a REST request, but every new event it finds is acted on
    // by a GraphQL targeted refresh — and fetching advances the feed cursor — so a
    // cooldown on either API pauses it rather than dropping events.
    if (isGitHubApiOutage() || isSecondaryRateLimited("rest") || isSecondaryRateLimited("graphql")) {
      consecutiveFailures = 0;
      schedule(myGeneration, EVENTS_POLL_INTERVAL_MS);
      return;
    }

    const cycleEpoch = identityEpoch();
    const cycleSessionEpoch = options?.getSessionEpoch?.();

    try {
      const { events, changed } = await fetchUserEvents(octokit, username);
      if (
        myGeneration !== chainGeneration ||
        cycleEpoch !== identityEpoch() ||
        options?.getSessionEpoch?.() !== cycleSessionEpoch
      ) return;

      const trackedRepoNames = getTrackedRepoNames();
      const newSummaries = changed && events.length > 0
        ? parseRepoEvents(events, trackedRepoNames)
        : new Map<string, RepoEventSummary>();
      const repoSummaries = mergeRepoEventSummaries(pendingRepoSummaries, newSummaries, trackedRepoNames);
      if (repoSummaries.size === 0) {
        pendingRepoSummaries = null;
        consecutiveFailures = 0;
        schedule(myGeneration, EVENTS_POLL_INTERVAL_MS);
        return;
      }

      if (isFullRefreshing()) {
        pendingRepoSummaries = null;
        consecutiveFailures = 0;
        schedule(myGeneration, EVENTS_POLL_INTERVAL_MS);
        return;
      }

      // The targeted refresh uses GraphQL search plus REST workflow runs.
      // fetchUserEvents already advanced _lastEventId, so keep these summaries
      // for retry once the pause ends rather than dropping them.
      if (isGitHubApiOutage() || isSecondaryRateLimited("graphql") || isSecondaryRateLimited("rest")) {
        pendingRepoSummaries = repoSummaries;
        consecutiveFailures = 0;
        schedule(myGeneration, EVENTS_POLL_INTERVAL_MS);
        return;
      }

      pendingRepoSummaries = null;
      const preGeneration = getHotPollGeneration();

      const data = await fetchTargetedRepoData(repoSummaries);
      if (
        myGeneration !== chainGeneration ||
        cycleEpoch !== identityEpoch() ||
        options?.getSessionEpoch?.() !== cycleSessionEpoch
      ) return;

      if (preGeneration !== getHotPollGeneration()) {
        consecutiveFailures = 0;
        schedule(myGeneration, EVENTS_POLL_INTERVAL_MS);
        return;
      }

      if (isFullRefreshing()) {
        consecutiveFailures = 0;
        schedule(myGeneration, EVENTS_POLL_INTERVAL_MS);
        return;
      }

      const affectedRepos = [...repoSummaries.values()].map((s) => s.repoFullName);
      onTargetedData(data, affectedRepos, cycleEpoch);
      consecutiveFailures = 0;
    } catch (err) {
      if (
        myGeneration !== chainGeneration ||
        cycleEpoch !== identityEpoch() ||
        options?.getSessionEpoch?.() !== cycleSessionEpoch
      ) return;
      if (isUnauthorizedError(err) && isGitHubApiOutage()) {
        schedule(myGeneration, EVENTS_POLL_INTERVAL_MS);
        return;
      }
      consecutiveFailures++;
      if (isUnauthorizedError(err)) {
        console.warn("[events-poll] GitHub authentication check failed temporarily");
      } else {
        console.warn("[events-poll] cycle error:", err instanceof Error ? err.message : String(err));
      }
    }

    schedule(myGeneration, EVENTS_POLL_INTERVAL_MS);
  }

  // First cycle fires immediately (delay=0) to seed _lastEventId baseline.
  // May trigger a targeted refresh if tracked repos have recent events — the
  // isFullRefreshing() guard prevents doubling up with the initial full poll.
  const gen = chainGeneration;
  timeoutId = setTimeout(() => void cycle(gen), 0);

  return { destroy };
}
