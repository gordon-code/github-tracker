// ── Data source abstractions ──────────────────────────────────────────────────
// Defines the DataSource interface plus its implementations:
//   OctokitDataSource — fetches directly from GitHub REST API
//   WebSocketDataSource — forwards requests to the SPA via WebSocket relay
//   CompositeDataSource — tries WebSocket first, falls back to Octokit
//   createUnavailableDataSource — stands in for Octokit when GITHUB_TOKEN is not set

import { z } from "zod";
import { VALID_REPO_NAME } from "../../src/shared/validation.js";
import { METHODS } from "../../src/shared/protocol.js";
import type {
  Issue,
  IssueState,
  PullRequest,
  PullRequestState,
  WorkflowRun,
  RepoRef,
  RateLimitInfo,
  DashboardSummary,
} from "../../src/shared/types.js";
import type { TrackedUser } from "../../src/shared/schemas.js";
import { sendRelayRequest, isRelayConnected } from "./ws-relay.js";

// ── Cached config (populated by config_update notification) ───────────────────

export interface CachedConfig {
  selectedRepos: RepoRef[];
  trackedUsers: TrackedUser[];
  upstreamRepos: RepoRef[];
  monitoredRepos: RepoRef[];
  enableActions: boolean;
}

let _cachedConfig: CachedConfig | null = null;

export function setCachedConfig(c: CachedConfig): void {
  _cachedConfig = c;
}

export function clearCachedConfig(): void {
  _cachedConfig = null;
}

// ── DataSource interface ──────────────────────────────────────────────────────

/**
 * Receives the full names of repositories GitHub reports as missing or forbidden
 * when the rest of the answer is still valid. Passing it opts in to a partial
 * answer, which the caller must label as such; without it, any failed request rejects.
 */
export type OnUnreadableRepos = (repos: string[]) => void;

export interface DataSource {
  /** `failingRunCount` is also null when no repository's workflow runs could be read. */
  getDashboardSummary(scope: string, onUnreadable?: OnUnreadableRepos): Promise<DashboardSummary>;
  getOpenPRs(repo?: string, status?: string, onUnreadable?: OnUnreadableRepos): Promise<PullRequest[]>;
  getOpenIssues(repo?: string, onUnreadable?: OnUnreadableRepos): Promise<Issue[]>;
  getFailingActions(repo?: string, onUnreadable?: OnUnreadableRepos): Promise<WorkflowRun[]>;
  getPRDetails(repo: string, number: number): Promise<PullRequest | null>;
  getRateLimit(): Promise<RateLimitInfo>;
  getConfig(): Promise<CachedConfig | null>;
  getRepos(): Promise<RepoRef[]>;
}

// ── Octokit type (avoid importing the full extended class) ────────────────────

interface OctokitLike {
  request: (route: string, params?: Record<string, unknown>) => Promise<{ data: unknown; headers: Record<string, string | number | undefined> }>;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function validateRepoParam(repo: string): void {
  if (!VALID_REPO_NAME.test(repo)) {
    throw new Error(`Invalid repo format: ${JSON.stringify(repo)}. Expected "owner/name".`);
  }
}

function repoParamToRepoRef(repo: string): RepoRef {
  const [owner, name] = repo.split("/");
  return { owner, name, fullName: repo };
}

/**
 * Returns repos to query: explicit param → single validated repo,
 * otherwise all repos from cached config.
 * Throws a descriptive error if no config and no explicit param.
 */
function resolveRepos(repo?: string): RepoRef[] {
  if (repo) {
    validateRepoParam(repo);
    return [repoParamToRepoRef(repo)];
  }
  if (!_cachedConfig) {
    throw new Error(
      "No repository configuration available. Either pass an explicit `repo` parameter or connect the SPA to send a config_update."
    );
  }
  return _cachedConfig.selectedRepos;
}

const SearchResponseSchema = z.object({ items: z.array(z.custom<SearchItem>()) });
const WorkflowRunsResponseSchema = z.object({ workflow_runs: z.array(z.custom<WorkflowRunRaw>()) });
const TotalCountSchema = z.object({ total_count: z.number() });
// An empty login would produce a broken "involves:" query.
const UserResponseSchema = z.object({ login: z.string().min(1) });
const PullRequestResponseSchema = z.object({
  number: z.number(),
  title: z.string(),
  state: z.string(),
  head: z.object({ sha: z.string(), ref: z.string() }),
  base: z.object({ ref: z.string() }),
});
const RateLimitResponseSchema = z.object({
  rate: z.object({ limit: z.number(), remaining: z.number(), reset: z.number() }),
});

/**
 * Checks the fields a tool can't answer without. Octokit also hands through successful responses that
 * were cut off or didn't come from GitHub, which would otherwise read as "no results".
 */
function parseResponse<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) throw new Error("Unexpected response from GitHub: incomplete, or not from its API");
  return result.data;
}

