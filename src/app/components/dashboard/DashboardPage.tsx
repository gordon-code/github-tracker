import { batch, createSignal, createMemo, createEffect, on, Show, Switch, Match, Suspense, onMount, onCleanup, untrack } from "solid-js";
import { createStore, produce, reconcile, unwrap } from "solid-js/store";
import { z } from "zod";
import Header from "../layout/Header";
import TabBar, { type TabId } from "../layout/TabBar";
import FilterBar from "../layout/FilterBar";
import ActionsTab from "./ActionsTab";
import IssuesTab from "./IssuesTab";
import PullRequestsTab from "./PullRequestsTab";
import TrackedTab from "./TrackedTab";
import PersonalSummaryStrip from "./PersonalSummaryStrip";
import { config, setConfig, getCustomTab, isBuiltinTab, isActionsBasedTab, isTabUnscoped, updateJiraConfig, type TrackedUser } from "../../stores/config";
import { type TrackedItem, viewState, updateViewState, setSortPreference, pruneClosedTrackedItems, removeCustomTabState, untrackJiraItem, setTabFilter, IssueFiltersSchema, PullRequestFiltersSchema, ActionsFiltersSchema, pruneJiraCustomOrder, JIRA_CUSTOM_ORDER_SCOPE } from "../../stores/view";
import DependenciesTab from "./DependenciesTab";
import { isDependencyPr, expandBotLogins, needsBodyFallback, parseRenovateBody, type VersionInfo } from "../../lib/dependency-detection";
import { isRepoExcludedFromDependencies } from "../../lib/dependency-exclusion";
import { findDashboardIssues, parseAbandonedSection, resetAbandonedPatternCache, type AbandonedDependency } from "../../lib/dependency-dashboard";
import { fetchDashboardIssueBodies, fetchDepPRBodies, fallbackToPreviousEnrichment, pickEnrichmentFields, isSameRevision, hasRevisionChanged, markCheckStatusStale, isBackfillError, hasDegradedEnrichment, pushEnrichmentDegraded, approvePullRequest, markPullRequestReady, evictPREnrichmentCacheNode, resetBodyFetchFailures } from "../../services/api";
import { PR_ENRICHMENT_NOTIFICATION_SOURCE, DASHBOARD_BODIES_STORAGE_KEY } from "../../../shared/types";
import type { SortOption } from "../shared/SortDropdown";
import type { Issue, PullRequest, WorkflowRun, HotPRStatusUpdate } from "../../services/api";
import { fetchClosedPinKeys, fetchOrgs } from "../../services/api";
import {
  createPollCoordinator,
  createHotPollCoordinator,
  createEventsPollCoordinator,
  rebuildHotSets,
  seedHotSetsFromTargeted,
  clearHotSets,
  getHotPollGeneration,
  fetchAllData,
  REVISIT_THRESHOLD_MS,
  StaleIdentityError,
  type DashboardData,
} from "../../services/poll";
import { user, onAuthCleared, identityEpoch, DEP_META_STORAGE_KEY, jiraAuth, setJiraAuth, isJiraAuthenticated, clearJiraAuth } from "../../stores/auth";
import { isUnauthorizedError } from "../../lib/http-errors";
import { loadSnapshot, writeSnapshot, clearSnapshotIfLogin, type DashboardSnapshotState, type RefreshScope } from "../../lib/dashboard-snapshot";
import {
  isLeader,
  startLeaderElection,
  recheckWatchdog,
  broadcast,
  onMessage,
  HEARTBEAT_INTERVAL_MS,
  MAX_SEEN_IDS,
} from "../../lib/background-poll";
import { JiraApiError } from "../../services/jira-client";
import { createJiraClient, mergeCustomFields, jiraJqlForScope } from "../../lib/jira-utils";
import { JIRA_BULK_FETCH_MAX_KEYS, JIRA_SETTINGS_ACTION, type JiraIssue } from "../../../shared/jira-types";
import { detectAndLookupJiraKeys } from "../../services/jira-keys";
import { updateRelaySnapshot } from "../../lib/mcp-relay";
import { pushNotification, dismissNotificationBySource, getNotifications } from "../../lib/errors";
import { pushApiErrors } from "../../lib/api-errors";
import { checkPatExpiryReminder } from "../../lib/pat-expiry";
import {
  detectNewItems,
  dispatchNotifications,
  setNotifierGate,
  markSeen,
  isNotificationsInitialized,
  _resetNotificationState,
} from "../../lib/notifications";
import { getClient, getGraphqlRateLimit, fetchRateLimitDetails } from "../../services/github";
import { isGitHubApiOutage } from "../../services/github-status";
import { isSecondaryRateLimited, isSecondaryRateLimitMessage } from "../../lib/secondary-rate-limit";
import { canApprovePR, canMarkPRReady, formatCount, prSizeCategory, rateLimitCssClass, stripParenthetical } from "../../lib/format";
import { mergeById, setsEqual } from "../../lib/collections";
import SkeletonRows from "../shared/SkeletonRows";
import { Tooltip } from "../shared/Tooltip";
import { isIssueVisible, isPrVisible, isRunVisible, matchesActionsConclusionFilter } from "../../lib/filters";
import { isUserInvolved } from "../../lib/grouping";
import { KNOWN_CONCLUSIONS, KNOWN_EVENTS } from "../shared/filterTypes";
import { loadEmojiMap } from "../../lib/emoji";
import { mergeActiveFilters } from "../../lib/tabFilters";
import { RELEASES_URL, REPO_URL, USER_GUIDE_URL } from "../../lib/repo-links";
import { isSafeGitHubUrl } from "../../lib/url";
import { displayVersion } from "../../lib/version";
import { lazyWithReload, withManagedChunkImport } from "../../lib/chunk-reload";
import { resetMergeQueueState, setMergeQueueLoadFailed } from "../../stores/merge-queue";
import type { createMergeQueueController } from "../../lib/merge-queue-controller";
import type { CustomTab } from "../../stores/config";

const CustomTabModal = lazyWithReload(() => import("../shared/CustomTabModal"));
const JiraAssignedTab = lazyWithReload(() => import("./JiraAssignedTab"));

// Hoisted to module scope — these are constant values (Zod schema defaults).
const ISSUE_FILTER_DEFAULTS = IssueFiltersSchema.parse({});
const PR_FILTER_DEFAULTS = PullRequestFiltersSchema.parse({});
const ACTIONS_FILTER_DEFAULTS = ActionsFiltersSchema.parse({});

export const _testCounters = { exclusiveOwnershipRuns: 0 };

/**
 * Build a scope matcher for a custom tab's org/repo scope. Shared between
 * exclusiveCustomTabData, activeCustomTabData, and tabCounts. An empty scope
 * (no orgs, no repos) matches nothing — see isTabUnscoped, which flags this
 * state for the UI.
 */
function buildTabScopeMatcher(tab: CustomTab): (repoFullName: string) => boolean {
  const orgSet = tab.orgScope.length > 0 ? new Set(tab.orgScope.map((o) => o.toLowerCase())) : null;
  const repoSet = tab.repoScope.length > 0 ? new Set(tab.repoScope.map((r) => r.fullName.toLowerCase())) : null;
  return (repoFullName: string) => {
    if (repoSet && repoSet.has(repoFullName.toLowerCase())) return true;
    if (orgSet && orgSet.has(repoFullName.split("/")[0].toLowerCase())) return true;
    return false;
  };
}

const globalSortOptions: SortOption[] = [
  { label: "Repo", field: "repo", type: "text" },
  { label: "Title", field: "title", type: "text" },
  { label: "Author", field: "author", type: "text" },
  { label: "Comments", field: "comments", type: "number" },
  { label: "Checks", field: "checkStatus", type: "text" },
  { label: "Review", field: "reviewDecision", type: "text" },
  { label: "Size", field: "size", type: "number" },
  { label: "Created", field: "createdAt", type: "date" },
  { label: "Updated", field: "updatedAt", type: "date" },
];

// ── Shared dashboard store (module-level to survive navigation) ─────────────

interface DashboardStore {
  issues: Issue[];
  pullRequests: PullRequest[];
  workflowRuns: WorkflowRun[];
  loading: boolean;
  lastRefreshedAt: Date | null;
  refreshStartedAt: number | undefined;
}

function makeInitialDashboardState(): DashboardStore {
  return {
    issues: [],
    pullRequests: [],
    workflowRuns: [],
    loading: true,
    lastRefreshedAt: null,
    refreshStartedAt: undefined,
  };
}

let realDataCommitted = false;

const [dashboardData, setDashboardData] = createStore<DashboardStore>(makeInitialDashboardState());

function resetDashboardData(): void {
  realDataCommitted = false;
  batch(() => {
    setCleanRefreshScope(null);
    setDashboardData("issues", reconcile([], KEYED));
    setDashboardData("pullRequests", reconcile([], KEYED));
    setDashboardData("workflowRuns", reconcile([], KEYED));
    setDashboardData(makeInitialDashboardState());
  });
}

const [hasFetchedFresh, setHasFetchedFresh] = createSignal(false);
export function _resetHasFetchedFresh(value = false) { setHasFetchedFresh(value); }

/** True while the last refresh (fetched here or by the leader tab) failed in part. */
const [lastFetchHadErrors, setLastFetchHadErrors] = createSignal(false);
/** True while the loaded issues/PRs come from a truncated search (fetched here or by the leader tab). */
const [resultsTruncated, setResultsTruncated] = createSignal(false);
/** Scope and start time of the complete, error-free refresh behind the loaded issues/PRs; null when partial or unknown. */
const [cleanRefreshScope, setCleanRefreshScope] = createSignal<RefreshScope | null>(null);
/** Monotonic sequence incremented on every pollFetch start, Dashboard unmount, and session reset. */
let _pollFetchSeq = 0;

function polledRepoSet(): Set<string> {
  const repos = new Set<string>();
  for (const r of config.selectedRepos) repos.add(r.fullName.toLowerCase());
  for (const r of config.upstreamRepos) repos.add(r.fullName.toLowerCase());
  return repos;
}

function buildRefreshScope(startedAt: number): RefreshScope {
  return {
    repos: [...polledRepoSet()],
    searchKey: JSON.stringify([
      (user()?.login ?? "").toLowerCase(),
      // Type matters: bots are also searched as `login[bot]`.
      config.trackedUsers.map((u) => `${u.login.toLowerCase()}:${u.type}`).toSorted(),
      config.monitoredRepos.map((r) => r.fullName.toLowerCase()).toSorted(),
    ]),
    startedAt,
  };
}

/** Restores what a snapshot says about how complete its data is. Call in the batch that applies its items. */
function applySnapshotCompleteness(snap: DashboardSnapshotState): void {
  const truncated = snap.resultsTruncated ?? false;
  const hadErrors = snap.fetchHadErrors ?? false;
  setDashboardData("refreshStartedAt", snap.cleanRefreshScope?.startedAt ?? snap.refreshStartedAt);
  setResultsTruncated(truncated);
  setLastFetchHadErrors(hadErrors);
  setCleanRefreshScope(!truncated && !hadErrors ? (snap.cleanRefreshScope ?? null) : null);
}

/** Recheck scope and pin times after any asynchronous verification and on snapshot adoption. */
function missingTrackedItems(
  issues: readonly Issue[],
  pullRequests: readonly PullRequest[],
  scope: RefreshScope,
): TrackedItem[] {
  if (!config.enableTracking || viewState.trackedItems.length === 0) return [];

  const currentScope = buildRefreshScope(scope.startedAt);
  if (scope.searchKey !== currentScope.searchKey) return [];

  const fetchedRepos = new Set(scope.repos.map((repo) => repo.toLowerCase()));
  // An import or another tab can change the repo set while retaining the pinned repo.
  if (fetchedRepos.size === 0 || !setsEqual(fetchedRepos, new Set(currentScope.repos))) return [];

  const liveIssueIds = new Set(issues.map((i) => i.id));
  const livePrIds = new Set(pullRequests.map((p) => p.id));
  return viewState.trackedItems.filter((item) =>
    item.source === "github" && item.type !== "jiraIssue" &&
    fetchedRepos.has(item.repoFullName.toLowerCase()) && scope.startedAt >= item.addedAt &&
    !(item.type === "issue" ? liveIssueIds : livePrIds).has(item.id),
  );
}

function monitorsAllActivity(item: TrackedItem): boolean {
  return config.monitoredRepos.some((r) => r.fullName.toLowerCase() === item.repoFullName.toLowerCase());
}

function pruneTrackedItemsForCleanRefresh(
  issues: readonly Issue[],
  pullRequests: readonly PullRequest[],
  scope: RefreshScope,
): void {
  const confirmed = new Set(scope.closedPinKeys);
  const pruneKeys = new Set<string>();
  for (const item of missingTrackedItems(issues, pullRequests, scope)) {
    const key = `${item.type}:${item.id}`;
    // Only monitor-all searches cover every open item in a repository.
    if (monitorsAllActivity(item) || confirmed.has(key)) pruneKeys.add(key);
  }
  if (pruneKeys.size > 0) pruneClosedTrackedItems(pruneKeys);
}

// Jira state — module-level to persist across DashboardPage remounts (e.g., Settings → Dashboard navigation)
const [jiraIssues, setJiraIssues] = createSignal<JiraIssue[]>([]);
const [jiraLoading, setJiraLoading] = createSignal(false);
const [jiraKeyMap, setJiraKeyMap] = createSignal<ReadonlyMap<string, JiraIssue | null>>(new Map());
let _jiraFetching = false;
let _inFlightJiraScope: string | null = null;
let _jiraPendingRerun = false;
let lastJiraFetchStartedAt = 0;

// Dependency dashboard state — module-level for same reasons as jira state above
const [abandonedDepsMap, setAbandonedDepsMap] = createSignal<Map<string, AbandonedDependency[]>>(new Map());
const [dashboardIssueUrls, setDashboardIssueUrls] = createSignal<Map<string, string>>(new Map());
function loadDepMetaCache(): Map<number, VersionInfo> {
  try {
    const raw = localStorage.getItem?.(DEP_META_STORAGE_KEY);
    if (!raw) return new Map();
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const map = new Map<number, VersionInfo>();
    for (const [k, v] of Object.entries(parsed)) {
      const id = Number(k);
      if (!isNaN(id) && v && typeof v === "object") map.set(id, v);
    }
    return map;
  } catch {
    return new Map();
  }
}