function sum(numbers: number[]): number {
  return numbers.reduce((total, n) => total + n, 0);
}

function chunkArray<T>(arr: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

// GitHub rejects search URLs of about 8,000 characters; the rest of the URL needs a few hundred.
const MAX_REPO_FILTER_LENGTH = 6000;

function repoFilter(repos: RepoRef[]): string {
  return repos.map((r) => `repo:${r.fullName}`).join("+");
}

/** Splits repositories into as few groups as fit into one search URL each. */
function chunkBySearchLength(repos: RepoRef[]): RepoRef[][] {
  const chunks: RepoRef[][] = [];
  let length = Infinity;
  for (const repo of repos) {
    const added = encodeURIComponent(`+${repoFilter([repo])}`).length;
    if (length + added > MAX_REPO_FILTER_LENGTH) {
      chunks.push([]);
      length = 0;
    }
    chunks[chunks.length - 1].push(repo);
    length += added;
  }
  return chunks;
}

const MAX_LISTED_FAILURES = 3;
const MAX_LISTED_REPOS_IN_BATCH = 3;

/**
 * True when an error concerns only the requested repositories (deleted, or no
 * access), so other repositories can still be answered. Rate limits, outages and
 * bad credentials affect every request and return false.
 */
function isRepoUnreadable(reason: unknown): boolean {
  if (!(reason instanceof Error)) return false;
  const { status, message, response } = reason as Error & {
    status?: number;
    response?: { headers?: Record<string, string | undefined> };
  };
  if (status === 404 || status === 451) return true;
  if (status === 403) {
    const headers = response?.headers ?? {};
    return !/rate limit/i.test(message) && headers["x-ratelimit-remaining"] !== "0" && !headers["retry-after"];
  }
  // Search's "cannot be searched" 422 means it can read none of the listed repositories.
  // Other 422s, such as an invalid query, are not about access.
  return status === 422 && /cannot be searched/i.test(message);
}

/**
 * Returns all fulfilled values, or throws if any request was rejected, so a partial
 * result is never mistaken for a complete one. With `onUnreadable`, if the only
 * failures are unreadable repositories and something else succeeded, reports those
 * repositories and returns the rest. With `allowNone`, nothing else has to succeed:
 * the result may then be empty.
 * `requests[i]` describes `settled[i]`; every failure is also logged to stderr.
 */
function unwrapPerRepo<T>(
  context: string,
  settled: PromiseSettledResult<T>[],
  requests: { label: string; repos: RepoRef[] }[],
  onUnreadable?: OnUnreadableRepos,
  { allowNone = false } = {}
): T[] {
  const values: T[] = [];
  const fatal: string[] = [];
  const unreadable: string[] = [];
  const unreadableRepos = new Set<string>();
  settled.forEach((result, i) => {
    if (result.status === "fulfilled") {
      values.push(result.value);
      return;
    }
    const { label, repos } = requests[i];
    const failure = `${label}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`;
    console.error(`[mcp] ${context} error for ${failure}`);
    if (isRepoUnreadable(result.reason)) {
      unreadable.push(failure);
      repos.forEach((r) => unreadableRepos.add(r.fullName));
    } else {
      fatal.push(failure);
    }
  });
  // Fatal failures come first, so that unreadable repositories can't crowd out the real cause.
  const failures = [...fatal, ...unreadable];
  if (failures.length === 0) return values;
  if (!onUnreadable || fatal.length > 0 || (values.length === 0 && !allowNone)) {
    const listed = failures.slice(0, MAX_LISTED_FAILURES).join("; ");
    const more = failures.length > MAX_LISTED_FAILURES ? ` (and ${failures.length - MAX_LISTED_FAILURES} more)` : "";
    throw new Error(`${failures.length} of ${settled.length} GitHub API requests failed: ${listed}${more}`);
  }
  onUnreadable([...unreadableRepos]);
  return values;
}

function describeBatch(batch: RepoRef[]): { label: string; repos: RepoRef[] } {
  const listed = batch.slice(0, MAX_LISTED_REPOS_IN_BATCH).map((r) => r.fullName).join(", ");
  const more = batch.length > MAX_LISTED_REPOS_IN_BATCH
    ? ` (+${batch.length - MAX_LISTED_REPOS_IN_BATCH} more)`
    : "";
  return { label: `${listed}${more}`, repos: batch };
}

function repoFullNameFromUrl(repositoryUrl: string): string {
  try {
    const url = new URL(repositoryUrl);
    const match = url.pathname.match(/^\/repos\/(.+)$/);
    if (match) return match[1];
  } catch {
    // invalid URL — fall through
  }
  const prefix = "/repos/";
  const idx = repositoryUrl.indexOf(prefix);
  if (idx !== -1) return repositoryUrl.slice(idx + prefix.length);
  return repositoryUrl;
}

// ── REST search result → PullRequest mapper ───────────────────────────────────

interface SearchItem {
  id: number;
  number: number;
  title: string;
  state: string;
  draft?: boolean;
  html_url: string;
  created_at: string;
  updated_at: string;
  user: { login: string; avatar_url: string } | null;
  repository_url: string;
  labels: { name: string; color: string }[];
  assignees: { login: string }[] | null;
  pull_request?: { merged_at: string | null };
}

function mapSearchItemToPR(item: SearchItem, repoFullName: string): PullRequest {
  return {
    id: item.id,
    number: item.number,
    title: item.title,
    state: item.state.toUpperCase() as PullRequestState,
    draft: item.draft ?? false,
    htmlUrl: item.html_url,
    createdAt: item.created_at,
    updatedAt: item.updated_at,
    userLogin: item.user?.login ?? "",
    userAvatarUrl: item.user?.avatar_url ?? "",
    repoFullName,
    labels: (item.labels ?? []).map((l) => ({ name: l.name, color: l.color })),
    assigneeLogins: (item.assignees ?? []).map((a) => a.login),
    // Fields not available from REST search:
    checkStatus: null,
    reviewDecision: null,
    reviewerLogins: [],
    additions: 0,
    deletions: 0,
    changedFiles: 0,
    enriched: false,
    headSha: "",
    headRef: "",
    baseRef: "",
    comments: 0,
    reviewThreads: 0,
    totalReviewCount: 0,
  };
}

function mapSearchItemToIssue(item: SearchItem, repoFullName: string): Issue {
  return {
    id: item.id,
    number: item.number,
    title: item.title,
    state: item.state.toUpperCase() as IssueState,
    htmlUrl: item.html_url,
    createdAt: item.created_at,
    updatedAt: item.updated_at,
    userLogin: item.user?.login ?? "",
    userAvatarUrl: item.user?.avatar_url ?? "",
    repoFullName,
    labels: (item.labels ?? []).map((l) => ({ name: l.name, color: l.color })),
    assigneeLogins: (item.assignees ?? []).map((a) => a.login),
    comments: 0,
  };
}

interface WorkflowRunRaw {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  event: string;
  workflow_id: number;
  head_sha: string;
  head_branch: string;
  run_number: number;
  html_url: string;
  created_at: string;
  updated_at: string;
  run_started_at: string;
  completed_at: string | null;
  run_attempt: number;
  display_title: string;
  actor: { login: string } | null;
  pull_requests: unknown[];
  jobs_url: string;
}

function mapWorkflowRun(raw: WorkflowRunRaw, repoFullName: string): WorkflowRun {
  return {
    id: raw.id,
    name: raw.name ?? "",
    status: raw.status ?? "",
    conclusion: raw.conclusion,
    event: raw.event ?? "",
    workflowId: raw.workflow_id,
    headSha: raw.head_sha ?? "",
    headBranch: raw.head_branch ?? "",
    runNumber: raw.run_number,
    htmlUrl: raw.html_url,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    repoFullName,
    isPrRun: Array.isArray(raw.pull_requests) && raw.pull_requests.length > 0,
    runStartedAt: raw.run_started_at ?? raw.created_at,
    completedAt: raw.completed_at ?? null,
    runAttempt: raw.run_attempt ?? 1,
    displayTitle: raw.display_title ?? raw.name ?? "",
    actorLogin: raw.actor?.login ?? "",
  };
}

// ── OctokitDataSource ─────────────────────────────────────────────────────────

export class OctokitDataSource implements DataSource {
  private readonly octokit: OctokitLike;
  private _login: string | null = null;

  constructor(octokit: OctokitLike) {
    this.octokit = octokit;
    // Discover authenticated login lazily on first use
  }

  private async getLogin(): Promise<string> {
    if (this._login) return this._login;
    const { data } = await this.octokit.request("GET /user");
    const { login } = parseResponse(UserResponseSchema, data);
    this._login = login;
    return this._login;
  }

  async getOpenPRs(repo?: string, status?: string, onUnreadable?: OnUnreadableRepos): Promise<PullRequest[]> {
    const repos = resolveRepos(repo);
    if (repos.length === 0) return [];
    const login = await this.getLogin();

    // For needs_review, use review-requested: qualifier — REST search lacks reviewDecision data,
    // so post-filtering on reviewDecision would always return empty.
    const userQualifier = status === "needs_review"
      ? `review-requested:${login}`
      : `involves:${login}`;

    // Batch repos to avoid N+1 REST calls — GitHub search supports multiple repo: qualifiers.
    const batches = chunkArray(repos, 20);

    const batchResults = await Promise.allSettled(
      batches.map((batch) => {
        const q = `is:pr+is:open+archived:false+${userQualifier}+${repoFilter(batch)}`;
        return this.octokit.request("GET /search/issues", { q, per_page: 100 }).then(({ data }) => {
          const { items } = parseResponse(SearchResponseSchema, data);
          const prs: PullRequest[] = [];
          for (const item of items) {
            if (item.pull_request !== undefined) {
              const repoFullName = repoFullNameFromUrl(item.repository_url);
              prs.push(mapSearchItemToPR(item, repoFullName));
            }
          }
          return prs;
        });
      })
    );

    const results = unwrapPerRepo("getOpenPRs", batchResults, batches.map(describeBatch), onUnreadable).flat();

    if (status && status !== "all") {
      // needs_review is handled by the search qualifier above — no post-filter needed.
      if (status === "needs_review") return results;
      return results.filter((pr) => {
        switch (status) {
          case "draft": return pr.draft;
          // REST search lacks checkStatus data — failing filter returns empty on Octokit path
          case "failing": return pr.checkStatus === "failure";
          case "approved": return pr.reviewDecision === "APPROVED";
          default: return true;
        }
      });
    }

    return results;
  }

  async getOpenIssues(repo?: string, onUnreadable?: OnUnreadableRepos): Promise<Issue[]> {
    const repos = resolveRepos(repo);
    if (repos.length === 0) return [];
    const login = await this.getLogin();

    // Batch repos to avoid N+1 REST calls.
    const batches = chunkArray(repos, 20);

    const batchResults = await Promise.allSettled(
      batches.map((batch) => {
        const q = `is:issue+is:open+archived:false+involves:${login}+${repoFilter(batch)}`;
        return this.octokit.request("GET /search/issues", { q, per_page: 100 }).then(({ data }) => {
          const { items } = parseResponse(SearchResponseSchema, data);
          const issues: Issue[] = [];
          for (const item of items) {
            // Filter out PRs from issue search
            if (item.pull_request === undefined) {
              const repoFullName = repoFullNameFromUrl(item.repository_url);
              issues.push(mapSearchItemToIssue(item, repoFullName));
            }
          }
          return issues;
        });
      })
    );

    return unwrapPerRepo("getOpenIssues", batchResults, batches.map(describeBatch), onUnreadable).flat();
  }

  async getFailingActions(repo?: string, onUnreadable?: OnUnreadableRepos): Promise<WorkflowRun[]> {
    if (_cachedConfig?.enableActions === false) return [];
    const repos = resolveRepos(repo);

    const pairs = repos.flatMap((r) =>
      (["in_progress", "failure"] as const).map((status) => ({ r, status }))
    );

    const settled = await Promise.allSettled(
      pairs.map(({ r, status }) =>
        this.octokit.request(
          "GET /repos/{owner}/{repo}/actions/runs",
          { owner: r.owner, repo: r.name, status, per_page: 20 }
        ).then(({ data }) => {
          const { workflow_runs: runs } = parseResponse(WorkflowRunsResponseSchema, data);
          return runs.map((run) => mapWorkflowRun(run, r.fullName));
        })
      )
    );

    return unwrapPerRepo(
      "getFailingActions",
      settled,
      pairs.map(({ r, status }) => ({ label: `${r.fullName} (${status})`, repos: [r] })),
      onUnreadable
    ).flat();
  }

  async getPRDetails(repo: string, number: number): Promise<PullRequest | null> {
    validateRepoParam(repo);
    const [owner, name] = repo.split("/");
    try {
      const { data } = await this.octokit.request(
        "GET /repos/{owner}/{repo}/pulls/{pull_number}",
        { owner, repo: name, pull_number: number }
      );
      parseResponse(PullRequestResponseSchema, data);
      const raw = data as {
        id: number;
        number: number;
        title: string;
        state: string;
        draft: boolean;
        html_url: string;
        created_at: string;
        updated_at: string;
        user: { login: string; avatar_url: string } | null;
        head: { sha: string; ref: string };
        base: { ref: string };
        assignees: { login: string }[];
        requested_reviewers: { login: string }[];
        labels: { name: string; color: string }[];
        additions: number;
        deletions: number;
        changed_files: number;
        comments: number;
        review_comments: number;
      };
      return {
        id: raw.id,
        number: raw.number,
        title: raw.title,
        state: raw.state.toUpperCase() as PullRequestState,
        draft: raw.draft ?? false,
        htmlUrl: raw.html_url,
        createdAt: raw.created_at,
        updatedAt: raw.updated_at,
        userLogin: raw.user?.login ?? "",
        userAvatarUrl: raw.user?.avatar_url ?? "",
        headSha: raw.head.sha,
        headRef: raw.head.ref,
        baseRef: raw.base.ref,
        assigneeLogins: (raw.assignees ?? []).map((a) => a.login),
        reviewerLogins: (raw.requested_reviewers ?? []).map((r) => r.login),
        repoFullName: repo,
        checkStatus: null,
        additions: raw.additions ?? 0,
        deletions: raw.deletions ?? 0,
        changedFiles: raw.changed_files ?? 0,
        comments: (raw.comments ?? 0) + (raw.review_comments ?? 0),
        reviewThreads: raw.review_comments ?? 0,
        labels: (raw.labels ?? []).map((l) => ({ name: l.name, color: l.color })),
        reviewDecision: null,
        totalReviewCount: 0,
        enriched: true,
      };
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 404) return null;
      throw err;
    }
  }

  async getRateLimit(): Promise<RateLimitInfo> {
    const { data } = await this.octokit.request("GET /rate_limit");
    const { rate: core } = parseResponse(RateLimitResponseSchema, data);
    return {
      limit: core.limit,
      remaining: core.remaining,
      resetAt: new Date(core.reset * 1000),
    };
  }

  async getDashboardSummary(scope: string, onUnreadable?: OnUnreadableRepos): Promise<DashboardSummary> {
    if (!_cachedConfig) {
      throw new Error("No repository configuration available. Connect the SPA to send a config_update.");
    }
    const { selectedRepos: repos, enableActions: actionsEnabled } = _cachedConfig;

    if (repos.length === 0) {
      return { openPRCount: 0, openIssueCount: 0, failingRunCount: actionsEnabled ? 0 : null, needsReviewCount: 0, approvedUnmergedCount: 0 };
    }

    const login = await this.getLogin();

    const involvesPart = scope === "involves_me" ? `+involves:${login}` : "";

    // REST search lacks reviewDecision data — approved count requires GraphQL (relay path only)
    const approvedUnmergedCount = 0;

    // The searches and the workflow runs can name the same repositories, so report them once.
    const unreadable = new Set<string>();
    const collectUnreadable = onUnreadable && ((names: string[]) => names.forEach((name) => unreadable.add(name)));

    const chunks = chunkBySearchLength(repos);
    const counts = [
      { label: "open PRs", qualifiers: `is:pr+is:open+archived:false${involvesPart}` },
      { label: "open issues", qualifiers: `is:issue+is:open+archived:false${involvesPart}` },
      { label: "needs review", qualifiers: `is:pr+is:open+archived:false+review-requested:${login}` },
    ] as const;
    const searches = counts.flatMap(({ label, qualifiers }) => chunks.map((chunk) => ({ label, qualifiers, repos: chunk })));
    const searchResults = await Promise.allSettled(
      searches.map(async ({ label, qualifiers, repos: chunk }) => {
        const { data } = await this.octokit.request("GET /search/issues", { q: `${qualifiers}+${repoFilter(chunk)}`, per_page: 1 });
        return { label, total: parseResponse(TotalCountSchema, data).total_count };
      })
    );
    const readableSearches = unwrapPerRepo("getDashboardSummary", searchResults, searches, collectUnreadable);
    const sumSearches = (label: (typeof counts)[number]["label"]): number => {
      const totals = readableSearches.filter((search) => search.label === label).map(({ total }) => total);
      if (totals.length === 0) throw new Error(`GitHub could not search any tracked repository for ${label}`);
      return sum(totals);
    };
    const openPRCount = sumSearches("open PRs");
    const openIssueCount = sumSearches("open issues");
    const needsReviewCount = sumSearches("needs review");

    let finalFailingRunCount: number | null = null;
    if (actionsEnabled) {
      const failingRunResults = await Promise.allSettled(
        repos.map((r) =>
          this.octokit.request(
            "GET /repos/{owner}/{repo}/actions/runs",
            { owner: r.owner, repo: r.name, status: "failure", per_page: 1 }
          ).then(({ data }) => parseResponse(TotalCountSchema, data).total_count)
        )
      );
      // If no runs are readable, e.g. because the token lacks only the Actions permission,
      // the search counts are still valid.
      const readable = unwrapPerRepo(
        "getDashboardSummary",
        failingRunResults,
        repos.map((r) => ({ label: r.fullName, repos: [r] })),
        collectUnreadable,
        { allowNone: true }
      );
      if (readable.length > 0) {
        finalFailingRunCount = sum(readable);
      }
    }

    if (unreadable.size > 0) onUnreadable?.([...unreadable]);
    return { openPRCount, openIssueCount, failingRunCount: finalFailingRunCount, needsReviewCount, approvedUnmergedCount };
  }

  async getConfig(): Promise<CachedConfig | null> {
    return _cachedConfig;
  }

  async getRepos(): Promise<RepoRef[]> {
    return _cachedConfig?.selectedRepos ?? [];
  }
}

// ── WebSocketDataSource ───────────────────────────────────────────────────────
// Forwards all calls to the SPA via JSON-RPC over WebSocket relay.

const RelayRateLimitSchema = z.object({
  limit: z.number(),
  remaining: z.number(),
  resetAt: z.string(),
});

export class WebSocketDataSource implements DataSource {
  async getDashboardSummary(scope: string): Promise<DashboardSummary> {
    return sendRelayRequest(METHODS.GET_DASHBOARD_SUMMARY, { scope }) as Promise<DashboardSummary>;
  }

  async getOpenPRs(repo?: string, status?: string): Promise<PullRequest[]> {
    return sendRelayRequest(METHODS.GET_OPEN_PRS, { repo, status }) as Promise<PullRequest[]>;
  }

  async getOpenIssues(repo?: string): Promise<Issue[]> {
    return sendRelayRequest(METHODS.GET_OPEN_ISSUES, { repo }) as Promise<Issue[]>;
  }

  async getFailingActions(repo?: string): Promise<WorkflowRun[]> {
    const result = await sendRelayRequest(METHODS.GET_FAILING_ACTIONS, { repo });
    if (result !== null && typeof result === "object" && !Array.isArray(result) && "disabled" in (result as Record<string, unknown>)) {
      return [];
    }
    return result as WorkflowRun[];
  }