function persistDepMeta(meta: ReadonlyMap<number, VersionInfo>): void {
  try {
    const obj: Record<number, VersionInfo> = {};
    for (const [k, v] of meta) obj[k] = v;
    localStorage.setItem(DEP_META_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // Non-critical — storage may be full
  }
}

const MAX_DASHBOARD_BODY_CACHE_ENTRIES = 500;
const MAX_DASHBOARD_BODY_CACHE_KEY_LENGTH = 128;
const MAX_ABANDONED_DEPS_PER_ENTRY = 200;
const MAX_DATASOURCE_LENGTH = 128;
const MAX_PACKAGE_NAME_LENGTH = 512;
const MAX_TIMESTAMP_LENGTH = 64;
const DISALLOWED_CACHE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const AbandonedDependencySchema = z.object({
  datasource: z.string().min(1).max(MAX_DATASOURCE_LENGTH),
  packageName: z.string().min(1).max(MAX_PACKAGE_NAME_LENGTH),
  lastUpdated: z.string().min(1).max(MAX_TIMESTAMP_LENGTH),
});

const CachedDashboardBodyEntrySchema = z.object({
  updatedAt: z.string().min(1).max(MAX_TIMESTAMP_LENGTH),
  deps: z.array(AbandonedDependencySchema).max(MAX_ABANDONED_DEPS_PER_ENTRY),
});

type CachedDashboardBodyEntry = z.infer<typeof CachedDashboardBodyEntrySchema>;

// Root is validated loosely so one corrupt entry does not discard the rest of the cache.
const DashboardBodyCacheRootSchema = z.record(z.string(), z.unknown());

export function loadDashboardBodyCache(): Map<string, CachedDashboardBodyEntry> {
  try {
    const raw = localStorage.getItem?.(DASHBOARD_BODIES_STORAGE_KEY);
    if (!raw) return new Map();
    const root = DashboardBodyCacheRootSchema.safeParse(JSON.parse(raw) as unknown);
    if (!root.success) return new Map();
    const map = new Map<string, CachedDashboardBodyEntry>();
    for (const [k, v] of Object.entries(root.data)) {
      if (map.size >= MAX_DASHBOARD_BODY_CACHE_ENTRIES) break;
      if (!k || k.length > MAX_DASHBOARD_BODY_CACHE_KEY_LENGTH || DISALLOWED_CACHE_KEYS.has(k)) continue;
      const entry = CachedDashboardBodyEntrySchema.safeParse(v);
      if (entry.success) map.set(k, entry.data);
    }
    return map;
  } catch {
    return new Map();
  }
}

function persistDashboardBodyCache(cache: ReadonlyMap<string, CachedDashboardBodyEntry>): void {
  try {
    const obj: Record<string, CachedDashboardBodyEntry> = {};
    const entries = [...cache.entries()];
    const start = Math.max(0, entries.length - MAX_DASHBOARD_BODY_CACHE_ENTRIES);
    for (const [k, v] of entries.slice(start)) {
      obj[k] = v;
    }
    localStorage.setItem?.(DASHBOARD_BODIES_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // Non-critical — storage may be full
  }
}

const [depMeta, setDepMeta] = createSignal<ReadonlyMap<number, VersionInfo>>(loadDepMetaCache());
let _fetchingDashboardBodies = false;
let _fetchingDepBodies = false;

const [approvingPRIds, setApprovingPRIds] = createSignal<ReadonlySet<number>>(new Set<number>());
const RECENT_APPROVAL_TTL_MS = 60_000;
const recentlyApprovedPRs = new Map<
  number,
  { headSha: string; reviewDecision: PullRequest["reviewDecision"]; approvedAt: number }
>();

function applyRecentApprovalGuard(pr: PullRequest, currentLogin: string): void {
  const now = Date.now();
  for (const [id, entry] of recentlyApprovedPRs) {
    if (now - entry.approvedAt > RECENT_APPROVAL_TTL_MS) {
      recentlyApprovedPRs.delete(id);
    }
  }
  const entry = recentlyApprovedPRs.get(pr.id);
  if (!entry) return;
  if ((pr.headSha && pr.headSha !== entry.headSha) || (pr.checkStatusStale && !pr.headSha)) {
    recentlyApprovedPRs.delete(pr.id);
    return;
  }
  // Keep the entry for the full 60s TTL even if Phase 2 `nodes()` already shows
  // `viewerLatestReviewState === "APPROVED"`, because Phase 1's search index can lag
  // behind `nodes()` on `reviewDecision` ("REVIEW_REQUIRED" / "CHANGES_REQUESTED" vs "APPROVED").
  pr.viewerLatestReviewState = "APPROVED";
  pr.viewerReviewRequested = false;
  pr.reviewDecision = entry.reviewDecision;
  const loginLower = currentLogin.toLowerCase();
  if (loginLower && !pr.reviewerLogins.some((r) => r.toLowerCase() === loginLower)) {
    pr.reviewerLogins = [...pr.reviewerLogins, loginLower];
  }
}

const [markingReadyPRIds, setMarkingReadyPRIds] = createSignal<ReadonlySet<number>>(new Set<number>());
const RECENT_READY_TTL_MS = 60_000;
const recentlyMarkedReadyPRs = new Map<
  number,
  { reviewDecision: PullRequest["reviewDecision"]; markedAt: number }
>();

function applyRecentReadyGuard(pr: PullRequest): void {
  const now = Date.now();
  for (const [id, entry] of recentlyMarkedReadyPRs) {
    if (now - entry.markedAt > RECENT_READY_TTL_MS) {
      recentlyMarkedReadyPRs.delete(id);
    }
  }
  const entry = recentlyMarkedReadyPRs.get(pr.id);
  if (!entry) return;
  pr.draft = false;
  if (pr.reviewDecision === null && entry.reviewDecision !== null) {
    pr.reviewDecision = entry.reviewDecision;
  }
}

export function applyHotPollPRUpdates(
  state: { pullRequests: PullRequest[] },
  prUpdates: ReadonlyMap<number, HotPRStatusUpdate>,
  currentLogin = ""
): Set<number> {
  const terminalPrIds = new Set<number>();
  for (const [prId, update] of prUpdates) {
    const s = update.state;
    if (s === "CLOSED" || s === "MERGED") terminalPrIds.add(prId);
  }
  const loginLower = currentLogin.toLowerCase();
  for (const pr of state.pullRequests) {
    const update = prUpdates.get(pr.id);
    if (!update) continue;
    pr.state = update.state; // detect closed/merged quickly
    if (typeof update.draft === "boolean") pr.draft = update.draft;
    if (update.updatedAt) {
      pr.updatedAt = update.updatedAt;
    }
    pr.checkStatus = update.checkStatus;
    if (pr.checkStatusStale) pr.checkStatusStale = false;
    pr.reviewDecision = update.reviewDecision;
    if (update.headSha) {
      pr.headSha = update.headSha;
    }
    if (update.autoMergeMethod !== undefined) {
      pr.autoMergeMethod = update.autoMergeMethod;
    }
    if (update.viewerLatestReviewState !== undefined) {
      pr.viewerLatestReviewState = update.viewerLatestReviewState;
    }
    if (update.viewerReviewRequested !== undefined) {
      if (update.viewerReviewRequested) {
        pr.viewerReviewRequested = true;
      } else if (update.viewerLatestReviewState === "APPROVED") {
        pr.viewerReviewRequested = false;
      }
    }
    if (
      loginLower &&
      (pr.viewerReviewRequested || pr.viewerLatestReviewState != null) &&
      !pr.reviewerLogins.some((r) => r.toLowerCase() === loginLower)
    ) {
      pr.reviewerLogins = [...pr.reviewerLogins, loginLower];
    }
    applyRecentReadyGuard(pr);
    applyRecentApprovalGuard(pr, currentLogin);
  }
  if (terminalPrIds.size > 0) {
    state.pullRequests = state.pullRequests.filter((pr) => !terminalPrIds.has(pr.id));
  }
  return terminalPrIds;
}

// Skip retrying a dep-PR body fetch that errored/timed out on its last attempt until
// this cooldown elapses — prevents burning a full GRAPHQL_BODY_FETCH_TIMEOUT_MS timeout,
// an undeduped Sentry event, and a repeated user notification every poll cycle for as
// long as the underlying failure (e.g. a secondary-rate-limit stall) persists.
export const DEP_BODY_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;
const _depBodyFailureCooldown = new Map<number, number>();
const _dashboardBodyCache = loadDashboardBodyCache();
function seedCachedDashboardBodies(): void {
  if (!config.dependencies?.enabled || _dashboardBodyCache.size === 0 || dashboardData.issues.length === 0) return;
  const botLogins = expandBotLogins(
    (config.trackedUsers ?? []).filter((u) => u.type === "bot").map((u) => u.login.toLowerCase()),
  );
  const excludedOrgs = config.dependencies?.excludedOrgs ?? [];
  const excludedRepos = config.dependencies?.excludedRepos ?? [];
  const depRepos = new Set(
    dashboardData.pullRequests
      .filter(
        (pr) =>
          pr.state === "OPEN" &&
          isDependencyPr(pr, botLogins) &&
          !isRepoExcludedFromDependencies(pr.repoFullName, excludedOrgs, excludedRepos),
      )
      .map((pr) => pr.repoFullName),
  );
  if (depRepos.size === 0) return;
  const relevant = findDashboardIssues(dashboardData.issues, botLogins).filter((di) =>
    depRepos.has(di.repoFullName),
  );
  if (relevant.length === 0) return;
  const seededAbandoned = new Map<string, AbandonedDependency[]>();
  const seededUrls = new Map<string, string>();
  for (const di of relevant) {
    const cached = _dashboardBodyCache.get(di.nodeId);
    if (cached && cached.updatedAt === di.updatedAt) {
      seededAbandoned.set(di.repoFullName, cached.deps);
    }
    seededUrls.set(di.repoFullName, di.htmlUrl);
  }
  if (seededAbandoned.size > 0) setAbandonedDepsMap(seededAbandoned);
  if (seededUrls.size > 0) setDashboardIssueUrls(seededUrls);
}
const _dashboardBodyFailureCooldown = new Map<string, number>();

let _dashboardSessionEpoch = 0;
let lastKnownLogin: string | undefined;
let lastRemoteRefreshAt = 0;
let lastAppliedRemoteRefreshAt = 0;
let stopLeader: (() => void) | undefined;

setNotifierGate(
  () => isLeader() || (typeof document === "undefined" || document.visibilityState === "visible"),
);

function broadcastSeen(data: DashboardData): void {
  const login = user()?.login;
  if (!login) return;
  const visible = typeof document === "undefined" || document.visibilityState === "visible";
  if (!isLeader() && !visible) return;
  const issueIds = data.issues.slice(0, MAX_SEEN_IDS).map((i) => i.id);
  const prIds = data.pullRequests.slice(0, MAX_SEEN_IDS).map((p) => p.id);
  const runIds = data.workflowRuns.slice(0, MAX_SEEN_IDS).map((r) => r.id);
  if (issueIds.length === 0 && prIds.length === 0 && runIds.length === 0) return;
  broadcast({ type: "seen", login, issueIds, prIds, runIds });
}

function destroyCoordinators(): void {
  const coord = _coordinator();
  if (coord) {
    coord.destroy();
    if (_coordinator() === coord) _setCoordinator(null);
  }
  const hotCoord = _hotCoordinator();
  if (hotCoord) {
    hotCoord.destroy();
    if (_hotCoordinator() === hotCoord) _setHotCoordinator(null);
  }
  const eventsCoord = _eventsCoordinator();
  if (eventsCoord) {
    eventsCoord.destroy();
    if (_eventsCoordinator() === eventsCoord) _setEventsCoordinator(null);
  }
  _mergeQueueLoadToken = null;
  _mergeQueueLoadFailed = false;
  _mergeQueueController?.destroy();
  _mergeQueueController = null;
}

let _mergeQueueController: ReturnType<typeof createMergeQueueController> | null = null;
/** Identifies the import() in flight; cleared on unmount and sign-out so a late one creates nothing. */
let _mergeQueueLoadToken: symbol | null = null;
let _mergeQueueLoadFailed = false;

function loadMergeQueueController(): void {
  const token = Symbol("merge-queue-load");
  _mergeQueueLoadToken = token;
  _mergeQueueLoadFailed = false;
  // Managed: the badge is optional, so a missing chunk must not reload the page.
  withManagedChunkImport(() => import("../../lib/merge-queue-controller"))
    .then((mod: typeof import("../../lib/merge-queue-controller") | undefined) => {
      if (_mergeQueueLoadToken !== token) return undefined;
      // Vite resolves a cancelled preload with undefined instead of rejecting.
      if (!mod) throw new Error("Merge queue chunk is missing");
      _mergeQueueController = mod.createMergeQueueController({
        getPullRequests: () => dashboardData.pullRequests,
        getLogin: () => user()?.login ?? "",
        getRepos: () => [
          ...new Map([...config.selectedRepos, ...config.upstreamRepos].map((r) => [r.fullName.toLowerCase(), r])).values(),
        ],
        getPinnedPrIds: () =>
          new Set(config.enableTracking ? viewState.trackedItems.filter((t) => t.type === "pullRequest").map((t) => t.id) : []),
        getIntervalSec: () => config.hotPollInterval,
        isLeader,
      });
      _mergeQueueLoadToken = null;
      if (dashboardData.lastRefreshedAt) _mergeQueueController.onFullRefresh();
      return undefined;
    })
    .catch((err: unknown) => {
      if (_mergeQueueLoadToken !== token) return;
      _mergeQueueLoadToken = null;
      _mergeQueueLoadFailed = true;
      console.warn("[dashboard] Merge queue chunk load failed:", err);
      setMergeQueueLoadFailed();
    });
}

function refreshMergeQueues(): void {
  if (_mergeQueueController) _mergeQueueController.onFullRefresh();
  else if (_mergeQueueLoadFailed) loadMergeQueueController();
}

function clearSessionDashboardState(): void {
  _dashboardSessionEpoch++;
  _pollFetchSeq++;
  lastRemoteRefreshAt = 0;
  lastAppliedRemoteRefreshAt = 0;
  _targetedPushedEnrichmentDegraded = false;
  resetDashboardData();
  resetMergeQueueState();
  setHasFetchedFresh(false);
  setJiraIssues([]);
  setJiraLoading(false);
  setJiraKeyMap(new Map());
  _jiraFetching = false;
  _inFlightJiraScope = null;
  _jiraPendingRerun = false;
  lastJiraFetchStartedAt = 0;
  setAbandonedDepsMap(new Map());
  setDashboardIssueUrls(new Map());
  setDepMeta(new Map());
  localStorage.removeItem?.(DEP_META_STORAGE_KEY);
  localStorage.removeItem?.(DASHBOARD_BODIES_STORAGE_KEY);
  _fetchingDashboardBodies = false;
  _fetchingDepBodies = false;
  _depBodyFailureCooldown.clear();
  _dashboardBodyCache.clear();
  _dashboardBodyFailureCooldown.clear();
  resetBodyFetchFailures();
  setApprovingPRIds(new Set<number>());
  recentlyApprovedPRs.clear();
  setMarkingReadyPRIds(new Set<number>());
  recentlyMarkedReadyPRs.clear();
  resetAbandonedPatternCache();
  clearHotSets();
  _consecutiveInterruptedRefreshes.graphql = 0;
  _consecutiveInterruptedRefreshes.rest = 0;
}

// Registered at module scope so cross-tab sync survives Dashboard -> Settings -> Dashboard remounts.
onMessage((msg) => {
  if (msg.type === "seen") {
    markSeen({ issueIds: msg.issueIds, prIds: msg.prIds, runIds: msg.runIds });
  } else if (msg.type === "refreshed") {
    const clampedAt = Math.min(msg.at, Date.now());
    if (clampedAt > lastRemoteRefreshAt) {
      lastRemoteRefreshAt = clampedAt;
    }
  } else if (msg.type === "cleared") {
    stopLeader?.();
    stopLeader = undefined;
    _resetNotificationState();
    clearSessionDashboardState();
    destroyCoordinators();
    if (!user()?.login) {
      lastKnownLogin = undefined;
    }
    void clearSnapshotIfLogin(msg.prevLogin);
  }
});

// Clear dashboard data and stop polling on logout to prevent cross-user data leakage
onAuthCleared(() => {
  const prevLogin = lastKnownLogin;
  lastRemoteRefreshAt = 0;
  if (prevLogin) {
    broadcast({ type: "cleared", prevLogin });
  }
  stopLeader?.();
  stopLeader = undefined;
  clearSessionDashboardState();
  destroyCoordinators();
  // Sync lastKnownLogin with the active user (undefined after logout, or the new
  // login if identity switched while unmounted).
  queueMicrotask(() => {
    lastKnownLogin = user()?.login;
  });
});

let _targetedPushedEnrichmentDegraded = false;
const KEYED = { key: "id", merge: true } as const;

/**
 * Refreshes interrupted by a secondary rate limit keep previously loaded items for
 * at most this many in a row; after that the dashboard shows only fetched data, so
 * closed items can't linger indefinitely for configs that trip the limit every cycle.
 */
const MAX_CONSECUTIVE_INTERRUPTED_MERGES = 3;
/** Consecutive refreshes interrupted per API (GraphQL: issues + PRs; REST: workflow runs). */
const _consecutiveInterruptedRefreshes = { graphql: 0, rest: 0 };

/** Fetched runs win; previous runs are kept only for selected repos with no fetched runs. */
function mergeRunsForSkippedRepos(previous: readonly WorkflowRun[], fetched: readonly WorkflowRun[]): WorkflowRun[] {
  const selectedRepos = new Set(config.selectedRepos.map((r) => r.fullName.toLowerCase()));
  const fetchedRepos = new Set(fetched.map((run) => run.repoFullName.toLowerCase()));
  return mergeById(
    previous.filter((run) => selectedRepos.has(run.repoFullName.toLowerCase()) && !fetchedRepos.has(run.repoFullName.toLowerCase())),
    fetched,
  );
}

async function pollFetch(force = false): Promise<DashboardData> {
  // Only show skeleton on initial load (no data yet).
  // Subsequent refreshes keep existing data visible — the coordinator's
  // isRefreshing signal handles the "Refreshing..." indicator.
  if (!dashboardData.lastRefreshedAt) {
    setDashboardData("loading", true);
  }
  const fetchEpoch = identityEpoch();
  const sessionEpoch = _dashboardSessionEpoch;
  const pollSeq = ++_pollFetchSeq;
  const isStalePoll = (): boolean =>
    fetchEpoch !== identityEpoch() || sessionEpoch !== _dashboardSessionEpoch || pollSeq !== _pollFetchSeq;
  // Captured before fetching: config or tracked items can change while the fetch is in flight.
  const requestedScope = untrack(() => buildRefreshScope(Date.now()));
  try {
    // Two-phase rendering: phase 1 callback fires with light issues + PRs
    // so the UI renders immediately. Phase 2 (enrichment + workflow runs)
    // arrives when fetchAllData resolves.
    const data = await fetchAllData((lightData) => {
      if (isStalePoll()) return;
      // Phase 1: render light issues + PRs immediately — but only on initial
      // load (no cached or previously loaded data). Replacing existing data
      // with phase-1 results causes PR badge flicker and would overwrite
      // loaded issues before a rate-limited phase-2 merge can preserve them.
      if (dashboardData.pullRequests.length === 0 && dashboardData.issues.length === 0) {
        realDataCommitted = true;
        batch(() => {
          // Phase 1 only carries partial light results — clear any prior clean-refresh proof.
          setCleanRefreshScope(null);
          setDashboardData(
            "issues",
            reconcile(
              lightData.issues.map((i) => Object.assign({}, i)),
              KEYED,
            ),
          );
          setDashboardData(
            "pullRequests",
            reconcile(
              lightData.pullRequests.map((pr) => Object.assign({}, pr)),
              KEYED,
            ),
          );
          setDashboardData({ loading: false, lastRefreshedAt: new Date(), refreshStartedAt: requestedScope.startedAt });
        });
      }
    }, force);
    if (isStalePoll()) {
      throw new StaleIdentityError();
    }
    const interrupted = data.rateLimitInterrupted;
    const wasInterrupted = Boolean(interrupted?.graphql || interrupted?.rest);
    for (const scope of ["graphql", "rest"] as const) {
      _consecutiveInterruptedRefreshes[scope] = interrupted?.[scope] ? _consecutiveInterruptedRefreshes[scope] + 1 : 0;
    }
    // An interrupted fetch is partial even if it carried no error entries; treat it
    // as errored so tracked-item auto-removal waits for a clean refresh.
    const hasErrors = data.errors.length > 0 || wasInterrupted;
    const hasNonRateLimitError = data.errors.some(
      (e) => !e.secondaryRateLimit && !isSecondaryRateLimitMessage(e.message),
    );

    // When a non-rate-limit failure returns no data, keep the stale dashboard
    // visible rather than wiping it to empty. Rate-limit-only interrupted refreshes
    // fall through to the per-scope merge/filter logic below so deselected repos
    // are dropped and stale items expire after MAX_CONSECUTIVE_INTERRUPTED_MERGES.
    if ((!wasInterrupted || hasNonRateLimitError) && hasErrors && data.issues.length === 0 && data.pullRequests.length === 0 && data.workflowRuns.length === 0) {
      setLastFetchHadErrors(hasErrors);
      setDashboardData("loading", false);
      return data;
    }

    const isCompleteClean = !hasErrors && !(data.resultsTruncated ?? false);
    const missing = isCompleteClean ? missingTrackedItems(data.issues, data.pullRequests, requestedScope) : [];
    const toVerify = missing.filter((item) => !monitorsAllActivity(item));
    if (toVerify.length > 0) {
      requestedScope.closedPinKeys = await fetchClosedPinKeys(toVerify);
      if (isStalePoll()) throw new StaleIdentityError();
    }

    const now = new Date();
    const currentLogin = user()?.login ?? "";
    const previousIssues = unwrap(dashboardData.issues);
    const previousPullRequests = unwrap(dashboardData.pullRequests);
    const previousRuns = unwrap(dashboardData.workflowRuns);
    const freshPullRequests = fallbackToPreviousEnrichment(previousPullRequests, data.pullRequests);
    // A secondary rate limit skipped part of this fetch: fetched items win by id and
    // previously loaded items from still-polled repos are kept, for at most
    // MAX_CONSECUTIVE_INTERRUPTED_MERGES refreshes in a row.
    const keepPrevious = (scope: "graphql" | "rest"): boolean =>
      Boolean(interrupted?.[scope]) && _consecutiveInterruptedRefreshes[scope] <= MAX_CONSECUTIVE_INTERRUPTED_MERGES;
    const polledRepos = keepPrevious("graphql") ? polledRepoSet() : null;
    const issues = polledRepos
      ? mergeById(previousIssues.filter((i) => polledRepos.has(i.repoFullName.toLowerCase())), data.issues)
      : data.issues;
    const pullRequests = polledRepos
      ? mergeById(previousPullRequests.filter((pr) => polledRepos.has(pr.repoFullName.toLowerCase())), freshPullRequests)
      : freshPullRequests;
    for (const pr of pullRequests) {
      applyRecentReadyGuard(pr);
      applyRecentApprovalGuard(pr, currentLogin);
    }
    // A repo's fetched runs are authoritative; previous runs are kept only for
    // selected repos that returned none this time.
    const runs = keepPrevious("rest") ? mergeRunsForSkippedRepos(previousRuns, data.workflowRuns) : data.workflowRuns;
    const filteredRuns = config.enableActions ? runs : [];
    const hasMergedData = issues.length > 0 || pullRequests.length > 0 || filteredRuns.length > 0;
    const hadPreviousData = previousIssues.length > 0 || previousPullRequests.length > 0 || previousRuns.length > 0;
    const committedData = !wasInterrupted || hasMergedData || hadPreviousData;
    if (committedData) {
      realDataCommitted = true;
    }
    batch(() => {
      setLastFetchHadErrors(hasErrors);
      setResultsTruncated(data.resultsTruncated ?? false);
      setCleanRefreshScope(isCompleteClean ? requestedScope : null);
      if (committedData) {
        setHasFetchedFresh(true);
      }
      setDashboardData("issues", reconcile(issues, KEYED));
      setDashboardData("pullRequests", reconcile(pullRequests, KEYED));
      setDashboardData("workflowRuns", reconcile(filteredRuns, KEYED));
      setDashboardData({ loading: false, lastRefreshedAt: now, refreshStartedAt: requestedScope.startedAt });
    });
    if (_dashboardBodyCache.size > 0 && abandonedDepsMap().size === 0) {
      seedCachedDashboardBodies();
    }
    const hotPullRequests = pinRecentlyMutatedPRs(pullRequests);
    rebuildHotSets({ ...data, issues, pullRequests: hotPullRequests, workflowRuns: filteredRuns });
    // Persist for stale-while-revalidate on full page reload.
    // Errors are transient and not persisted.
    const snapshotLogin = user()?.login;
    if (snapshotLogin && committedData) {
      const writePromise = writeSnapshot(currentSnapshotState(), snapshotLogin, "immediate");
      if (isLeader()) {
        void (async () => {
          const written = await writePromise;
          if (
            written &&
            isLeader() &&
            !isStalePoll() &&
            user()?.login?.toLowerCase() === snapshotLogin.toLowerCase()
          ) {
            broadcast({ type: "refreshed", login: snapshotLogin, at: Date.now() });
          }
        })();
      }
      if (missing.length > 0) {
        // Pin removals sync separately from the dashboard. A losing writer must not
        // publish a removal, but unavailable snapshot storage shouldn't block cleanup.
        const written = await writePromise;
        const stored = written ? null : await loadSnapshot(snapshotLogin);
        if (isStalePoll()) throw new StaleIdentityError();
        const newer = (stored?.refreshStartedAt ?? 0) > requestedScope.startedAt;
        if (!newer && cleanRefreshScope() === requestedScope) {
          untrack(() => pruneTrackedItemsForCleanRefresh(issues, pullRequests, requestedScope));
        }
      }
    }
    _targetedPushedEnrichmentDegraded = false;
    // Callers (backfill-error escalation, new-item detection) see only freshly fetched PRs.
    return { ...data, pullRequests: freshPullRequests };
  } catch (err) {
    // A poll started under a previous identity or unmounted dashboard must not touch
    // the current store, token, or error surfaces.
    if (isStalePoll()) {
      throw err instanceof StaleIdentityError ? err : new StaleIdentityError();
    }
    setDashboardData("loading", false);
    throw err;
  }
}

const [_coordinator, _setCoordinator] = createSignal<ReturnType<typeof createPollCoordinator> | null>(null);
const [_hotCoordinator, _setHotCoordinator] = createSignal<{ destroy: () => void } | null>(null);
const [_eventsCoordinator, _setEventsCoordinator] = createSignal<{ destroy: () => void } | null>(null);

function currentSnapshotState(): DashboardSnapshotState {
  const truncated = resultsTruncated();
  const hadErrors = lastFetchHadErrors();
  const scope = !truncated && !hadErrors ? cleanRefreshScope() : null;
  return {
    issues: unwrap(dashboardData.issues),
    pullRequests: unwrap(dashboardData.pullRequests),
    workflowRuns: unwrap(dashboardData.workflowRuns),
    lastRefreshedAt: dashboardData.lastRefreshedAt,
    refreshStartedAt: dashboardData.refreshStartedAt,
    ...(truncated ? { resultsTruncated: true } : {}),
    ...(hadErrors ? { fetchHadErrors: true } : {}),
    ...(scope ? { cleanRefreshScope: { ...scope, repos: [...scope.repos] } } : {}),
  };
}

function persistDashboardSnapshot(): void {
  const login = user()?.login;
  if (!login) return;
  void writeSnapshot(currentSnapshotState(), login, "debounced");
}

// Mutates data.issues[].surfacedBy and data.pullRequests[].surfacedBy in-place before merging.
function handleTargetedData(data: DashboardData, affectedRepos: string[], epoch: number): void {
  if (epoch !== identityEpoch()) return;
  const affectedSet = new Set(affectedRepos.map(r => r.toLowerCase()));
  const currentIssues = unwrap(dashboardData.issues);
  const currentPRs = unwrap(dashboardData.pullRequests);
  const currentRuns = unwrap(dashboardData.workflowRuns);

  // Build surfacedBy index from old store items BEFORE the merge
  const oldSurfacedByIssues = new Map<number, string[]>();
  for (const i of currentIssues) {
    if (affectedSet.has(i.repoFullName.toLowerCase()) && i.surfacedBy?.length) {
      oldSurfacedByIssues.set(i.id, i.surfacedBy);
    }
  }
  const oldSurfacedByPRs = new Map<number, string[]>();
  const existingPRById = new Map<number, PullRequest>();
  for (const pr of currentPRs) {
    existingPRById.set(pr.id, pr);
    if (affectedSet.has(pr.repoFullName.toLowerCase()) && pr.surfacedBy?.length) {
      oldSurfacedByPRs.set(pr.id, pr.surfacedBy);
    }
  }

  // Merge surfacedBy into targeted results before appending
  for (const item of data.issues) {
    const oldSb = oldSurfacedByIssues.get(item.id);
    if (oldSb) {
      item.surfacedBy = [...new Set([...(item.surfacedBy ?? []), ...oldSb])];
    }
  }
  const currentLogin = user()?.login ?? "";
  for (const pr of data.pullRequests) {
    const oldSb = oldSurfacedByPRs.get(pr.id);
    if (oldSb) {
      pr.surfacedBy = [...new Set([...(pr.surfacedBy ?? []), ...oldSb])];
    }
    const existingPr = existingPRById.get(pr.id);
    if (existingPr && pr.enriched === false && existingPr.enriched !== false) {
      const revisionChanged = hasRevisionChanged(existingPr, pr);
      Object.assign(pr, pickEnrichmentFields(existingPr));
      pr.enriched = existingPr.enriched;
      if (revisionChanged || existingPr.checkStatusStale) {
        markCheckStatusStale(pr);
      } else {
        pr.checkStatusStale = existingPr.checkStatusStale;
      }
    } else if (existingPr && pr.checkStatusStale && existingPr.enriched !== false && !existingPr.checkStatusStale) {
      if (isSameRevision(existingPr, pr)) {
        pr.checkStatus = existingPr.checkStatus;
        pr.checkStatusStale = false;
      } else {
        pr.checkStatus = null;
        pr.checkStatusStale = true;
      }
    }
    applyRecentReadyGuard(pr);
    applyRecentApprovalGuard(pr, currentLogin);
  }

  // ID-based merge: replace targeted items, keep unaffected + tracked-user-only items
  const newIssueIds = new Set(data.issues.map(i => i.id));
  const mergedIssues = [
    ...currentIssues.filter(i =>
      !affectedSet.has(i.repoFullName.toLowerCase()) ||
      !newIssueIds.has(i.id)
    ),
    ...data.issues,
  ];
  const newPRIds = new Set(data.pullRequests.map(pr => pr.id));
  const mergedPRs = [
    ...currentPRs.filter(pr =>
      !affectedSet.has(pr.repoFullName.toLowerCase()) ||
      !newPRIds.has(pr.id)
    ),
    ...data.pullRequests,
  ];
  const targetedRuns = config.enableActions ? data.workflowRuns : [];
  const newRunIds = new Set(targetedRuns.map(r => r.id));
  const mergedRuns = config.enableActions ? [
    ...currentRuns.filter(r =>
      !affectedSet.has(r.repoFullName.toLowerCase()) ||
      !newRunIds.has(r.id)
    ),
    ...targetedRuns,
  ] : [];

  realDataCommitted = true;
  batch(() => {
    setDashboardData("issues", reconcile(mergedIssues, KEYED));
    setDashboardData("pullRequests", reconcile(mergedPRs, KEYED));
    setDashboardData("workflowRuns", reconcile(mergedRuns, KEYED));
  });

  const targetedBackfillErrors = data.errors.filter(isBackfillError);
  pushApiErrors(data.errors.filter((err) => !isBackfillError(err)));
  if (
    targetedBackfillErrors.length > 0 &&
    (targetedBackfillErrors.some((e) => !e.retryable) || hasDegradedEnrichment(data.pullRequests))
  ) {
    _targetedPushedEnrichmentDegraded = true;
    pushEnrichmentDegraded();
  } else if (
    _targetedPushedEnrichmentDegraded &&
    targetedBackfillErrors.length === 0 &&
    !hasDegradedEnrichment(dashboardData.pullRequests)
  ) {
    _targetedPushedEnrichmentDegraded = false;
    dismissNotificationBySource(PR_ENRICHMENT_NOTIFICATION_SOURCE);
  }

  if (hasFetchedFresh() || isNotificationsInitialized()) {
    const newItems = detectNewItems(data);
    dispatchNotifications(newItems, config);
    broadcastSeen(data);
  }

  const hotTargetedPullRequests = pinRecentlyMutatedPRs(data.pullRequests);
  seedHotSetsFromTargeted({ ...data, pullRequests: hotTargetedPullRequests, workflowRuns: targetedRuns });
  persistDashboardSnapshot();
}

function pinRecentlyMutatedPRs(pullRequests: PullRequest[]): PullRequest[] {
  if (recentlyMarkedReadyPRs.size === 0 && recentlyApprovedPRs.size === 0) {
    return pullRequests;
  }
  return pullRequests.map((pr) =>
    (recentlyMarkedReadyPRs.has(pr.id) || recentlyApprovedPRs.has(pr.id)) && pr.nodeId
      ? { ...pr, enriched: true, checkStatus: "running" as const, hotPollPinned: true }
      : pr
  );
}

export default function DashboardPage() {
  const [hotPollingPRIds, setHotPollingPRIds] = createSignal<ReadonlySet<number>>(new Set());
  const [hotPollingRunIds, setHotPollingRunIds] = createSignal<ReadonlySet<number>>(new Set());
  const [rlDetail, setRlDetail] = createSignal<string>("Loading...");

  // Keep lastKnownLogin populated without ever clearing it when user() becomes null
  // so onAuthCleared can still broadcast `cleared` with the previous login.
  createEffect(() => {
    const login = user()?.login;
    if (login) lastKnownLogin = login;
  });

  async function applyFollowerSnapshot(): Promise<void> {
    if (isLeader()) return;
    const login = user()?.login;
    if (!login) return;
    const epoch = identityEpoch();
    const clearGen = _dashboardSessionEpoch;
    const targetAt = lastRemoteRefreshAt;
    const snap = await loadSnapshot(login);
    if (
      isLeader() ||
      epoch !== identityEpoch() ||
      clearGen !== _dashboardSessionEpoch ||
      user()?.login?.toLowerCase() !== login.toLowerCase()
    ) {
      return;
    }
    if (!snap) {
      lastAppliedRemoteRefreshAt = Math.max(lastAppliedRemoteRefreshAt, targetAt);
      const isStaleVisible =
        typeof document !== "undefined" &&
        document.visibilityState === "visible" &&
        Date.now() - (dashboardData.lastRefreshedAt?.getTime() ?? 0) > REVISIT_THRESHOLD_MS;
      if (dashboardData.loading || !hasFetchedFresh() || isStaleVisible) {
        _coordinator()?.manualRefresh();
      }
      return;
    }
    const currentRefreshedMs = dashboardData.lastRefreshedAt?.getTime() ?? 0;
    const snapTime = snap.lastRefreshedAt?.getTime() || snap.savedAt || 0;
    const startedAt = snap.cleanRefreshScope?.startedAt ?? snap.refreshStartedAt;
    const currentStart = dashboardData.refreshStartedAt;
    const older = startedAt !== undefined && currentStart !== undefined
      ? startedAt < currentStart
      : currentRefreshedMs > 0 && snapTime > 0 && snapTime < currentRefreshedMs;
    if (older) {
      lastAppliedRemoteRefreshAt = Math.max(lastAppliedRemoteRefreshAt, targetAt);
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "visible" &&
        Date.now() - currentRefreshedMs > REVISIT_THRESHOLD_MS
      ) {
        _coordinator()?.manualRefresh();
      }
      return;
    }
    const workflowRuns = config.enableActions ? snap.workflowRuns : [];
    realDataCommitted = true;
    batch(() => {
      applySnapshotCompleteness(snap);
      setDashboardData("issues", reconcile(snap.issues, KEYED));
      setDashboardData("pullRequests", reconcile(snap.pullRequests, KEYED));
      setDashboardData("workflowRuns", reconcile(workflowRuns, KEYED));
      setDashboardData({ loading: false, lastRefreshedAt: snap.lastRefreshedAt });
    });
    if (!snap.fetchHadErrors && !snap.resultsTruncated && snap.cleanRefreshScope) {
      const adoptedScope = snap.cleanRefreshScope;
      untrack(() => pruneTrackedItemsForCleanRefresh(snap.issues, snap.pullRequests, adoptedScope));
    }
    markSeen(
      {
        issueIds: snap.issues.map((i) => i.id),
        prIds: snap.pullRequests.map((p) => p.id),
        runIds: workflowRuns.map((r) => r.id),
      },
      { markInitialized: true },
    );
    rebuildHotSets({
      issues: snap.issues,
      pullRequests: snap.pullRequests,
      workflowRuns,
      errors: [],
    });
    seedCachedDashboardBodies();
    if (snap.lastRefreshedAt) {
      _coordinator()?.markExternalRefresh(snap.lastRefreshedAt);
    }
    lastAppliedRemoteRefreshAt = Math.max(lastAppliedRemoteRefreshAt, targetAt);
  }

  // Narrow reactivity: extract authMethod so unrelated jira config changes don't recreate the client
  const jiraAuthMethod = createMemo(() => config.jira?.authMethod);
  const jiraClient = createMemo(() =>
    createJiraClient(jiraAuthMethod(), (resealed) => {
      const cur = jiraAuth();
      if (cur) setJiraAuth({ ...cur, accessToken: resealed });
    })
  );

  async function fetchJiraAssigned(): Promise<void> {
    const scope = viewState.tabFilters.jiraAssigned?.scope ?? "assigned";
    if (_jiraFetching) {
      if (scope !== _inFlightJiraScope) {
        _jiraPendingRerun = true;
      }
      return;
    }
    const client = jiraClient();
    if (!client) {
      setJiraLoading(false);
      return;
    }
    _jiraFetching = true;
    _inFlightJiraScope = scope;
    lastJiraFetchStartedAt = Date.now();
    setJiraLoading(true);
    const authAtStart = untrack(jiraAuth);
    try {
      const result = await client.searchJql(
        jiraJqlForScope(scope),
        { maxResults: 100, fields: mergeCustomFields(config.jira?.customFields ?? []) }
      );
      if (import.meta.env.DEV) {
        const missing = result.issues.filter((i) => !i.fields.issuetype);
        if (missing.length > 0) console.info("[jira] issues missing issuetype:", missing.map((i) => `${i.key}: ${JSON.stringify(i.fields.issuetype)}`));
      }
      if (!isJiraAuthenticated()) return;
      // Another site or account was connected meanwhile: these are not its issues.
      const authNow = jiraAuth();
      if (authNow?.cloudId !== authAtStart?.cloudId || authNow?.email !== authAtStart?.email) {
        _jiraPendingRerun = true;
        return;
      }
      const currentScope = viewState.tabFilters.jiraAssigned?.scope ?? "assigned";
      if (currentScope !== scope) {
        _jiraPendingRerun = true;
        return;
      }
      _jiraPendingRerun = false;
      setJiraIssues(result.issues);

      // Only prune when the result set is complete. The Enhanced JQL Search
      // endpoint (search/jql) does not return a `total` match count — it uses
      // cursor-based pagination via `nextPageToken` instead. A defined
      // nextPageToken means more results exist beyond this page (pagination
      // truncation); its absence means this page is the complete result set.
      // Treating "not in this page" as "no longer exists" on a truncated page
      // would permanently destroy user-curated custom-order positions for
      // issues that are simply on a later page, not actually gone (closed,
      // reassigned, or resolved).
      if (scope === JIRA_CUSTOM_ORDER_SCOPE && result.nextPageToken === undefined) {
        pruneJiraCustomOrder(new Set(result.issues.map((i) => i.key)));
      }

      // Auto-prune tracked Jira items that are done or deleted (scope-independent).
      // Resolves status from current search results first, then bulkFetches only
      // keys not covered (items from a different scope than the current view).
      if (config.enableTracking && viewState.trackedItems.length > 0) {
        const trackedJiraKeys = viewState.trackedItems
          .filter((item) => item.source === "jira" && item.jiraKey)
          .map((item) => item.jiraKey!);
        if (trackedJiraKeys.length > 0) {
          try {
            const liveKeys = new Map<string, string>();
            for (const issue of result.issues) {
              liveKeys.set(issue.key, issue.fields.status.statusCategory.key);
            }
            const uncheckedKeys = trackedJiraKeys.filter((k) => !liveKeys.has(k));
            const errorKeys = new Set<string>();
            if (uncheckedKeys.length > 0) {
              for (let i = 0; i < uncheckedKeys.length; i += JIRA_BULK_FETCH_MAX_KEYS) {
                // A failed batch throws, so nothing is pruned on a partial answer.
                // oxlint-disable-next-line eslint/no-await-in-loop
                const bulkResult = await client.bulkFetch(uncheckedKeys.slice(i, i + JIRA_BULK_FETCH_MAX_KEYS), ["status"]);
                for (const issue of bulkResult.issues) {
                  liveKeys.set(issue.key, issue.fields.status.statusCategory.key);
                }
                for (const err of bulkResult.errors ?? []) {
                  for (const key of err.issueIdsOrKeys) errorKeys.add(key);
                }
              }
            }
            for (const jiraKey of trackedJiraKeys) {
              if (errorKeys.has(jiraKey)) continue;
              const statusCat = liveKeys.get(jiraKey);
              if (!statusCat || statusCat === "done") {
                untrackJiraItem(jiraKey);
              }
            }
          } catch {
            // Prune errors must not break the main fetch cycle
          }
        }
      }
    } catch (err) {
      lastJiraFetchStartedAt = 0;
      if (err instanceof JiraApiError) {
        if (err.status === 401) {
          clearJiraAuth();
          pushNotification("jira", "Jira session expired — please reconnect in Settings", "warning", false, JIRA_SETTINGS_ACTION);
        } else if (err.status === 400 && !["assigned", "reported", "watching"].includes(scope)) {
          const scopeName = config.jira?.customScopes?.find((s) => s.id === scope)?.name ?? scope;
          pushNotification("jira", `Custom scope '${scopeName}' is not supported by your Jira instance. Remove it in Settings.`, "warning");
          setTabFilter("jiraAssigned", "scope", "assigned");
        } else if (err.status === 403) {
          pushNotification("jira", "Jira: access denied — check your app permissions or site access in Atlassian settings", "warning");
        } else {
          pushNotification("jira", "Jira fetch failed — will retry on next refresh", "warning");
        }
      } else {
        if (err instanceof Error && err.message === "Jira auth cleared during token refresh") {
          // Fetch for the connection that replaced it, if there is one (see finally)
          if (jiraAuth()?.accessToken !== authAtStart?.accessToken) _jiraPendingRerun = true;
          return;
        }
        pushNotification("jira", "Jira: unexpected error — will retry on next refresh", "warning");
      }
    } finally {
      _jiraFetching = false;
      _inFlightJiraScope = null;
      if (_jiraPendingRerun && config.jira?.enabled && isJiraAuthenticated()) {
        _jiraPendingRerun = false;
        void fetchJiraAssigned().catch(handleJiraError);
      } else {
        _jiraPendingRerun = false;
        setJiraLoading(false);
      }
    }
  }

  // CRITICAL: must never throw or rethrow — Jira errors must not break GitHub poll cycle
  function handleJiraError(err: unknown): void {
    try {
      console.warn("[jira] poll error:", err);
      pushNotification("jira", "Jira: unexpected error — will retry on next refresh", "warning");
    } catch {
      // final catch-all — never propagate
    }
  }

  function fetchAndSetRlDetail(): void {
    void (async () => {
      const detail = await fetchRateLimitDetails();
      if (!detail) {
        setRlDetail("Failed to load");
        return;
      }
      const resetTime = detail.graphql.resetAt.toLocaleTimeString();
      setRlDetail(
        `Core:    ${detail.core.remaining.toLocaleString()}/${detail.core.limit.toLocaleString()} remaining\n` +
        `GraphQL: ${detail.graphql.remaining.toLocaleString()}/${detail.graphql.limit.toLocaleString()} remaining\n` +
        `Resets:  ${resetTime}`
      );
    })();
  }

  if (import.meta.env.DEV) {
    (window as any).__debug = {
      forceHotPoll: () => {
        const allPrIds = new Set<number>(dashboardData.pullRequests.map(pr => pr.id));
        setHotPollingPRIds(allPrIds);
        console.info(`[debug] Shimmer ON for ${allPrIds.size} PRs. Call __debug.clearHotPoll() to stop.`);
      },
      clearHotPoll: () => {
        setHotPollingPRIds(new Set<number>());
        setHotPollingRunIds(new Set<number>());
        console.info("[debug] Shimmer OFF");
      },
    };
  }

  function resolveInitialTab(): TabId {
    const tab = config.rememberLastTab ? viewState.lastActiveTab : config.defaultTab;
    if (tab === "tracked" && !config.enableTracking) return "issues";
    if (tab === "jiraAssigned" && !config.jira?.enabled) return "issues";
    if (!config.enableActions && isActionsBasedTab(tab, config.customTabs)) return "issues";
    if (tab === "dependencies" && !config.dependencies.enabled) return "issues";
    // Validate custom tab still exists; fall back to "issues" if stale
    if (!isBuiltinTab(tab) && !config.customTabs.some((t) => t.id === tab)) return "issues";
    return tab;
  }

  const [activeTab, setActiveTab] = createSignal<TabId>(resolveInitialTab());

  function handleTabChange(tab: TabId) {
    // Reject invalid tab IDs to prevent persisting stale state
    if (!isBuiltinTab(tab) && !config.customTabs.some((t) => t.id === tab)) return;
    if (!config.enableActions && isActionsBasedTab(tab, config.customTabs)) return;
    setActiveTab(tab);
    updateViewState({ lastActiveTab: tab });
  }

  const [clockTick, setClockTick] = createSignal(0);
  const [showCustomTabModal, setShowCustomTabModal] = createSignal(false);
  const [customTabModalEverOpened, setCustomTabModalEverOpened] = createSignal(false);
  createEffect(() => {
    if (showCustomTabModal()) setCustomTabModalEverOpened(true);
  });
  const [editingTabId, setEditingTabId] = createSignal<string | null>(null);
  const editingTab = createMemo(() => {
    const id = editingTabId();
    if (!id) return undefined;
    return getCustomTab(id);
  });

  // Redirect away from tracked tab when tracking is disabled at runtime
  createEffect(() => {
    if (!config.enableTracking && activeTab() === "tracked") {
      handleTabChange("issues");
    }
  });

  // Redirect away from Jira tab when Jira is disabled at runtime
  createEffect(() => {
    if (!config.jira?.enabled && activeTab() === "jiraAssigned") {
      handleTabChange("issues");
    }
  });

  // Redirect away from Actions tab (or actions-based custom tab) when Actions is disabled
  createEffect(() => {
    if (!config.enableActions && isActionsBasedTab(activeTab(), config.customTabs)) {
      handleTabChange("issues");
    }
  });

  // Redirect away from Dependencies tab when it becomes invisible
  createEffect(() => {
    if (activeTab() === "dependencies" && !enableDependencies()) {
      handleTabChange("issues");
    }
  });

  // Clear stale Jira data when auth is cleared (e.g., 401 during token refresh)
  createEffect(() => {
    if (!isJiraAuthenticated()) {
      setJiraIssues([]);
      setJiraKeyMap(new Map());
    }
  });

  // Redirect away from a custom tab that was deleted while active
  createEffect(() => {
    const tab = activeTab();
    if (!isBuiltinTab(tab) && !config.customTabs.some((t) => t.id === tab)) {
      handleTabChange("issues");
    }
  });

  // Close modal if the tab being edited is deleted (CR-014)
  createEffect(() => {
    const id = editingTabId();
    if (id && !config.customTabs.some((t) => t.id === id)) {
      setShowCustomTabModal(false);
      setEditingTabId(null);
    }
  });

  const bgIntervalSec = (): number => config.backgroundRefreshInterval ?? 300;
  const isBackgroundSyncEligible = (): boolean =>
    config.notifications.enabled && config.refreshInterval !== 0;

  // Keep the follower watchdog armed/disarmed/rescheduled reactively without polling.
  createEffect(() => {
    void isBackgroundSyncEligible();
    void bgIntervalSec();
    recheckWatchdog();
  });

  onMount(() => {
    document.title = "Dashboard — GitHub Tracker";
    void loadEmojiMap();

    const initialLogin = user()?.login;
    if (initialLogin) lastKnownLogin = initialLogin;

    if (
      !realDataCommitted &&
      dashboardData.issues.length === 0 &&
      dashboardData.pullRequests.length === 0 &&
      dashboardData.workflowRuns.length === 0
    ) {
      const login = user()?.login;
      if (login) {
        const mountEpoch = identityEpoch();
        const sessionEpoch = _dashboardSessionEpoch;
        void (async () => {
          const snap = await loadSnapshot(login);
          if (
            !snap ||
            mountEpoch !== identityEpoch() ||
            sessionEpoch !== _dashboardSessionEpoch ||
            realDataCommitted
          ) {
            return;
          }
          batch(() => {
            applySnapshotCompleteness(snap);
            setDashboardData("issues", reconcile(snap.issues, KEYED));
            setDashboardData("pullRequests", reconcile(snap.pullRequests, KEYED));
            setDashboardData("workflowRuns", reconcile(config.enableActions ? snap.workflowRuns : [], KEYED));
            setDashboardData({ loading: false, lastRefreshedAt: snap.lastRefreshedAt });
          });
          seedCachedDashboardBodies();
        })();
      }
    }

    const hasUnappliedFreshRemoteRefresh = (): boolean => {
      if (isLeader() || lastRemoteRefreshAt <= lastAppliedRemoteRefreshAt) return false;
      const currentRefreshedMs = dashboardData.lastRefreshedAt?.getTime() ?? 0;
      if (lastRemoteRefreshAt < (dashboardData.refreshStartedAt ?? currentRefreshedMs)) return false;
      const elapsed = Date.now() - lastRemoteRefreshAt;
      const maxWindowMs = isBackgroundSyncEligible()
        ? 2 * bgIntervalSec() * 1000
        : REVISIT_THRESHOLD_MS;
      return elapsed >= 0 && elapsed <= maxWindowMs;
    };

    if (!_coordinator()) {
      _setCoordinator(createPollCoordinator(() => config.refreshInterval, pollFetch, {
        onOutagePaused: () => {
          if (dashboardData.loading) setDashboardData("loading", false);
        },
        onRateLimitPaused: () => {
          if (dashboardData.loading) setDashboardData("loading", false);
        },
        getBackgroundInterval: bgIntervalSec,
        isBackgroundEligible: () => isLeader() && isBackgroundSyncEligible(),
        shouldSkipCatchUp: hasUnappliedFreshRemoteRefresh,
        onPollComplete: broadcastSeen,
      }));
    }

    if (!_eventsCoordinator()) {
      _setEventsCoordinator(createEventsPollCoordinator(
        () => user()?.login ?? "",
        () => {
          const repos = new Set<string>();
          for (const r of [...config.selectedRepos, ...(config.upstreamRepos ?? []), ...(config.monitoredRepos ?? [])]) {
            repos.add(`${r.owner}/${r.name}`.toLowerCase());
          }
          return repos;
        },
        () => _coordinator()?.isRefreshing() ?? false,
        handleTargetedData,
        {
          shouldPauseWhenHidden: () =>
            !isLeader() || !isBackgroundSyncEligible() || !hasFetchedFresh(),
          getSessionEpoch: () => _dashboardSessionEpoch,
        },
      ));
    }

    if (!_hotCoordinator()) {
      _setHotCoordinator(createHotPollCoordinator(
        () => config.hotPollInterval,
        (prUpdates, runUpdates, fetchGeneration, epoch) => {
          // Guard against stale hot poll results overlapping with a full refresh
          // or an identity change while fetchHotData() was in flight.
          // fetchGeneration was captured BEFORE fetchHotData() started its async work.
          // If a full refresh completed during the fetch, _hotPollGeneration will have
          // been incremented by rebuildHotSets(), and fetchGeneration will be stale.
          if (fetchGeneration !== getHotPollGeneration() || epoch !== identityEpoch()) return; // stale, discard
          let terminalPrIds = new Set<number>();
          setDashboardData(produce((state) => {
            const currentLogin = user()?.login ?? "";
            terminalPrIds = applyHotPollPRUpdates(state, prUpdates, currentLogin);
            // Apply workflow run updates
            for (const run of state.workflowRuns) {
              const update = runUpdates.get(run.id);
              if (!update) continue;
              run.status = update.status;
              run.conclusion = update.conclusion;
              run.updatedAt = update.updatedAt;
              run.completedAt = update.completedAt;
            }
          }));
          if (terminalPrIds.size > 0) {
            console.info(`[hot-poll] Spliced ${terminalPrIds.size} terminal PR(s) from store`);
          }
          // Every delivering cycle persists so a reload shows current check/run statuses.
          // The debounced write costs one structured clone of the store per cycle
          // (a few ms at ~1000 items) and only fires while hot items are in flight.
          persistDashboardSnapshot();
          // Prune tracked PRs that became closed/merged via hot poll.
          // Clean full refreshes and clean follower snapshot adoption prune via
          // pruneTrackedItemsForCleanRefresh, whereas hot poll receives terminal
          // CLOSED/MERGED status updates directly.
          if (config.enableTracking && viewState.trackedItems.length > 0 && prUpdates.size > 0) {
            const pruneKeys = new Set<string>();
            for (const [prId, update] of prUpdates) {
              if (update.state === "CLOSED" || update.state === "MERGED") {
                if (viewState.trackedItems.some(t => t.type === "pullRequest" && t.id === prId)) {
                  pruneKeys.add(`pullRequest:${prId}`);
                }
              }
            }
            if (pruneKeys.size > 0) pruneClosedTrackedItems(pruneKeys);
          }
        },
        {
          onStart: (prDbIds, runIds) => {
            if (!setsEqual(hotPollingPRIds(), prDbIds)) setHotPollingPRIds(prDbIds);
            if (!setsEqual(hotPollingRunIds(), runIds)) setHotPollingRunIds(runIds);
          },
          onEnd: () => {
            if (hotPollingPRIds().size > 0) setHotPollingPRIds(new Set<number>());
            if (hotPollingRunIds().size > 0) setHotPollingRunIds(new Set<number>());
          },
        }
      ));
    }

    loadMergeQueueController();

    // Auto-sync orgs on dashboard load — picks up newly accessible orgs
    // after re-auth, scope changes, or org policy updates.
    // Only adds orgs to the filter list — repos are user-selected via Settings.
    const client = getClient();
    if (client && config.onboardingComplete && !isGitHubApiOutage()) {
      void (async () => {
        try {
          const allOrgs = await fetchOrgs(client);
          const currentSet = new Set(config.selectedOrgs.map((o) => o.toLowerCase()));
          const newOrgs = allOrgs
            .map((o) => o.login)
            .filter((login) => !currentSet.has(login.toLowerCase()));
          if (newOrgs.length > 0) {
            setConfig("selectedOrgs", [...config.selectedOrgs, ...newOrgs]);
            console.info(`[dashboard] auto-synced ${newOrgs.length} new org(s)`);
          }
        } catch {
          // Non-fatal — org sync failure doesn't block dashboard
        }
      })();
    }

    // Backfill config.jira.siteUrl from auth state if missing (handles configs
    // saved before siteUrl was added, or OAuth setups that stored it only in auth)
    if (config.jira?.enabled && !config.jira.siteUrl) {
      const auth = jiraAuth();
      if (auth?.siteUrl) updateJiraConfig({ siteUrl: auth.siteUrl });
    }

    // Load the Jira tab's chunk ahead of the first click, so opening the tab
    // doesn't depend on the network at that moment.
    if (config.jira?.enabled) {
      import("./JiraAssignedTab").catch(() => {
        console.warn("[dashboard] Jira tab chunk preload failed");
      });
    }

    // Immediate Jira fetch on mount — the deferred lastRefreshAt effect only
    // fires on the NEXT poll, leaving a gap where jiraIssues may be empty.
    if (config.jira?.enabled && isJiraAuthenticated()) {
      fetchJiraAssigned().catch(handleJiraError);
    }

    // Start leader election after coordinators are created so the reactive poll
    // effect observes leadership transitions immediately.
    stopLeader?.();
    stopLeader = startLeaderElection({
      onBecomeLeader: () => {
        lastRemoteRefreshAt = 0;
      },
      getHeartbeatTimeoutMs: () =>
        Math.max(3 * HEARTBEAT_INTERVAL_MS, Math.round((3 * bgIntervalSec() * 1000) / 5)),
      getLogin: () => user()?.login,
      getLastKnownLogin: () => lastKnownLogin,
      isWatchdogEligible: isBackgroundSyncEligible,
    });

    const handleFollowerVisibility = (): void => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "visible" &&
        hasUnappliedFreshRemoteRefresh()
      ) {
        void applyFollowerSnapshot();
      }
    };
    document.addEventListener("visibilitychange", handleFollowerVisibility);

    // Wall-clock tick keeps relative time displays fresh between full poll cycles.
    const clockInterval = setInterval(() => setClockTick((t) => t + 1), 60_000);

    onCleanup(() => {
      _pollFetchSeq++;
      document.removeEventListener("visibilitychange", handleFollowerVisibility);
      stopLeader?.();
      stopLeader = undefined;
      destroyCoordinators();
      clearHotSets();
      clearInterval(clockInterval);
    });
  });

  createEffect(() => {
    const authMethod = config.authMethod;
    const patExpiresAt = config.patExpiresAt;
    checkPatExpiryReminder(authMethod, patExpiresAt);
    if (authMethod !== "pat" || patExpiresAt === null) return;

    let disposed = false;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    const scheduleNextMidnightCheck = () => {
      const now = new Date();
      const nextMidnight = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() + 1,
        0,
        0,
        1
      );
      const delayMs = Math.max(1_000, nextMidnight.getTime() - now.getTime());
      timerId = setTimeout(() => {
        if (disposed) return;
        checkPatExpiryReminder(authMethod, patExpiresAt);
        scheduleNextMidnightCheck();
      }, delayMs);
    };
    scheduleNextMidnightCheck();
    onCleanup(() => {
      disposed = true;
      if (timerId !== undefined) clearTimeout(timerId);
    });
  });

  const openPrIds = createMemo(
    () => new Set(dashboardData.pullRequests.filter((pr) => pr.state === "OPEN").map((pr) => pr.id)),
    undefined,
    { equals: setsEqual },
  );

  // Re-check merge queues after every refresh, and as soon as open pull requests are added or removed.
  createEffect(on(
    [() => dashboardData.lastRefreshedAt, openPrIds] as const,
    ([refreshedAt, ids], prev) => {
      const refreshed = refreshedAt !== null && refreshedAt !== prev?.[0];
      const knownIds = prev?.[1];
      if (refreshed || (knownIds !== undefined && !setsEqual(ids, knownIds))) refreshMergeQueues();
    },
  ));

  const refreshTick = createMemo(() => (dashboardData.lastRefreshedAt?.getTime() ?? 0) + clockTick());

  const userLogin = createMemo(() => user()?.login ?? "");
  const allUsers = createMemo(() => {
    const login = userLogin().toLowerCase();
    if (!login) return [];
    return [
      { login, label: "Me" },
      ...config.trackedUsers.map((u: TrackedUser) => ({ login: u.login, label: u.login })),
    ];
  });

  // Dep PR detection — placed above exclusiveOwnership so pre-exclusivity claims run first
  const trackedBotLogins = createMemo(() =>
    expandBotLogins(config.trackedUsers.filter((u) => u.type === "bot").map((u) => u.login.toLowerCase()))
  );
  // Unfiltered classification — for rendering/counting use visibleDependencyPullRequests below.
  const dependencyPullRequests = createMemo(() => {
    if (!config.dependencies.enabled) return [];
    return dashboardData.pullRequests.filter((pr) => pr.state === "OPEN" && isDependencyPr(pr, trackedBotLogins()));
  });

  // Dependencies-tab display filter — applied on top of the unfiltered
  // dependencyPullRequests classification above. dependencyPrIds (below) and
  // exclusiveOwnership deliberately keep using the UNFILTERED memo, so an
  // excluded repo's bot PRs still don't leak into the main Pull Requests tab —
  // they vanish entirely instead of reappearing elsewhere.
  const visibleDependencyPullRequests = createMemo(() =>
    dependencyPullRequests().filter(
      (pr) => !isRepoExcludedFromDependencies(pr.repoFullName, config.dependencies.excludedOrgs, config.dependencies.excludedRepos)
    )
  );
  const dependencyPrIds = createMemo(() =>
    new Set(dependencyPullRequests().map((pr) => pr.id))
  );

  interface CustomTabScopedData {
    issues: typeof dashboardData.issues;
    pullRequests: typeof dashboardData.pullRequests;
    workflowRuns: typeof dashboardData.workflowRuns;
  }

  function computeCustomTabEntry(tab: CustomTab): CustomTabScopedData {
    const matchesScope = buildTabScopeMatcher(tab);
    return {
      issues: tab.baseType === "issues" ? dashboardData.issues.filter((i) => matchesScope(i.repoFullName)) : [],
      pullRequests: tab.baseType === "pullRequests" ? dashboardData.pullRequests.filter((p) => matchesScope(p.repoFullName)) : [],
      workflowRuns: tab.baseType === "actions" ? dashboardData.workflowRuns.filter((w) => matchesScope(w.repoFullName)) : [],
    };
  }

  // Scoped data for exclusive custom tabs only (does NOT depend on activeTab).
  const exclusiveCustomTabData = createMemo(() => {
    const result: Record<string, CustomTabScopedData> = {};
    for (const tab of config.customTabs) {
      if (!tab.exclusive) continue;
      if (!config.enableActions && tab.baseType === "actions") continue;
      result[tab.id] = computeCustomTabEntry(tab);
    }
    return result;
  });

  // Scoped data for the currently active non-exclusive custom tab (if any).
  const activeCustomTabData = createMemo(() => {
    const currentTabId = activeTab();
    const result: Record<string, CustomTabScopedData> = {};
    for (const tab of config.customTabs) {
      if (tab.exclusive || tab.id !== currentTabId) continue;
      if (!config.enableActions && tab.baseType === "actions") continue;
      result[tab.id] = computeCustomTabEntry(tab);
    }
    return result;
  });

  // Item-level exclusive ownership: first exclusive tab claiming an item wins.
  // Only claims items matching the tab's baseType (an exclusive Issues tab must
  // not hide PRs or workflow runs from their respective tabs).
  const exclusiveOwnership = createMemo(() => {
    _testCounters.exclusiveOwnershipRuns += 1;
    const exclusiveData = exclusiveCustomTabData();
    const issueOwner = new Map<number, string>();
    const prOwner = new Map<number, string>();
    const runOwner = new Map<number, string>();
    if (config.dependencies.enabled) {
      for (const id of dependencyPrIds()) {
        prOwner.set(id, "dependencies");
      }
    }
    for (const tab of config.customTabs) {
      if (!tab.exclusive) continue;
      const data = exclusiveData[tab.id];
      if (!data) continue;
      if (tab.baseType === "issues") {
        for (const i of data.issues) if (!issueOwner.has(i.id)) issueOwner.set(i.id, tab.id);
      } else if (tab.baseType === "pullRequests") {
        for (const p of data.pullRequests) if (!prOwner.has(p.id)) prOwner.set(p.id, tab.id);
      } else {
        for (const w of data.workflowRuns) if (!runOwner.has(w.id)) runOwner.set(w.id, tab.id);
      }
    }
    return { issues: issueOwner, pullRequests: prOwner, actions: runOwner };
  });

  function isItemVisibleOnTab(ownerMap: Map<number, string>, itemId: number, viewingTabId: string): boolean {
    const owner = ownerMap.get(itemId);
    if (!owner) return true; // not claimed by any exclusive tab
    return owner === viewingTabId; // only visible on its owning tab
  }

  const enableDependencies = createMemo(() =>
    config.dependencies.enabled && visibleDependencyPullRequests().length > 0
  );

  // Visible data for built-in tabs — filters out exclusively-owned items
  const visibleIssues = createMemo(() => {
    const map = exclusiveOwnership().issues;
    if (map.size === 0) return dashboardData.issues.filter((i) => i.state === "OPEN");
    return dashboardData.issues.filter((i) => i.state === "OPEN" && isItemVisibleOnTab(map, i.id, "issues"));
  });
  const visiblePullRequests = createMemo(() => {
    const map = exclusiveOwnership().pullRequests;
    if (map.size === 0) return dashboardData.pullRequests.filter((p) => p.state === "OPEN");
    return dashboardData.pullRequests.filter((p) => p.state === "OPEN" && isItemVisibleOnTab(map, p.id, "pullRequests"));
  });
  const visibleWorkflowRuns = createMemo(() => {
    const map = exclusiveOwnership().actions;
    if (map.size === 0) return dashboardData.workflowRuns;
    return dashboardData.workflowRuns.filter((w) => isItemVisibleOnTab(map, w.id, "actions"));
  });

  const tabCounts = createMemo(() => {
    const { org, repo } = viewState.globalFilter;
    const ignoredIssues = new Set<number>();
    const ignoredPRs = new Set<number>();
    const ignoredRuns = new Set<number>();
    for (const item of viewState.ignoredItems) {
      if (item.type === "issue") ignoredIssues.add(item.id);
      else if (item.type === "pullRequest") ignoredPRs.add(item.id);
      else ignoredRuns.add(item.id);
    }
    const ownership = exclusiveOwnership();

    const builtinFilter = { org, repo };
    const login = userLogin().toLowerCase();
    const monitoredSet = new Set((config.monitoredRepos ?? []).map((r) => r.fullName.toLowerCase()));
    const users = allUsers();
    const exclusiveData = exclusiveCustomTabData();
    const customCounts: Record<string, number> = {};
    for (const tab of config.customTabs) {
      if (!config.enableActions && tab.baseType === "actions") continue;
      // exclusiveCustomTabData caches exclusive tabs; compute scope on demand for non-exclusive tabs.
      const data = exclusiveData[tab.id] ?? computeCustomTabEntry(tab);
      // Merge filter chain via shared helper (same as tab components)
      const preset = tab.filterPreset;
      if (tab.baseType === "issues") {
        const f = mergeActiveFilters(IssueFiltersSchema, ISSUE_FILTER_DEFAULTS, tab.id, ISSUE_FILTER_DEFAULTS, {
          preset, resolveLogin: login,
        });
        customCounts[tab.id] = data.issues.filter((i) => {
          if (i.state !== "OPEN") return false;
          if (!isItemVisibleOnTab(ownership.issues, i.id, tab.id)) return false;
          if (!isIssueVisible(i, { ignoredIds: ignoredIssues, globalFilter: null })) return false;
          if (f.scope === "involves_me" && !isUserInvolved(i, login, monitoredSet)) return false;
          if (f.role === "author" && i.userLogin.toLowerCase() !== login) return false;
          if (f.role === "assignee" && !i.assigneeLogins?.some((a) => a.toLowerCase() === login)) return false;
          if (f.comments === "has" && (i.comments ?? 0) === 0) return false;
          if (f.comments === "none" && (i.comments ?? 0) > 0) return false;
          if (f.user !== "all") {
            const validUser = !users.length || users.some((u) => u.login === f.user);
            if (validUser && !monitoredSet.has(i.repoFullName.toLowerCase())) {
              const surfacedBy = i.surfacedBy ?? [login];
              if (!surfacedBy.includes(f.user)) return false;
            }
          }
          return true;
        }).length;
      } else if (tab.baseType === "pullRequests") {
        const f = mergeActiveFilters(PullRequestFiltersSchema, PR_FILTER_DEFAULTS, tab.id, PR_FILTER_DEFAULTS, {
          preset, resolveLogin: login,
        });
        customCounts[tab.id] = data.pullRequests.filter((p) => {
          if (p.state !== "OPEN") return false;
          if (!isItemVisibleOnTab(ownership.pullRequests, p.id, tab.id)) return false;
          if (!isPrVisible(p, { ignoredIds: ignoredPRs, globalFilter: null })) return false;
          if (f.scope === "involves_me" && !isUserInvolved(p, login, monitoredSet, p.enriched !== false ? p.reviewerLogins : undefined)) return false;
          // Guard role filter on enriched: light-phase PRs have empty reviewerLogins/assigneeLogins
          if (p.enriched !== false) {
            if (f.role === "author" && p.userLogin.toLowerCase() !== login) return false;
            if (f.role === "reviewer" && !p.reviewerLogins?.some((r) => r.toLowerCase() === login)) return false;
            if (f.role === "assignee" && !p.assigneeLogins?.some((a) => a.toLowerCase() === login)) return false;
          } else {
            if (f.role === "author" && p.userLogin.toLowerCase() !== login) return false;
          }
          if (f.draft === "draft" && !p.draft) return false;
          if (f.draft === "ready" && p.draft) return false;
          if (f.checkStatus !== "all" && p.enriched !== false) {
            if (f.checkStatus === "none") { if (p.checkStatus !== null) return false; }
            else if (f.checkStatus === "blocked") { if (p.checkStatus !== "failure" && p.checkStatus !== "conflict") return false; }
            else if (p.checkStatus !== f.checkStatus) return false;
          }
          if (f.reviewDecision !== "all") {
            if (f.reviewDecision === "mergeable") {
              if (p.reviewDecision !== "APPROVED" && p.reviewDecision !== null) return false;
            } else if (p.reviewDecision !== f.reviewDecision) return false;
          }
          if (f.sizeCategory !== "all" && p.enriched !== false) {
            if (prSizeCategory(p.additions, p.deletions) !== f.sizeCategory) return false;
          }
          if (f.user !== "all") {
            const validUser = !users.length || users.some((u) => u.login === f.user);
            if (validUser && !monitoredSet.has(p.repoFullName.toLowerCase())) {
              const surfacedBy = p.surfacedBy ?? [login];
              if (!surfacedBy.includes(f.user)) return false;
            }
          }
          return true;
        }).length;
      } else {
        const f = mergeActiveFilters(ActionsFiltersSchema, ACTIONS_FILTER_DEFAULTS, tab.id, ACTIONS_FILTER_DEFAULTS, { preset });
        customCounts[tab.id] = data.workflowRuns.filter((w) => {
          if (!isItemVisibleOnTab(ownership.actions, w.id, tab.id)) return false;
          if (!isRunVisible(w, { ignoredIds: ignoredRuns, showPrRuns: viewState.showPrRuns, globalFilter: null })) return false;
          if (!matchesActionsConclusionFilter(w, f.conclusion, KNOWN_CONCLUSIONS)) return false;
          if (f.event !== "all") {
            if (f.event === "other") { if ((KNOWN_EVENTS as readonly string[]).includes(w.event)) return false; }
            else if (w.event !== f.event) return false;
          }
          return true;
        }).length;
      }
    }

    return {
      issues: visibleIssues().filter((i) =>
        isIssueVisible(i, { ignoredIds: ignoredIssues, hideDepDashboard: viewState.hideDepDashboard && !config.dependencies.enabled, globalFilter: builtinFilter })
      ).length,
      pullRequests: visiblePullRequests().filter((p) =>
        isPrVisible(p, { ignoredIds: ignoredPRs, globalFilter: builtinFilter })
      ).length,
      ...(config.enableActions ? { actions: visibleWorkflowRuns().filter((w) =>
        isRunVisible(w, { ignoredIds: ignoredRuns, showPrRuns: viewState.showPrRuns, globalFilter: builtinFilter })
      ).length } : {}),
      ...(config.enableTracking ? { tracked: viewState.trackedItems.length } : {}),
      ...(config.jira?.enabled && isJiraAuthenticated() ? (() => {
        const f = viewState.tabFilters.jiraAssigned;
        return { jiraAssigned: jiraIssues().filter((issue) => {
          if (f?.statusCategory !== "all" && issue.fields.status.statusCategory.key !== f?.statusCategory) return false;
          if (f?.priority !== "all" && stripParenthetical(issue.fields.priority?.name ?? "") !== f?.priority) return false;
          return true;
        }).length };
      })() : {}),
      ...(enableDependencies() ? { dependencies: visibleDependencyPullRequests().filter((p) => !ignoredPRs.has(p.id)).length } : {}),
      ...customCounts,
    };
  });

  // Reactive cleanup: prune orphaned view state when customTabs list changes
  createEffect(() => {
    const activeIds = new Set(config.customTabs.map((t) => t.id));
    const staleIds = untrack(() => {
      const keys = new Set([
        ...Object.keys(viewState.customTabFilters),
        ...Object.keys(viewState.expandedRepos).filter((k) => !isBuiltinTab(k)),
        ...Object.keys(viewState.expandDefault).filter((k) => !isBuiltinTab(k)),
        ...Object.keys(viewState.lockedRepos).filter((k) => !isBuiltinTab(k)),
      ]);
      return [...keys].filter((id) => !activeIds.has(id));
    });
    for (const id of staleIds) removeCustomTabState(id);
  });

  // Memo for the active custom tab definition (null when a built-in tab is active)
  const activeCustomTab = createMemo(() => {
    const id = activeTab();
    if (isBuiltinTab(id)) return null;
    return getCustomTab(id) ?? null;
  });

  // Fingerprint of issue+PR titles — changes only when titles actually change, not on
  // every lastRefreshedAt tick (e.g., hot poll, clock tick, workflow run updates).
  const titleFingerprint = createMemo(() => {
    const issueTitles = dashboardData.issues.map((i) => i.title).join("\0");
    const prTitles = dashboardData.pullRequests.map((p) => `${p.title}\0${p.headRef ?? ""}`).join("\0");
    return `${issueTitles}|||${prTitles}`;
  });

  const jiraAuthed = createMemo(() => isJiraAuthenticated());

  let jiraLookupRun = 0;
  let jiraLookupIncomplete = false;
  // jiraKeyMap outlives this component, so a lookup still running after it unmounts must not write to it
  onCleanup(() => { jiraLookupRun++; });

  // Guards: jira enabled+detection, authenticated, and client ready.
  function lookupJiraKeys(): void {
    const run = ++jiraLookupRun;
    jiraLookupIncomplete = false;
    if (import.meta.env.DEV) console.info("[jira] key detection guard:", { enabled: config.jira?.enabled, detection: config.jira?.issueKeyDetection, auth: isJiraAuthenticated(), client: !!jiraClient(), refreshed: !!dashboardData.lastRefreshedAt });
    if (!config.jira?.enabled || !config.jira?.issueKeyDetection) return;
    if (!isJiraAuthenticated()) return;
    const client = jiraClient();
    if (!client) return;
    if (!dashboardData.lastRefreshedAt) return;
    const items = [
      ...dashboardData.issues.map((i) => ({ title: i.title })),
      ...dashboardData.pullRequests.map((p) => ({ title: p.title, headRef: p.headRef })),
    ];
    void (async () => {
      try {
        const map = await detectAndLookupJiraKeys(items, client, () => {
          if (run === jiraLookupRun) jiraLookupIncomplete = true;
        });
        // A newer run, or a Jira disconnect, has replaced this one
        if (run !== jiraLookupRun) return;
        if (import.meta.env.DEV) console.info("[jira] key detection:", map.size, "keys found", [...map.keys()].slice(0, 10));
        setJiraKeyMap(map);
      } catch (err) {
        handleJiraError(err);
      }
    })();
  }

  // Jira key detection runs only when titles change (or Jira auth transitions false -> true) — NOT on every lastRefreshedAt tick.
  createEffect(on([titleFingerprint, jiraAuthed], lookupJiraKeys));

  // Look keys up again after a refresh when a rate limit or network error left some unanswered.
  createEffect(on(
    () => _coordinator()?.lastRefreshAt(),
    () => {
      if (jiraLookupIncomplete) lookupJiraKeys();
    },
    { defer: true }
  ));

  // Re-fetch Jira assigned issues when Jira auth transitions false -> true
  createEffect(on(
    jiraAuthed,
    (authed) => {
      if (authed && config.jira?.enabled) {
        fetchJiraAssigned().catch(handleJiraError);
      }
    },
    { defer: true }
  ));

  // Jira assigned issues poll: fires after each GitHub full refresh cycle
  createEffect(on(
    () => _coordinator()?.lastRefreshAt(),
    (lastRefresh) => {
      if (!lastRefresh) return;
      if (!config.jira?.enabled || !isJiraAuthenticated()) return;
      if (Date.now() - lastJiraFetchStartedAt < 20_000) return;
      fetchJiraAssigned().catch(handleJiraError);
    },
    { defer: true }
  ));

  // Re-fetch when Jira scope filter changes (assigned/reported/watching)
  createEffect(on(
    () => viewState.tabFilters.jiraAssigned?.scope,
    () => {
      if (!config.jira?.enabled || !isJiraAuthenticated()) return;
      setJiraIssues([]);
      fetchJiraAssigned().catch(handleJiraError);
    },
    { defer: true }
  ));

  // When Actions is disabled, clear stale workflowRuns restored from cache.
  createEffect(() => {
    if (!config.enableActions && dashboardData.workflowRuns.length > 0) {
      setDashboardData(produce((d) => { d.workflowRuns = []; }));
    }
  });

  // Renovate Dashboard issue body fetch: fires after each full refresh cycle
  createEffect(on(
    [() => _coordinator()?.lastRefreshAt(), isGitHubApiOutage] as const,
    ([lastRefresh, apiOutage]) => {
      if (!lastRefresh || apiOutage) return;
      if (!config.dependencies.enabled) return;
      if (_fetchingDashboardBodies) return;
      const octokit = getClient();
      if (!octokit) return;
      _fetchingDashboardBodies = true;
      const authGen = identityEpoch();
      void (async () => {
        try {
          const dashboardIssues = findDashboardIssues(dashboardData.issues, trackedBotLogins());
          const activeNodeIds = new Set(dashboardIssues.map((di) => di.nodeId));
          if (!lastFetchHadErrors()) {
            let pruned = false;
            for (const k of _dashboardBodyCache.keys()) {
              if (!activeNodeIds.has(k)) {
                _dashboardBodyCache.delete(k);
                pruned = true;
              }
            }
            if (pruned) persistDashboardBodyCache(_dashboardBodyCache);
          }
          for (const k of _dashboardBodyFailureCooldown.keys()) {
            if (!activeNodeIds.has(k)) _dashboardBodyFailureCooldown.delete(k);
          }

          const depRepos = new Set(visibleDependencyPullRequests().map((pr) => pr.repoFullName));
          const relevant = dashboardIssues.filter((di) => depRepos.has(di.repoFullName));
          if (relevant.length === 0) {
            if (abandonedDepsMap().size > 0) setAbandonedDepsMap(new Map());
            if (dashboardIssueUrls().size > 0) setDashboardIssueUrls(new Map());
            if (_dashboardBodyFailureCooldown.size === 0) resetBodyFetchFailures("dashboardBodies");
            return;
          }

          const now = Date.now();
          const toFetch = relevant.filter((di) => {
            if (_dashboardBodyCache.get(di.nodeId)?.updatedAt === di.updatedAt) return false;
            const failedAt = _dashboardBodyFailureCooldown.get(di.nodeId);
            return !failedAt || now - failedAt >= DEP_BODY_FAILURE_COOLDOWN_MS;
          });

          if (toFetch.length === 0 && _dashboardBodyFailureCooldown.size === 0) {
            resetBodyFetchFailures("dashboardBodies");
          }

          let failedCount = 0;
          // During a GraphQL secondary-rate-limit cooldown, skip the network fetch but
          // still rebuild the maps below from cached bodies. The skipped ids are
          // unresolved, which keeps the "don't replace valid data" guard below armed.
          if (toFetch.length > 0 && isSecondaryRateLimited("graphql")) {
            failedCount = toFetch.length;
          } else if (toFetch.length > 0) {
            const { bodies: bodyMap, failedIds, skippedIds, unauthorized } = await fetchDashboardIssueBodies(
              octokit,
              toFetch.map((di) => di.nodeId)
            );
            if (authGen !== identityEpoch() || getClient() !== octokit || unauthorized) return;
            // Skipped ids are unresolved too, for the "don't replace valid data" guard below.
            failedCount = failedIds.size + (skippedIds?.size ?? 0);
            let cacheUpdated = false;
            for (const di of toFetch) {
              if (failedIds.has(di.nodeId)) {
                _dashboardBodyFailureCooldown.set(di.nodeId, now);
              } else if (!skippedIds?.has(di.nodeId)) {
                // Rate-limit-skipped ids weren't attempted: leave their failure state as is.
                _dashboardBodyFailureCooldown.delete(di.nodeId);
              }
              if (bodyMap.has(di.nodeId)) {
                _dashboardBodyCache.set(di.nodeId, {
                  updatedAt: di.updatedAt,
                  deps: parseAbandonedSection(bodyMap.get(di.nodeId) ?? ""),
                });
                cacheUpdated = true;
              }
            }
            if (cacheUpdated) persistDashboardBodyCache(_dashboardBodyCache);
          }

          const newAbandonedMap = new Map<string, AbandonedDependency[]>();
          const newUrlMap = new Map<string, string>();
          for (const di of relevant) {
            const cached = _dashboardBodyCache.get(di.nodeId);
            if (cached) {
              newAbandonedMap.set(di.repoFullName, cached.deps);
            }
            newUrlMap.set(di.repoFullName, di.htmlUrl);
          }
          setDashboardIssueUrls(newUrlMap);
          // Don't replace valid data with empty results from a failed fetch
          if (!(newAbandonedMap.size === 0 && abandonedDepsMap().size > 0 && failedCount > 0)) {
            setAbandonedDepsMap(newAbandonedMap);
          }
        } finally {
          // Safe: every identityEpoch bump is followed by onAuthCleared (which resets
          // _fetchingDashboardBodies = false) or a full page reload.
          if (authGen === identityEpoch()) {
            _fetchingDashboardBodies = false;
          }
        }
      })();
    },
    { defer: true }
  ));

  // True between a full refresh's light PR results (all `enriched: false`) and
  // its enrichment results.
  const awaitingEnrichment = createMemo(
    () =>
      dashboardData.pullRequests.length > 0 &&
      dashboardData.pullRequests.every((pr) => pr.enriched === false) &&
      Boolean(_coordinator()?.isRefreshing())
  );

  // Fetch PR bodies for dependency PRs where title parsing can't determine update type.
  // Parses bodies immediately into VersionInfo and persists to localStorage so
  // classification survives page refresh without visual jank.
  createEffect(() => {
    const depsEnabled = config.dependencies.enabled;
    const meta = depMeta();
    const depPrs = dependencyPullRequests();
    const visibleDepPrs = visibleDependencyPullRequests();
    const enrichmentPending = awaitingEnrichment();
    void dashboardData.lastRefreshedAt;
    const apiOutage = isGitHubApiOutage();
    // Not reactive: re-checked on the next refresh after the cooldown ends.
    if (!depsEnabled || apiOutage || isSecondaryRateLimited("graphql")) return;
    if (_fetchingDepBodies) {
      console.debug("[dashboard] depBodies effect: skipped — fetch already in flight");
      return;
    }
    const octokit = getClient();
    if (!octokit) return;
    if (enrichmentPending) return;

    const now = Date.now();

    // Prune cooldown entries for PRs no longer in the dependency set on every
    // effect run, regardless of whether anything needs fetching this cycle —
    // otherwise a PR that fails, leaves the set, and reopens before some OTHER
    // PR happens to trigger a fetch would incorrectly stay excluded on a stale
    // cooldown entry for up to DEP_BODY_FAILURE_COOLDOWN_MS.
    const depPrIds = new Set(depPrs.map((pr) => pr.id));
    for (const k of _depBodyFailureCooldown.keys()) {
      if (!depPrIds.has(k)) _depBodyFailureCooldown.delete(k);
    }

    const toFetch = visibleDepPrs.filter((pr) => {
      if (meta.has(pr.id) || !needsBodyFallback(pr)) return false;
      const failedAt = _depBodyFailureCooldown.get(pr.id);
      return !failedAt || now - failedAt >= DEP_BODY_FAILURE_COOLDOWN_MS;
    });
    if (toFetch.length === 0) {
      if (_depBodyFailureCooldown.size === 0) resetBodyFetchFailures("depPRBodies");
      console.debug("[dashboard] depBodies effect: nothing to fetch", { metaSize: meta.size, visibleDepPrCount: visibleDepPrs.length });
      return;
    }

    _fetchingDepBodies = true;
    const authGen = identityEpoch();
    const effectStart = Date.now();
    console.debug(`[dashboard] depBodies effect: fetch started for ${toFetch.length} PRs at ${effectStart}`);
    void (async () => {
      try {
        const nodeIds = toFetch.map((pr) => pr.nodeId!);
        const { bodies: bodyMap, failedIds, skippedIds, unauthorized } = await fetchDepPRBodies(octokit, nodeIds);
        if (authGen !== identityEpoch() || getClient() !== octokit || unauthorized) return;
        console.debug(`[dashboard] depBodies effect: fetch resolved after ${Date.now() - effectStart}ms`, { requested: toFetch.length, returned: bodyMap.size, failed: failedIds.size, skipped: skippedIds?.size ?? 0 });

        // Record/clear per-PR cooldown so a batch that errored or timed out isn't
        // retried again until DEP_BODY_FAILURE_COOLDOWN_MS has elapsed. Ids skipped
        // by a secondary-rate-limit cooldown weren't attempted, so their state is unchanged.
        for (const pr of toFetch) {
          if (pr.nodeId && failedIds.has(pr.nodeId)) {
            _depBodyFailureCooldown.set(pr.id, now);
          } else if (!(pr.nodeId && skippedIds?.has(pr.nodeId))) {
            _depBodyFailureCooldown.delete(pr.id);
          }
        }

        if (bodyMap.size === 0) return;

        const merged = new Map(meta);
        for (const [id, body] of bodyMap) {
          const parsed = parseRenovateBody(body);
          if (parsed) merged.set(id, parsed);
        }
        // Prune entries for PRs no longer in the dependency set
        for (const k of merged.keys()) {
          if (!depPrIds.has(k)) merged.delete(k);
        }
        setDepMeta(merged);
        console.debug(`[dashboard] depBodies effect: depMeta updated, size=${merged.size}`);
        setTimeout(() => {
          if (authGen === identityEpoch()) persistDepMeta(merged);
        }, 0);
      } finally {
        // Safe: every identityEpoch bump is followed by onAuthCleared (which resets
        // _fetchingDepBodies = false) or a full page reload.
        if (authGen === identityEpoch()) {
          _fetchingDepBodies = false;
        }
        console.debug(`[dashboard] depBodies effect: guard released after ${Date.now() - effectStart}ms`);
      }
    })();
  });

  // Push dashboard data into the MCP relay snapshot on each full refresh.
  // Tracks lastRefreshedAt (always updated alongside data arrays in pollFetch).
  // Hot poll updates are intentionally excluded — relay reflects full-refresh data only.
  createEffect(() => {
    if (!config.mcpRelayEnabled) return;
    if (!dashboardData.lastRefreshedAt) return;
    const d = unwrap(dashboardData);
    updateRelaySnapshot({
      issues: d.issues,
      pullRequests: d.pullRequests,
      workflowRuns: d.workflowRuns,
      enableActions: config.enableActions,
      lastUpdatedAt: Date.now(),
    });
  });

  const configRepoNames = createMemo(() =>
    [...new Set([...config.selectedRepos, ...config.upstreamRepos, ...config.monitoredRepos].map(r => r.fullName))]
  );

  function isPermissionDeniedError(err: unknown): boolean {
    if (!err || typeof err !== "object") return false;
    const errObj = err as Record<string, unknown>;
    if (Array.isArray(errObj.errors)) {
      for (const item of errObj.errors) {
        if (item && typeof item === "object") {
          const itemObj = item as Record<string, unknown>;
          const type = itemObj.type;
          const msg = typeof itemObj.message === "string" ? itemObj.message : "";
          if (
            type === "FORBIDDEN" ||
            type === "INSUFFICIENT_SCOPES" ||
            /resource not accessible by personal access token|insufficient_scopes|write access/i.test(msg)
          ) {
            return true;
          }
        }
      }
    }
    if (errObj.status === 403) {
      const headers = (errObj.response as { headers?: Record<string, string> } | undefined)?.headers;
      if (headers?.["x-ratelimit-remaining"] === "0" || headers?.["retry-after"]) return false;
      return true;
    }
    return false;
  }

  function isStaleCommitError(err: unknown): boolean {
    if (!err || typeof err !== "object") return false;
    const errObj = err as Record<string, unknown>;
    const msg = err instanceof Error ? err.message : typeof errObj.message === "string" ? errObj.message : "";
    return /commitOID|was not part of the pull request|pull request head|outdated|end of the branch/i.test(msg);
  }

  function addIdToSet(prev: ReadonlySet<number>, id: number): ReadonlySet<number> {
    const next = new Set(prev);
    next.add(id);
    return next;
  }

  function removeIdFromSet(prev: ReadonlySet<number>, id: number): ReadonlySet<number> {
    if (!prev.has(id)) return prev;
    const next = new Set(prev);
    next.delete(id);
    return next;
  }

  function handlePRMutationCommonError(
    err: unknown,
    source: string,
    permissionDeniedMsg: string
  ): boolean {
    if (isUnauthorizedError(err)) {
      pushNotification(source, "GitHub returned an authentication error — please try again", "error");
      return true;
    }
    if (isPermissionDeniedError(err)) {
      pushNotification(source, permissionDeniedMsg, "error");
      return true;
    }
    return false;
  }

  async function handleApprovePR(pr: PullRequest): Promise<void> {
    const currentLogin = userLogin();
    if (!canApprovePR(pr, currentLogin)) return;
    if (approvingPRIds().has(pr.id)) return;
    const client = getClient();
    if (!client || !pr.nodeId || !pr.headSha) return;
    const nodeId = pr.nodeId;
    const approvedHeadSha = pr.headSha;
    const priorReviewDecision = pr.reviewDecision;

    // Clear any prior notification for this PR so a retry with the same error message
    // is not suppressed by pushNotification's same-message no-op guard.
    dismissNotificationBySource(`approve-pr:${pr.id}`);

    setApprovingPRIds((prev) => addIdToSet(prev, pr.id));
    const mutationEpoch = identityEpoch();

    try {
      const result = await approvePullRequest(client, nodeId, approvedHeadSha);
      if (mutationEpoch !== identityEpoch() || getClient() !== client) return;
      evictPREnrichmentCacheNode(pr.nodeId);

      const nextDecision: PullRequest["reviewDecision"] =
        result.reviewDecision ?? (priorReviewDecision === "REVIEW_REQUIRED" ? "APPROVED" : priorReviewDecision);

      recentlyApprovedPRs.set(pr.id, {
        headSha: approvedHeadSha,
        reviewDecision: nextDecision,
        approvedAt: Date.now(),
      });

      setDashboardData(
        produce((state) => {
          const target = state.pullRequests.find((item) => item.id === pr.id);
          if (target) applyRecentApprovalGuard(target, currentLogin);
        })
      );

      // Seed the approved PR into _hotPRs so the next hot-poll cycle detects if
      // GitHub auto-merged it (splicing it from dashboardData.pullRequests via onHotData),
      // even when checkStatus was already "success" prior to approval.
      seedHotSetsFromTargeted({
        issues: [],
        pullRequests: [{ ...pr, nodeId, headSha: approvedHeadSha, enriched: true, checkStatus: "running", hotPollPinned: true }],
        workflowRuns: [],
        errors: [],
      });

      persistDashboardSnapshot();
    } catch (err) {
      if (mutationEpoch !== identityEpoch() || getClient() !== client) return;
      if (
        handlePRMutationCommonError(
          err,
          `approve-pr:${pr.id}`,
          "Unable to approve PR: your token lacks Pull Requests write permission. For fine-grained PATs, set 'Pull requests' to 'Read and write' in GitHub Settings, then replace your token in Settings."
        )
      ) {
        return;
      }
      if (isStaleCommitError(err)) {
        pushNotification(
          `approve-pr:${pr.id}`,
          `Could not approve ${pr.repoFullName}#${pr.number}: new commits were pushed — refreshing`,
          "warning"
        );
        handleManualRefresh();
        return;
      }
      const message = err instanceof Error ? err.message : "Unknown error";
      pushNotification(`approve-pr:${pr.id}`, `Failed to approve ${pr.repoFullName}#${pr.number}: ${message}`, "error");
    } finally {
      setApprovingPRIds((prev) => removeIdFromSet(prev, pr.id));
    }
  }

  async function handleMarkPRReady(pr: PullRequest): Promise<void> {
    const currentLogin = userLogin();
    if (!canMarkPRReady(pr, currentLogin)) return;
    if (markingReadyPRIds().has(pr.id)) return;
    const client = getClient();
    if (!client || !pr.nodeId) return;
    const nodeId = pr.nodeId;

    dismissNotificationBySource(`mark-ready-pr:${pr.id}`);

    setMarkingReadyPRIds((prev) => addIdToSet(prev, pr.id));
    const mutationEpoch = identityEpoch();

    try {
      const result = await markPullRequestReady(client, nodeId);
      if (mutationEpoch !== identityEpoch() || getClient() !== client) return;
      evictPREnrichmentCacheNode(pr.nodeId);

      recentlyMarkedReadyPRs.set(pr.id, {
        reviewDecision: result.reviewDecision,
        markedAt: Date.now(),
      });

      setDashboardData(
        produce((state) => {
          const target = state.pullRequests.find((item) => item.id === pr.id);
          if (target) {
            target.draft = false;
            if (result.reviewDecision !== null) {
              target.reviewDecision = result.reviewDecision;
            }
          }
        })
      );

      seedHotSetsFromTargeted({
        issues: [],
        pullRequests: [{ ...pr, nodeId, draft: false, enriched: true, checkStatus: "running", hotPollPinned: true }],
        workflowRuns: [],
        errors: [],
      });

      persistDashboardSnapshot();
    } catch (err) {
      if (mutationEpoch !== identityEpoch() || getClient() !== client) return;
      if (
        handlePRMutationCommonError(
          err,
          `mark-ready-pr:${pr.id}`,
          "Unable to mark PR ready: your token lacks Pull Requests write permission. For fine-grained PATs, set 'Pull requests' to 'Read and write' in GitHub Settings, then replace your token in Settings."
        )
      ) {
        return;
      }
      const message = err instanceof Error ? err.message : "Unknown error";
      pushNotification(`mark-ready-pr:${pr.id}`, `Failed to mark ${pr.repoFullName}#${pr.number} ready for review: ${message}`, "error");
    } finally {
      setMarkingReadyPRIds((prev) => removeIdFromSet(prev, pr.id));
    }
  }

  function handleManualRefresh(): void {
    lastJiraFetchStartedAt = 0;
    _coordinator()?.manualRefresh();
  }

  const isPartialSync = createMemo(() =>
    getNotifications().some((n) => n.source === PR_ENRICHMENT_NOTIFICATION_SOURCE)
  );

  return (
    <div class="min-h-screen bg-base-200">
      <Header />

      {/* Offset for fixed header */}
      <div class="pt-14 min-h-[calc(100vh-3.5rem)] flex flex-col">
        <div class="max-w-6xl mx-auto w-full bg-base-100 shadow-lg border-x border-base-300 flex-1">
          <div class="sticky top-14 z-40 bg-base-100">
            <PersonalSummaryStrip
              issues={visibleIssues()}
              pullRequests={visiblePullRequests()}
              workflowRuns={visibleWorkflowRuns()}
              userLogin={userLogin()}
              enableActions={config.enableActions}
              onTabChange={handleTabChange}
            />
            <TabBar
              activeTab={activeTab()}
              onTabChange={handleTabChange}
              counts={tabCounts()}
              enableTracking={config.enableTracking}
              enableActions={config.enableActions}
              enableJira={config.jira?.enabled ?? false}
              jiraExpired={(config.jira?.enabled ?? false) && !isJiraAuthenticated()}
              enableDependencies={enableDependencies()}
              customTabs={config.customTabs.filter((t) => config.enableActions || t.baseType !== "actions").map((t) => ({ id: t.id, name: t.name, isUnscoped: isTabUnscoped(t) }))}
              onAddTab={() => setShowCustomTabModal(true)}
              onEditTab={(id) => { setEditingTabId(id); setShowCustomTabModal(true); }}
            />

            <FilterBar
              isRefreshing={_coordinator()?.isRefreshing() ?? dashboardData.loading}
              lastRefreshedAt={_coordinator()?.lastRefreshAt() ?? dashboardData.lastRefreshedAt}
              onRefresh={handleManualRefresh}
              sortOptions={activeTab() === "dependencies" ? undefined : globalSortOptions}
              sortValue={activeTab() === "dependencies" ? undefined : viewState.globalSort.field}
              sortDirection={activeTab() === "dependencies" ? undefined : viewState.globalSort.direction}
              onSortChange={activeTab() === "dependencies" ? undefined : (field, dir) => setSortPreference(field, dir)}
              hideOrgRepo={!isBuiltinTab(activeTab()) || activeTab() === "dependencies"}
              partialSync={isPartialSync()}
            />
          </div>

          <main class="pb-12">
            <Switch>
              <Match when={activeTab() === "issues"}>
                <IssuesTab
                  issues={visibleIssues()}
                  loading={dashboardData.loading}
                  userLogin={userLogin()}
                  allUsers={allUsers()}
                  trackedUsers={config.trackedUsers}
                  monitoredRepos={config.monitoredRepos}
                  configRepoNames={configRepoNames()}
                  refreshTick={refreshTick()}
                  jiraKeyMap={jiraKeyMap}
                />
              </Match>
              <Match when={activeTab() === "pullRequests"}>
                <PullRequestsTab
                  pullRequests={visiblePullRequests()}
                  loading={dashboardData.loading}
                  userLogin={userLogin()}
                  allUsers={allUsers()}
                  trackedUsers={config.trackedUsers}
                  hotPollingPRIds={hotPollingPRIds()}
                  monitoredRepos={config.monitoredRepos}
                  configRepoNames={configRepoNames()}
                  refreshTick={refreshTick()}
                  jiraKeyMap={jiraKeyMap}
                  depPrIds={dependencyPrIds()}
                  onApprovePR={handleApprovePR}
                  approvingPRIds={approvingPRIds()}
                  onMarkPRReady={handleMarkPRReady}
                  markingReadyPRIds={markingReadyPRIds()}
                />
              </Match>
              <Match when={activeTab() === "dependencies"}>
                <DependenciesTab
                  pullRequests={visibleDependencyPullRequests()}
                  depMeta={depMeta()}
                  loading={dashboardData.loading}
                  enrichmentPending={dashboardData.loading || awaitingEnrichment()}
                  abandonedDepsMap={abandonedDepsMap()}
                  dashboardIssueUrls={dashboardIssueUrls()}
                  hotPollingPRIds={hotPollingPRIds()}
                  refreshTick={refreshTick()}
                  rebaseLabel={config.dependencies.rebaseLabel}
                  userLogin={userLogin()}
                  trackedBotLogins={trackedBotLogins()}
                  onRefresh={handleManualRefresh}
                  onApprovePR={handleApprovePR}
                  approvingPRIds={approvingPRIds()}
                  onMarkPRReady={handleMarkPRReady}
                  markingReadyPRIds={markingReadyPRIds()}
                />
              </Match>
              <Match when={activeTab() === "tracked"}>
                {/* TrackedTab intentionally receives unfiltered dashboardData — it bypasses exclusivity */}
                <TrackedTab
                  issues={dashboardData.issues}
                  pullRequests={dashboardData.pullRequests}
                  refreshTick={refreshTick()}
                  userLogin={userLogin()}
                  hotPollingPRIds={hotPollingPRIds()}
                  onApprovePR={handleApprovePR}
                  approvingPRIds={approvingPRIds()}
                  onMarkPRReady={handleMarkPRReady}
                  markingReadyPRIds={markingReadyPRIds()}
                />
              </Match>
              <Match when={activeTab() === "jiraAssigned"}>
                <Suspense fallback={<SkeletonRows label="Loading Jira issues" />}>
                  <JiraAssignedTab
                    issues={jiraIssues()}
                    loading={jiraLoading()}
                    siteUrl={config.jira?.siteUrl ?? ""}
                    expired={!isJiraAuthenticated()}
                  />
                </Suspense>
              </Match>
              <Match when={activeTab() === "actions" && config.enableActions}>
                <ActionsTab
                  workflowRuns={visibleWorkflowRuns()}
                  loading={dashboardData.loading}
                  hasUpstreamRepos={config.upstreamRepos.length > 0}
                  configRepoNames={configRepoNames()}
                  refreshTick={refreshTick()}
                  hotPollingRunIds={hotPollingRunIds()}
                />
              </Match>
              <Match when={activeCustomTab()}>
                {(tab) => {
                  // Apply exclusivity: exclude items owned by OTHER exclusive tabs
                  const data = createMemo(() => {
                    const tabId = tab().id;
                    const raw = exclusiveCustomTabData()[tabId] ?? activeCustomTabData()[tabId];
                    if (!raw) return { issues: [] as typeof dashboardData.issues, pullRequests: [] as typeof dashboardData.pullRequests, workflowRuns: [] as typeof dashboardData.workflowRuns };
                    const ownership = exclusiveOwnership();
                    return {
                      issues: raw.issues.filter((i) => isItemVisibleOnTab(ownership.issues, i.id, tabId)),
                      pullRequests: raw.pullRequests.filter((p) => isItemVisibleOnTab(ownership.pullRequests, p.id, tabId)),
                      workflowRuns: raw.workflowRuns.filter((w) => isItemVisibleOnTab(ownership.actions, w.id, tabId)),
                    };
                  });
                  return (
                    <Switch>
                      <Match when={tab().baseType === "issues"}>
                        <IssuesTab
                          issues={data().issues}
                          loading={dashboardData.loading}
                          userLogin={userLogin()}
                          allUsers={allUsers()}
                          trackedUsers={config.trackedUsers}
                          monitoredRepos={config.monitoredRepos}
                          configRepoNames={configRepoNames()}
                          refreshTick={refreshTick()}
                          customTabId={tab().id}
                          filterPreset={tab().filterPreset}
                          jiraKeyMap={jiraKeyMap}
                        />
                      </Match>
                      <Match when={tab().baseType === "pullRequests"}>
                        <PullRequestsTab
                          pullRequests={data().pullRequests}
                          loading={dashboardData.loading}
                          userLogin={userLogin()}
                          allUsers={allUsers()}
                          trackedUsers={config.trackedUsers}
                          hotPollingPRIds={hotPollingPRIds()}
                          monitoredRepos={config.monitoredRepos}
                          configRepoNames={configRepoNames()}
                          refreshTick={refreshTick()}
                          customTabId={tab().id}
                          filterPreset={tab().filterPreset}
                          jiraKeyMap={jiraKeyMap}
                          onApprovePR={handleApprovePR}
                          approvingPRIds={approvingPRIds()}
                          onMarkPRReady={handleMarkPRReady}
                          markingReadyPRIds={markingReadyPRIds()}
                        />
                      </Match>
                      <Match when={tab().baseType === "actions"}>
                        <ActionsTab
                          workflowRuns={data().workflowRuns}
                          loading={dashboardData.loading}
                          hasUpstreamRepos={config.upstreamRepos.length > 0}
                          configRepoNames={configRepoNames()}
                          refreshTick={refreshTick()}
                          hotPollingRunIds={hotPollingRunIds()}
                          customTabId={tab().id}
                          filterPreset={tab().filterPreset}
                        />
                      </Match>
                    </Switch>
                  );
                }}
              </Match>
            </Switch>
          </main>

          <Show when={customTabModalEverOpened()}>
            <Suspense>
              <CustomTabModal
                open={showCustomTabModal()}
                onClose={() => { setShowCustomTabModal(false); setEditingTabId(null); }}
                editingTab={editingTab()}
                availableOrgs={[...new Set(config.selectedRepos.map((r) => r.owner))]}
                availableRepos={config.selectedRepos}
                enableActions={config.enableActions}
              />
            </Suspense>
          </Show>
        </div>

        <footer class="app-footer fixed bottom-0 left-0 right-0 z-30 border-t border-base-300 bg-base-100 py-3 text-xs text-base-content/50">
          <div class="max-w-6xl mx-auto w-full px-4 grid grid-cols-3 items-center">
            <div />
            <div class="flex items-center justify-center gap-3">
              <a
                href={REPO_URL}
                target="_blank"
                rel="noopener noreferrer"
                class="link link-hover"
              >
                Source
              </a>
              <span aria-hidden="true">&middot;</span>
              <a
                href={USER_GUIDE_URL}
                target="_blank"
                rel="noopener noreferrer"
                class="link link-hover"
              >
                Guide
              </a>
              <span aria-hidden="true">&middot;</span>
              <a
                href="/privacy"
                rel="external"
                class="link link-hover"
              >
                Privacy
              </a>
              <span aria-hidden="true">&middot;</span>
              <a
                href={isSafeGitHubUrl(RELEASES_URL) ? RELEASES_URL : undefined}
                target="_blank"
                rel="noopener noreferrer"
                class="font-mono text-base-content/40 link link-hover"
              >
                v{displayVersion()}
              </a>
            </div>
            <div class="flex justify-end">
              <Show when={getGraphqlRateLimit()}>
                {(rl) => (
                  <div onPointerEnter={fetchAndSetRlDetail} onFocusIn={fetchAndSetRlDetail}>
                    <Tooltip content={rlDetail()} placement="left" focusable contentClass="whitespace-pre font-mono text-xs">
                      <span class={`tabular-nums ${rateLimitCssClass(rl().remaining, rl().limit)}`}>
                        API RL: {rl().remaining.toLocaleString()}/{formatCount(rl().limit)}/hr
                      </span>
                    </Tooltip>
                  </div>
                )}
              </Show>
            </div>
          </div>
        </footer>
      </div>
    </div>
  );
}