  async getPRDetails(repo: string, number: number): Promise<PullRequest | null> {
    return sendRelayRequest(METHODS.GET_PR_DETAILS, { repo, number }) as Promise<PullRequest | null>;
  }

  async getRateLimit(): Promise<RateLimitInfo> {
    // SPA relay returns { core: {...}, graphql: {...} } — unwrap the core property.
    const raw = await sendRelayRequest(METHODS.GET_RATE_LIMIT, {});
    const parsed = RelayRateLimitSchema.safeParse(
      raw && typeof raw === "object" && "core" in raw ? raw.core : raw
    );
    if (!parsed.success) {
      throw new Error("Core rate limit data not available from relay");
    }
    const { limit, remaining } = parsed.data;
    const resetAt = new Date(parsed.data.resetAt);
    if (Number.isNaN(resetAt.getTime())) {
      throw new Error("Invalid rate limit resetAt timestamp from relay");
    }
    return { limit, remaining, resetAt };
  }

  async getConfig(): Promise<CachedConfig | null> {
    return sendRelayRequest(METHODS.GET_CONFIG, {}) as Promise<CachedConfig | null>;
  }

  async getRepos(): Promise<RepoRef[]> {
    return sendRelayRequest(METHODS.GET_REPOS, {}) as Promise<RepoRef[]>;
  }
}

// ── CompositeDataSource ───────────────────────────────────────────────────────
// Tries WebSocket relay first; falls back to Octokit when relay is unavailable.

type DataSourceName = "relay" | "octokit";

export class CompositeDataSource implements DataSource {
  private readonly ws: WebSocketDataSource;
  private readonly octokit: DataSource;
  private _lastSource: DataSourceName | null = null;

  constructor(ws: WebSocketDataSource, octokit: DataSource) {
    this.ws = ws;
    this.octokit = octokit;
  }

  private logTransition(source: DataSourceName): void {
    if (source !== this._lastSource) {
      console.error(`[mcp] Data source: ${source}`);
      this._lastSource = source;
    }
  }

  private async tryBoth<T>(method: () => Promise<T>, fallback: () => Promise<T>): Promise<T> {
    if (isRelayConnected()) {
      try {
        const result = await method();
        this.logTransition("relay");
        return result;
      } catch (err) {
        console.error("[mcp] Relay request failed, falling back to Octokit:", err instanceof Error ? err.message : String(err));
      }
    }
    const result = await fallback();
    this.logTransition("octokit");
    return result;
  }

  async getDashboardSummary(scope: string, onUnreadable?: OnUnreadableRepos): Promise<DashboardSummary> {
    return this.tryBoth(
      () => this.ws.getDashboardSummary(scope),
      () => this.octokit.getDashboardSummary(scope, onUnreadable)
    );
  }

  async getOpenPRs(repo?: string, status?: string, onUnreadable?: OnUnreadableRepos): Promise<PullRequest[]> {
    return this.tryBoth(
      () => this.ws.getOpenPRs(repo, status),
      () => this.octokit.getOpenPRs(repo, status, onUnreadable)
    );
  }

  async getOpenIssues(repo?: string, onUnreadable?: OnUnreadableRepos): Promise<Issue[]> {
    return this.tryBoth(
      () => this.ws.getOpenIssues(repo),
      () => this.octokit.getOpenIssues(repo, onUnreadable)
    );
  }

  async getFailingActions(repo?: string, onUnreadable?: OnUnreadableRepos): Promise<WorkflowRun[]> {
    return this.tryBoth(
      () => this.ws.getFailingActions(repo),
      () => this.octokit.getFailingActions(repo, onUnreadable)
    );
  }

  async getPRDetails(repo: string, number: number): Promise<PullRequest | null> {
    return this.tryBoth(
      () => this.ws.getPRDetails(repo, number),
      () => this.octokit.getPRDetails(repo, number)
    );
  }

  async getRateLimit(): Promise<RateLimitInfo> {
    return this.tryBoth(
      () => this.ws.getRateLimit(),
      () => this.octokit.getRateLimit()
    );
  }

  async getConfig(): Promise<CachedConfig | null> {
    return this.tryBoth(
      () => this.ws.getConfig(),
      () => this.octokit.getConfig()
    );
  }

  async getRepos(): Promise<RepoRef[]> {
    return this.tryBoth(
      () => this.ws.getRepos(),
      () => this.octokit.getRepos()
    );
  }
}

// ── Unavailable data source stub ──────────────────────────────────────────────
// Used when no GITHUB_TOKEN is set — every data request fails with a clear error.

export function createUnavailableDataSource(): DataSource {
  const err = () => Promise.reject(new Error(
    "No GITHUB_TOKEN set, and the SPA relay could not provide this data. " +
      "Set GITHUB_TOKEN, or check that the dashboard is open and has finished loading."
  ));
  return {
    getDashboardSummary: (): Promise<DashboardSummary> => err(),
    getOpenPRs: (): Promise<PullRequest[]> => err(),
    getOpenIssues: (): Promise<Issue[]> => err(),
    getFailingActions: (): Promise<WorkflowRun[]> => err(),
    getPRDetails: (): Promise<PullRequest | null> => err(),
    getRateLimit: (): Promise<RateLimitInfo> => err(),
    getConfig: () => Promise.resolve(null),
    getRepos: (): Promise<RepoRef[]> => Promise.resolve([]),
  };
}
