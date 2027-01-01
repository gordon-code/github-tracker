// ── Data source unit tests ────────────────────────────────────────────────────
// Tests OctokitDataSource (with mocked Octokit) and CompositeDataSource
// (fallback logic between WebSocket and Octokit).

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  OctokitDataSource,
  WebSocketDataSource,
  CompositeDataSource,
  setCachedConfig,
  clearCachedConfig,
} from "../src/data-source.js";
import type { DataSource } from "../src/data-source.js";

// ── Mock ws-relay module ───────────────────────────────────────────────────────
// isRelayConnected is used by CompositeDataSource.tryBoth()
let _mockIsConnected = false;
let _mockSendRequest: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<unknown>>>;

vi.mock("../src/ws-relay.js", () => ({
  get isRelayConnected() {
    return () => _mockIsConnected;
  },
  get sendRelayRequest() {
    return (...args: unknown[]) => _mockSendRequest(...args);
  },
  onNotification: vi.fn(),
  startWebSocketServer: vi.fn(),
  closeWebSocketServer: vi.fn().mockResolvedValue(undefined),
}));

// ── Mock Octokit ───────────────────────────────────────────────────────────────

function makeMockOctokit(responses: Map<string, unknown> = new Map()) {
  return {
    request: vi.fn(async (route: string, _params?: Record<string, unknown>) => {
      if (responses.has(route)) {
        return { data: responses.get(route), headers: {} };
      }
      throw new Error(`Unexpected request: ${route}`);
    }),
  };
}

function makeSearchResponse(items: unknown[], total_count = items.length) {
  return { items, total_count };
}

function makeUserResponse(login = "testuser") {
  return { login };
}

function makeRateLimitResponse(limit = 5000, remaining = 4500, reset = Math.floor(Date.now() / 1000) + 3600) {
  return { rate: { limit, remaining, reset } };
}

function makeWorkflowRunsResponse(runs: unknown[], total_count = runs.length) {
  return { workflow_runs: runs, total_count };
}

function makeRawRun(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    name: "CI",
    status: "completed",
    conclusion: "failure",
    event: "push",
    workflow_id: 1,
    head_sha: "abc123",
    head_branch: "main",
    run_number: 1,
    html_url: "https://github.com/owner/repo/actions/runs/1",
    created_at: "2024-01-10T08:00:00Z",
    updated_at: "2024-01-12T14:30:00Z",
    run_started_at: "2024-01-10T08:00:00Z",
    run_attempt: 1,
    display_title: "CI Build",
    actor: { login: "octocat" },
    pull_requests: [],
    jobs_url: "https://api.github.com/repos/owner/repo/actions/runs/1/jobs",
    ...overrides,
  };
}

function makeRawPR(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    number: 1,
    title: "Test PR",
    state: "open",
    draft: false,
    html_url: "https://github.com/owner/repo/pull/1",
    created_at: "2024-01-10T08:00:00Z",
    updated_at: "2024-01-12T14:30:00Z",
    user: { login: "octocat", avatar_url: "https://github.com/images/octocat.gif" },
    head: { sha: "abc123", ref: "feature-branch" },
    base: { ref: "main" },
    assignees: [],
    requested_reviewers: [],
    labels: [],
    additions: 50,
    deletions: 10,
    changed_files: 3,
    comments: 2,
    review_comments: 1,
    ...overrides,
  };
}

// ── OctokitDataSource tests ────────────────────────────────────────────────────

describe("OctokitDataSource", () => {
  beforeEach(() => {
    // Reset cached config before each test
    setCachedConfig({
      selectedRepos: [{ owner: "owner", name: "repo", fullName: "owner/repo" }],
      trackedUsers: [],
      upstreamRepos: [],
      monitoredRepos: [],
      enableActions: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // Clear cached config
    setCachedConfig({ selectedRepos: [], trackedUsers: [], upstreamRepos: [], monitoredRepos: [], enableActions: true });
  });

  describe("getOpenPRs", () => {
    it("returns PRs from search results", async () => {
      const searchItem = {
        id: 1,
        number: 42,
        title: "My Feature",
        state: "open",
        draft: false,
        html_url: "https://github.com/owner/repo/pull/42",
        created_at: "2024-01-10T08:00:00Z",
        updated_at: "2024-01-12T14:30:00Z",
        user: { login: "alice", avatar_url: "https://github.com/alice.png" },
        repository_url: "https://api.github.com/repos/owner/repo",
        labels: [],
        assignees: [],
        pull_request: { merged_at: null },
      };

      const responses = new Map<string, unknown>([
        ["GET /user", makeUserResponse()],
        ["GET /search/issues", makeSearchResponse([searchItem])],
      ]);
      const octokit = makeMockOctokit(responses);
      const ds = new OctokitDataSource(octokit);
      const prs = await ds.getOpenPRs();

      expect(prs).toHaveLength(1);
      expect(prs[0].number).toBe(42);
      expect(prs[0].title).toBe("My Feature");
      expect(prs[0].repoFullName).toBe("owner/repo");
      expect(prs[0].userLogin).toBe("alice");
    });

    it("filters out non-PR items from search results", async () => {
      // Item without pull_request field is an issue
      const issueItem = {
        id: 2,
        number: 10,
        title: "Issue",
        state: "open",
        html_url: "https://github.com/owner/repo/issues/10",
        created_at: "2024-01-10T08:00:00Z",
        updated_at: "2024-01-12T14:30:00Z",
        user: { login: "bob", avatar_url: "" },
        repository_url: "https://api.github.com/repos/owner/repo",
        labels: [],
        assignees: [],
        // no pull_request field
      };

      const responses = new Map<string, unknown>([
        ["GET /user", makeUserResponse()],
        ["GET /search/issues", makeSearchResponse([issueItem])],
      ]);
      const octokit = makeMockOctokit(responses);
      const ds = new OctokitDataSource(octokit);
      const prs = await ds.getOpenPRs();

      expect(prs).toHaveLength(0);
    });

    it("accepts explicit repo parameter and skips cached config", async () => {
      // Clear cached config to verify explicit param works without it
      setCachedConfig({ selectedRepos: [], trackedUsers: [], upstreamRepos: [], monitoredRepos: [], enableActions: true });

      const responses = new Map<string, unknown>([
        ["GET /user", makeUserResponse()],
        ["GET /search/issues", makeSearchResponse([])],
      ]);
      const octokit = makeMockOctokit(responses);
      const ds = new OctokitDataSource(octokit);
      const prs = await ds.getOpenPRs("myorg/myrepo");

      expect(prs).toEqual([]);
      // The request should have been made with the explicit repo
      expect(octokit.request).toHaveBeenCalledWith("GET /search/issues", expect.objectContaining({
        q: expect.stringContaining("repo:myorg/myrepo"),
      }));
    });

    it("excludes archived repositories from PR, issue, and summary searches", async () => {
      setCachedConfig({
        selectedRepos: [{ owner: "myorg", name: "myrepo", fullName: "myorg/myrepo" }],
        trackedUsers: [],
        upstreamRepos: [],
        monitoredRepos: [],
        enableActions: false,
      });
      const responses = new Map<string, unknown>([
        ["GET /user", makeUserResponse()],
        ["GET /search/issues", makeSearchResponse([])],
      ]);
      const octokit = makeMockOctokit(responses);
      const ds = new OctokitDataSource(octokit);

      await ds.getOpenPRs("myorg/myrepo");
      await ds.getOpenPRs("myorg/myrepo", "needs_review");
      await ds.getOpenIssues("myorg/myrepo");
      await ds.getDashboardSummary("involves_me");

      const searchQueries = (octokit.request as ReturnType<typeof vi.fn>).mock.calls
        .filter(([route]) => route === "GET /search/issues")
        .map(([, params]) => (params as { q: string }).q);
      expect(searchQueries.length).toBeGreaterThanOrEqual(6);
      for (const q of searchQueries) {
        expect(q).toContain("archived:false");
      }
    });

    it("throws descriptive error when _cachedConfig is null and no explicit repo", async () => {
      clearCachedConfig();
      const octokit = makeMockOctokit(new Map([["GET /user", makeUserResponse()]]));
      const ds = new OctokitDataSource(octokit);
      await expect(ds.getOpenPRs()).rejects.toThrow(
        "No repository configuration available"
      );
      expect(octokit.request).not.toHaveBeenCalled();
    });

    it("rejects invalid repo format", async () => {
      const octokit = makeMockOctokit(new Map([["GET /user", makeUserResponse()]]));
      const ds = new OctokitDataSource(octokit);

      await expect(ds.getOpenPRs("invalid-repo-without-slash")).rejects.toThrow(
        "Invalid repo format"
      );
    });

    it("filters by status=draft", async () => {
      const draftPR = {
        id: 1,
        number: 1,
        title: "WIP",
        state: "open",
        draft: true,
        html_url: "https://github.com/owner/repo/pull/1",
        created_at: "2024-01-10T08:00:00Z",
        updated_at: "2024-01-12T14:30:00Z",
        user: { login: "alice", avatar_url: "" },
        repository_url: "https://api.github.com/repos/owner/repo",
        labels: [],
        assignees: [],
        pull_request: { merged_at: null },
      };
      const readyPR = { ...draftPR, id: 2, number: 2, draft: false, title: "Ready" };

      const responses = new Map<string, unknown>([
        ["GET /user", makeUserResponse()],
        ["GET /search/issues", makeSearchResponse([draftPR, readyPR])],
      ]);
      const octokit = makeMockOctokit(responses);
      const ds = new OctokitDataSource(octokit);
      const prs = await ds.getOpenPRs(undefined, "draft");

      expect(prs).toHaveLength(1);
      expect(prs[0].draft).toBe(true);
    });

    it("filters by status=approved", async () => {
      // Note: REST search doesn't return reviewDecision, so approved filter returns empty
      const responses = new Map<string, unknown>([
        ["GET /user", makeUserResponse()],
        ["GET /search/issues", makeSearchResponse([{
          id: 1, number: 1, title: "Approved", state: "open", draft: false,
          html_url: "https://github.com/owner/repo/pull/1",
          created_at: "2024-01-10T08:00:00Z", updated_at: "2024-01-12T14:30:00Z",
          user: { login: "alice", avatar_url: "" },
          repository_url: "https://api.github.com/repos/owner/repo",
          labels: [], assignees: [], pull_request: { merged_at: null },
        }])],
      ]);
      const octokit = makeMockOctokit(responses);
      const ds = new OctokitDataSource(octokit);
      // reviewDecision is null from REST search, so "approved" filter returns empty
      const prs = await ds.getOpenPRs(undefined, "approved");
      expect(prs).toHaveLength(0);
    });

    it("status=needs_review uses review-requested: qualifier and returns results", async () => {
      const prItem = {
        id: 1,
        number: 7,
        title: "Review me",
        state: "open",
        draft: false,
        html_url: "https://github.com/owner/repo/pull/7",
        created_at: "2024-01-10T08:00:00Z",
        updated_at: "2024-01-12T14:30:00Z",
        user: { login: "alice", avatar_url: "" },
        repository_url: "https://api.github.com/repos/owner/repo",
        labels: [],
        assignees: [],
        pull_request: { merged_at: null },
      };

      const responses = new Map<string, unknown>([
        ["GET /user", makeUserResponse()],
        ["GET /search/issues", makeSearchResponse([prItem])],
      ]);
      const octokit = makeMockOctokit(responses);
      const ds = new OctokitDataSource(octokit);
      const prs = await ds.getOpenPRs(undefined, "needs_review");

      // The search query must use review-requested: — not involves:
      expect(octokit.request).toHaveBeenCalledWith("GET /search/issues", expect.objectContaining({
        q: expect.stringContaining("review-requested:testuser"),
      }));
      expect(octokit.request).toHaveBeenCalledWith("GET /search/issues", expect.not.objectContaining({
        q: expect.stringContaining("involves:testuser"),
      }));

      // Results are returned as-is — no post-filter for needs_review
      expect(prs).toHaveLength(1);
      expect(prs[0].number).toBe(7);
      expect(prs[0].title).toBe("Review me");
    });

    it("status=failing returns empty (REST search lacks checkStatus data)", async () => {
      const prItem = {
        id: 1,
        number: 3,
        title: "Failing checks",
        state: "open",
        draft: false,
        html_url: "https://github.com/owner/repo/pull/3",
        created_at: "2024-01-10T08:00:00Z",
        updated_at: "2024-01-12T14:30:00Z",
        user: { login: "alice", avatar_url: "" },
        repository_url: "https://api.github.com/repos/owner/repo",
        labels: [],
        assignees: [],
        pull_request: { merged_at: null },
      };

      const responses = new Map<string, unknown>([
        ["GET /user", makeUserResponse()],
        ["GET /search/issues", makeSearchResponse([prItem])],
      ]);
      const octokit = makeMockOctokit(responses);
      const ds = new OctokitDataSource(octokit);
      // checkStatus is null from REST search, so "failing" post-filter returns empty
      const prs = await ds.getOpenPRs(undefined, "failing");
      expect(prs).toHaveLength(0);
    });
  });

  describe("getOpenIssues", () => {
    it("returns issues from search results (excludes PRs)", async () => {
      const issueItem = {
        id: 3,
        number: 15,
        title: "Bug report",
        state: "open",
        html_url: "https://github.com/owner/repo/issues/15",
        created_at: "2024-01-10T08:00:00Z",
        updated_at: "2024-01-12T14:30:00Z",
        user: { login: "carol", avatar_url: "" },
        repository_url: "https://api.github.com/repos/owner/repo",
        labels: [{ name: "bug", color: "d73a4a" }],
        assignees: [],
        // No pull_request field — it's an issue
      };
      const prItem = {
        ...issueItem,
        id: 4,
        number: 16,
        title: "A PR",
        pull_request: { merged_at: null },
      };

      const responses = new Map<string, unknown>([
        ["GET /user", makeUserResponse()],
        ["GET /search/issues", makeSearchResponse([issueItem, prItem])],
      ]);
      const octokit = makeMockOctokit(responses);
      const ds = new OctokitDataSource(octokit);
      const issues = await ds.getOpenIssues();

      expect(issues).toHaveLength(1);
      expect(issues[0].number).toBe(15);
      expect(issues[0].title).toBe("Bug report");
      expect(issues[0].labels).toEqual([{ name: "bug", color: "d73a4a" }]);
    });

    it("passes explicit repo to search query", async () => {
      const responses = new Map<string, unknown>([
        ["GET /user", makeUserResponse()],
        ["GET /search/issues", makeSearchResponse([])],
      ]);
      const octokit = makeMockOctokit(responses);
      const ds = new OctokitDataSource(octokit);
      await ds.getOpenIssues("testorg/testrepo");

      expect(octokit.request).toHaveBeenCalledWith("GET /search/issues", expect.objectContaining({
        q: expect.stringContaining("repo:testorg/testrepo"),
      }));
    });

    it("throws without calling GET /user when no config and no explicit repo", async () => {
      clearCachedConfig();
      const request = vi.fn();
      const ds = new OctokitDataSource({ request });
      await expect(ds.getOpenIssues()).rejects.toThrow("No repository configuration available");
      expect(request).not.toHaveBeenCalled();
    });
  });

  describe("getFailingActions", () => {
    it("returns in-progress and failed runs", async () => {
      const failedRun = makeRawRun({ id: 1, status: "completed", conclusion: "failure" });
      const inProgressRun = makeRawRun({ id: 2, status: "in_progress", conclusion: null });

      const requestMock = vi.fn()
        .mockImplementation(async (route: string, params?: Record<string, unknown>) => {
          if (route === "GET /repos/{owner}/{repo}/actions/runs") {
            const status = params?.status;
            if (status === "in_progress") {
              return { data: makeWorkflowRunsResponse([inProgressRun]), headers: {} };
            } else if (status === "failure") {
              return { data: makeWorkflowRunsResponse([failedRun]), headers: {} };
            }
          }
          return { data: { items: [], total_count: 0 }, headers: {} };
        });

      const ds = new OctokitDataSource({ request: requestMock });
      const runs = await ds.getFailingActions();

      expect(runs.length).toBe(2);
      const conclusions = runs.map((r) => r.conclusion);
      expect(conclusions).toContain("failure");
      expect(conclusions).toContain(null);
    });

    it("returns empty array when config has no repos and no explicit repo", async () => {
      setCachedConfig({ selectedRepos: [], trackedUsers: [], upstreamRepos: [], monitoredRepos: [], enableActions: true });
      const ds = new OctokitDataSource({ request: vi.fn() });
      const runs = await ds.getFailingActions();
      expect(runs).toEqual([]);
    });

    it("returns empty array when enableActions is false", async () => {
      setCachedConfig({
        selectedRepos: [{ owner: "owner", name: "repo", fullName: "owner/repo" }],
        trackedUsers: [],
        upstreamRepos: [],
        monitoredRepos: [],
        enableActions: false,
      });
      const requestMock = vi.fn();
      const ds = new OctokitDataSource({ request: requestMock });
      const runs = await ds.getFailingActions();
      expect(runs).toEqual([]);
      expect(requestMock).not.toHaveBeenCalled();
    });

    it("throws when no config and no explicit repo", async () => {
      clearCachedConfig();
      const requestMock = vi.fn();
      const ds = new OctokitDataSource({ request: requestMock });
      await expect(ds.getFailingActions()).rejects.toThrow("No repository configuration available");
      expect(requestMock).not.toHaveBeenCalled();
    });
  });

  describe("getPRDetails", () => {
    it("returns PR details for valid PR", async () => {
      const rawPR = makeRawPR({ number: 42, title: "Feature PR" });
      const responses = new Map([
        ["GET /repos/{owner}/{repo}/pulls/{pull_number}", rawPR],
      ]);
      const octokit = makeMockOctokit(responses);
      const ds = new OctokitDataSource(octokit);
      const pr = await ds.getPRDetails("owner/repo", 42);

      expect(pr).not.toBeNull();
      expect(pr!.number).toBe(42);
      expect(pr!.title).toBe("Feature PR");
      expect(pr!.headRef).toBe("feature-branch");
      expect(pr!.baseRef).toBe("main");
      expect(pr!.additions).toBe(50);
      expect(pr!.deletions).toBe(10);
      expect(pr!.changedFiles).toBe(3);
      expect(pr!.comments).toBe(3); // 2 issue + 1 review
      expect(pr!.enriched).toBe(true);
    });

    it("returns null for 404 response", async () => {
      const octokit = {
        request: vi.fn().mockRejectedValue(Object.assign(new Error("Not Found"), { status: 404 })),
      };
      const ds = new OctokitDataSource(octokit);
      const pr = await ds.getPRDetails("owner/repo", 9999);
      expect(pr).toBeNull();
    });

    it("throws for non-404 errors", async () => {
      const octokit = {
        request: vi.fn().mockRejectedValue(Object.assign(new Error("Server Error"), { status: 500 })),
      };
      const ds = new OctokitDataSource(octokit);
      await expect(ds.getPRDetails("owner/repo", 1)).rejects.toThrow("Server Error");
    });

    it("rejects invalid repo format", async () => {
      const ds = new OctokitDataSource({ request: vi.fn() });
      await expect(ds.getPRDetails("no-slash", 1)).rejects.toThrow("Invalid repo format");
    });
  });

  describe("getRateLimit", () => {
    it("returns parsed rate limit info", async () => {
      const resetEpoch = Math.floor(Date.now() / 1000) + 3600;
      const responses = new Map([["GET /rate_limit", makeRateLimitResponse(5000, 4200, resetEpoch)]]);
      const octokit = makeMockOctokit(responses);
      const ds = new OctokitDataSource(octokit);
      const rl = await ds.getRateLimit();

      expect(rl.limit).toBe(5000);
      expect(rl.remaining).toBe(4200);
      expect(rl.resetAt).toBeInstanceOf(Date);
      expect(rl.resetAt.getTime()).toBe(resetEpoch * 1000);
    });

    it("propagates API errors", async () => {
      const octokit = {
        request: vi.fn().mockRejectedValue(Object.assign(new Error("API rate limit exceeded"), { status: 429 })),
      };
      const ds = new OctokitDataSource(octokit);
      await expect(ds.getRateLimit()).rejects.toThrow("API rate limit exceeded");
    });
  });

  describe("getDashboardSummary", () => {
    it("returns failingRunCount=null in early return when no repos and enableActions is false", async () => {
      setCachedConfig({ selectedRepos: [], trackedUsers: [], upstreamRepos: [], monitoredRepos: [], enableActions: false });
      const octokit = makeMockOctokit(new Map([["GET /user", makeUserResponse()]]));
      const ds = new OctokitDataSource(octokit);
      const summary = await ds.getDashboardSummary("involves_me");

      expect(summary.failingRunCount).toBeNull();
      expect(summary.openPRCount).toBe(0);
    });

    it("constructs involves_me query with user login", async () => {
      const requestMock = vi.fn(async (route: string, _params?: Record<string, unknown>) => {
        if (route === "GET /user") return { data: { login: "testuser" }, headers: {} };
        if (route === "GET /search/issues") return { data: { items: [], total_count: 0 }, headers: {} };
        if (route === "GET /repos/{owner}/{repo}/actions/runs") return { data: { workflow_runs: [], total_count: 0 }, headers: {} };
        throw new Error(`Unexpected: ${route}`);
      });

      const ds = new OctokitDataSource({ request: requestMock });
      await ds.getDashboardSummary("involves_me");

      const searchCalls = requestMock.mock.calls.filter(
        ([route]) => route === "GET /search/issues"
      );
      const [prs, issues, review] = searchCalls.map(([, params]) => params?.q);
      expect(prs).toMatch(/^is:pr\+.*\+involves:testuser\+/);
      expect(issues).toMatch(/^is:issue\+.*\+involves:testuser\+/);
      expect(review).toMatch(/^is:pr\+.*\+review-requested:testuser\+/);
      expect(review).not.toContain("involves:");
    });

    it("constructs all-scope query without involves filter", async () => {
      const requestMock = vi.fn(async (route: string, _params?: Record<string, unknown>) => {
        if (route === "GET /user") return { data: { login: "testuser" }, headers: {} };
        if (route === "GET /search/issues") return { data: { items: [], total_count: 0 }, headers: {} };
        if (route === "GET /repos/{owner}/{repo}/actions/runs") return { data: { workflow_runs: [], total_count: 0 }, headers: {} };
        throw new Error(`Unexpected: ${route}`);
      });

      const ds = new OctokitDataSource({ request: requestMock });
      await ds.getDashboardSummary("all");

      const searchCalls = requestMock.mock.calls.filter(
        ([route]) => route === "GET /search/issues"
      );
      expect(searchCalls).toHaveLength(3);
      for (const [, params] of searchCalls) expect(params?.q).not.toContain("involves:");
    });

    it("returns failingRunCount=null and skips actions API when enableActions is false", async () => {
      setCachedConfig({
        selectedRepos: [{ owner: "owner", name: "repo", fullName: "owner/repo" }],
        trackedUsers: [],
        upstreamRepos: [],
        monitoredRepos: [],
        enableActions: false,
      });
      const requestMock = vi.fn(async (route: string, _params?: Record<string, unknown>) => {
        if (route === "GET /user") return { data: { login: "testuser" }, headers: {} };
        if (route === "GET /search/issues") return { data: { items: [], total_count: 0 }, headers: {} };
        throw new Error(`Unexpected: ${route}`);
      });

      const ds = new OctokitDataSource({ request: requestMock });
      const summary = await ds.getDashboardSummary("involves_me");

      expect(summary.failingRunCount).toBeNull();
      const actionsCalls = requestMock.mock.calls.filter(
        ([route]) => route === "GET /repos/{owner}/{repo}/actions/runs"
      );
      expect(actionsCalls).toHaveLength(0);
    });
  });

  describe("API and config failures", () => {
    const RUNS_ROUTE = "GET /repos/{owner}/{repo}/actions/runs";
    function setRepos(count: number) {
      setCachedConfig({
        selectedRepos: Array.from({ length: count }, (_, i) => ({
          owner: "owner", name: `repo${i}`, fullName: `owner/repo${i}`,
        })),
        trackedUsers: [],
        upstreamRepos: [],
        monitoredRepos: [],
        enableActions: true,
      });
    }

    // Succeeds with one result per request, except where `fail` returns an error.
    function makeDs(fail: (route: string, params: Record<string, unknown>) => unknown) {
      const request = vi.fn(async (route: string, params: Record<string, unknown> = {}) => {
        if (route === "GET /user") return { data: makeUserResponse(), headers: {} };
        const error = fail(route, params);
        if (error) throw error;
        const data = route === RUNS_ROUTE
          ? makeWorkflowRunsResponse([makeRawRun()])
          : makeSearchResponse([], 1);
        return { data, headers: {} };
      });
      return new OctokitDataSource({ request });
    }

    let errorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    });

    it.each([
      ["getOpenPRs", (ds: OctokitDataSource) => ds.getOpenPRs(undefined, "all", vi.fn())],
      ["getOpenIssues", (ds: OctokitDataSource) => ds.getOpenIssues(undefined, vi.fn())],
      ["getDashboardSummary", (ds: OctokitDataSource) => ds.getDashboardSummary("involves_me", vi.fn())],
    ])("%s rejects a token GitHub does not accept", async (_name, call) => {
      const request = vi.fn().mockRejectedValue(Object.assign(new Error("Bad credentials"), { status: 401 }));
      await expect(call(new OctokitDataSource({ request }))).rejects.toThrow("Bad credentials");
      expect(request).toHaveBeenCalledExactlyOnceWith("GET /user");
    });

    it.each(["getOpenPRs", "getOpenIssues"] as const)("%s rejects when only one batch fails", async (method) => {
      setRepos(21);
      const ds = makeDs((_route, params) => String(params.q).includes("repo:owner/repo20") && new Error("Bad Gateway"));
      await expect(ds[method]()).rejects.toThrow(
        "1 of 2 GitHub API requests failed: owner/repo20: Bad Gateway"
      );
    });

    it("getFailingActions rejects when only one request fails", async () => {
      setRepos(2);
      const ds = makeDs((_route, params) =>
        params.repo === "repo1" && params.status === "failure" && new Error("Bad Gateway"));
      await expect(ds.getFailingActions()).rejects.toThrow(
        "1 of 4 GitHub API requests failed: owner/repo1 (failure): Bad Gateway"
      );
    });

    it.each([
      ["open PRs", "is:pr+is:open+archived:false+involves:"],
      ["open issues", "is:issue"],
      ["needs review", "review-requested:"],
    ])("getDashboardSummary rejects when only the %s count fails", async (label, qualifier) => {
      const ds = makeDs((_route, params) => String(params.q).includes(qualifier) && new Error("Bad Gateway"));
      await expect(ds.getDashboardSummary("involves_me")).rejects.toThrow(
        `1 of 3 GitHub API requests failed: ${label}: Bad Gateway`
      );
    });

    it("getDashboardSummary rejects when only one repo's failing-run count fails", async () => {
      setRepos(2);
      const ds = makeDs((_route, params) => params.repo === "repo1" && new Error("Bad Gateway"));
      await expect(ds.getDashboardSummary("involves_me")).rejects.toThrow(
        "1 of 2 GitHub API requests failed: owner/repo1: Bad Gateway"
      );
    });

    it("getDashboardSummary rejects without calling GET /user when configuration is missing", async () => {
      clearCachedConfig();
      const request = vi.fn();
      const ds = new OctokitDataSource({ request });
      await expect(ds.getDashboardSummary("involves_me")).rejects.toThrow(
        "No repository configuration available"
      );
      expect(request).not.toHaveBeenCalled();
    });

    // 200 repositories with long names need two search URLs per count.
    const setManyRepos = () => setCachedConfig({
      selectedRepos: Array.from({ length: 200 }, (_, i) => {
        const name = `a-rather-long-repository-name-${i}`;
        return { owner: "owner", name, fullName: `owner/${name}` };
      }),
      trackedUsers: [], upstreamRepos: [], monitoredRepos: [], enableActions: true,
    });

    it("getDashboardSummary splits searches that are too long for one URL and adds up the counts", async () => {
      setManyRepos();
      const queries: string[] = [];
      const request = vi.fn(async (route: string, params: Record<string, unknown> = {}) => {
        if (route === "GET /user") return { data: makeUserResponse(), headers: {} };
        if (route === RUNS_ROUTE) return { data: { total_count: params.status === "failure" ? 1 : 0 }, headers: {} };
        const q = String(params.q);
        queries.push(q);
        // A different total for each kind of search, so that no count can stand in for another.
        const total = q.startsWith("is:issue") ? 5 : q.includes("review-requested:") ? 7 : 3;
        return { data: makeSearchResponse([], total), headers: {} };
      });
      await expect(new OctokitDataSource({ request }).getDashboardSummary("involves_me")).resolves.toMatchObject({
        openPRCount: 6, openIssueCount: 10, needsReviewCount: 14, failingRunCount: 200,
      });
      expect(queries).toHaveLength(6);
      for (const q of queries) expect(encodeURIComponent(q).length).toBeLessThan(6500);
      const issueRepos = queries.filter((q) => q.startsWith("is:issue")).flatMap((q) => q.match(/repo:\S+?(?=\+|$)/g));
      expect(issueRepos).toHaveLength(200);
      expect(new Set(issueRepos).size).toBe(200);
    });

    it.each([
      ["cut off", '{"total_count": 3, "items": ['],
      ["empty", ""],
      ["binary", new ArrayBuffer(8)],
      ["JSON without the expected fields", { message: "blocked" }],
    ])("rejects a successful response that is %s", async (_name, data) => {
      const request = vi.fn(async (route: string) => ({ data: route === "GET /user" ? makeUserResponse() : data, headers: {} }));
      const ds = new OctokitDataSource({ request });
      const unexpected = "Unexpected response from GitHub";
      await expect(ds.getOpenPRs()).rejects.toThrow(unexpected);
      await expect(ds.getOpenIssues()).rejects.toThrow(unexpected);
      await expect(ds.getFailingActions()).rejects.toThrow(unexpected);
      await expect(ds.getDashboardSummary("involves_me")).rejects.toThrow(unexpected);
      await expect(ds.getPRDetails("owner/repo", 1)).rejects.toThrow(unexpected);
      await expect(ds.getRateLimit()).rejects.toThrow(unexpected);
    });

    it.each([["empty", ""], ["JSON without a login", {}], ["an empty login", { login: "" }]])("rejects and searches nothing when GET /user is %s", async (_name, user) => {
      const request = vi.fn(async (_route: string) => ({ data: user, headers: {} }));
      const ds = new OctokitDataSource({ request });
      const unexpected = "Unexpected response from GitHub";
      await expect(ds.getOpenPRs()).rejects.toThrow(unexpected);
      await expect(ds.getOpenIssues()).rejects.toThrow(unexpected);
      await expect(ds.getDashboardSummary("involves_me")).rejects.toThrow(unexpected);
      expect(new Set(request.mock.calls.map(([route]) => route))).toEqual(new Set(["GET /user"]));
    });

    it.each(["GET /search/issues", RUNS_ROUTE])("getDashboardSummary rejects when only the response of %s is broken", async (broken) => {
      const request = vi.fn(async (route: string) => ({
        data: route === "GET /user" ? makeUserResponse() : route === broken ? "" : makeSearchResponse([], 1), headers: {},
      }));
      await expect(new OctokitDataSource({ request }).getDashboardSummary("involves_me", vi.fn()))
        .rejects.toThrow("Unexpected response from GitHub");
    });

    describe("unreadable repositories", () => {
      const httpError = (status: number, message: string, headers: Record<string, string> = {}) =>
        Object.assign(new Error(message), { status, response: { headers } });
      const SEARCH_422 = httpError(422,
        'Validation Failed: {"message":"The listed users and repositories cannot be searched either because..."}');
      const UNREADABLE: [string, Error][] = [
        ["404", httpError(404, "Not Found")],
        ["403 without access", httpError(403, "Resource not accessible by personal access token", { "x-ratelimit-remaining": "4999" })],
        ["451", httpError(451, "Repository access blocked")],
      ];
      const FATAL: [string, Error][] = [
        ["401", httpError(401, "Bad credentials")],
        ["429", httpError(429, "Too Many Requests")],
        ["502", httpError(502, "Bad Gateway")],
        ["403 primary rate limit", httpError(403, "Forbidden", { "x-ratelimit-remaining": "0" })],
        ["403 secondary rate limit", httpError(403, "You have exceeded a secondary rate limit")],
        ["403 with retry-after", httpError(403, "Forbidden", { "retry-after": "60" })],
        ["network error", new TypeError("fetch failed")],
      ];

      it.each(UNREADABLE)("getFailingActions answers for 39 of 40 repos and names the one with %s", async (_name, error) => {
        setRepos(40);
        const onUnreadable = vi.fn();
        const runs = await makeDs((_route, params) => params.repo === "repo7" && error)
          .getFailingActions(undefined, onUnreadable);
        expect(new Set(runs.map((r) => r.repoFullName)).size).toBe(39);
        expect(onUnreadable).toHaveBeenCalledExactlyOnceWith(["owner/repo7"]);
        expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(
          new RegExp(`^\\[mcp\\] getFailingActions error for owner/repo7.*: ${error.message}$`)
        ));
      });

      it.each(UNREADABLE)("getDashboardSummary counts 39 of 40 repos and names the one with %s", async (_name, error) => {
        setRepos(40);
        const onUnreadable = vi.fn();
        const summary = await makeDs((_route, params) => params.repo === "repo7" && error)
          .getDashboardSummary("involves_me", onUnreadable);
        expect(summary.failingRunCount).toBe(39);
        expect(onUnreadable).toHaveBeenCalledExactlyOnceWith(["owner/repo7"]);
      });

      it.each(FATAL)("still rejects when one repo fails with %s", async (_name, error) => {
        setRepos(2);
        const onUnreadable = vi.fn();
        const ds = makeDs((_route, params) => params.repo === "repo1" && error);
        await expect(ds.getFailingActions(undefined, onUnreadable)).rejects.toThrow(error.message);
        await expect(ds.getDashboardSummary("involves_me", onUnreadable)).rejects.toThrow(error.message);
        expect(onUnreadable).not.toHaveBeenCalled();
      });

      it("rejects when an unreadable repo is mixed with an outage", async () => {
        setRepos(3);
        const onUnreadable = vi.fn();
        const ds = makeDs((_route, params) =>
          (params.repo === "repo0" && httpError(404, "Not Found")) ||
          (params.repo === "repo1" && httpError(502, "Bad Gateway")));
        await expect(ds.getFailingActions(undefined, onUnreadable)).rejects.toThrow("4 of 6 GitHub API requests failed");
        expect(onUnreadable).not.toHaveBeenCalled();
      });

      it("names a fatal failure before unreadable repos in the error", async () => {
        setRepos(3);
        const ds = makeDs((_route, params) => params.repo === "repo2"
          ? httpError(403, "You have exceeded a secondary rate limit")
          : httpError(404, "Not Found"));
        await expect(ds.getFailingActions(undefined, vi.fn())).rejects.toThrow(
          /^6 of 6 GitHub API requests failed: owner\/repo2 \(in_progress\): You have exceeded a secondary rate limit; /
        );
      });

      it("getFailingActions rejects when no repo could be read", async () => {
        setRepos(2);
        const onUnreadable = vi.fn();
        await expect(makeDs(() => httpError(404, "Not Found")).getFailingActions(undefined, onUnreadable))
          .rejects.toThrow("4 of 4 GitHub API requests failed");
        expect(onUnreadable).not.toHaveBeenCalled();
      });

      it("getDashboardSummary keeps the search counts when no repo's runs could be read", async () => {
        setRepos(2);
        const onUnreadable = vi.fn();
        const summary = await makeDs((route) => route === RUNS_ROUTE && httpError(403, "Resource not accessible"))
          .getDashboardSummary("involves_me", onUnreadable);
        expect(summary).toMatchObject({ openPRCount: 1, openIssueCount: 1, failingRunCount: null });
        expect(onUnreadable).toHaveBeenCalledExactlyOnceWith(["owner/repo0", "owner/repo1"]);
        expect(errorSpy).toHaveBeenCalledWith("[mcp] getDashboardSummary error for owner/repo0: Resource not accessible");
      });

      it.each(["getOpenPRs", "getOpenIssues"] as const)("%s answers without a batch GitHub cannot search", async (method) => {
        setRepos(21);
        const onUnreadable = vi.fn();
        const item = {
          id: 1, number: 7, title: "Readable", state: "open", html_url: "https://github.com/owner/repo0/issues/7",
          created_at: "2024-01-10T08:00:00Z", updated_at: "2024-01-10T08:00:00Z", user: null,
          repository_url: "https://api.github.com/repos/owner/repo0", labels: [], assignees: [],
          ...(method === "getOpenPRs" ? { pull_request: { merged_at: null } } : {}),
        };
        const request = vi.fn(async (route: string, params: Record<string, unknown> = {}) => {
          if (route === "GET /user") return { data: makeUserResponse(), headers: {} };
          if (String(params.q).includes("repo:owner/repo20")) throw SEARCH_422;
          return { data: makeSearchResponse([item]), headers: {} };
        });
        const ds = new OctokitDataSource({ request });
        const results = await (method === "getOpenPRs"
          ? ds.getOpenPRs(undefined, "all", onUnreadable)
          : ds.getOpenIssues(undefined, onUnreadable));
        expect(results.map((r) => [r.repoFullName, r.number])).toEqual([["owner/repo0", 7]]);
        expect(onUnreadable).toHaveBeenCalledExactlyOnceWith(["owner/repo20"]);
      });

      it("getDashboardSummary names a repo once when both its search and its runs are unreadable", async () => {
        setManyRepos();
        const onUnreadable = vi.fn();
        const last = "a-rather-long-repository-name-199";
        const summary = await makeDs((_route, params) =>
          (String(params.q).includes(last) && SEARCH_422) || (params.repo === last && httpError(404, "Not Found")))
          .getDashboardSummary("involves_me", onUnreadable);
        expect(summary).toMatchObject({ openPRCount: 1, openIssueCount: 1, needsReviewCount: 1, failingRunCount: 199 });
        expect(onUnreadable).toHaveBeenCalledOnce();
        const names = onUnreadable.mock.calls[0][0] as string[];
        expect(names.filter((name) => name === `owner/${last}`)).toHaveLength(1);
        // Shares the refused search with the last repo, and its runs are readable.
        expect(names).toContain("owner/a-rather-long-repository-name-198");
        expect(new Set(names).size).toBe(names.length);
      });

      it("getDashboardSummary rejects when GitHub refuses every search for one of the counts", async () => {
        const onUnreadable = vi.fn();
        const ds = makeDs((_route, params) => String(params.q).startsWith("is:issue") && SEARCH_422);
        await expect(ds.getDashboardSummary("involves_me", onUnreadable)).rejects.toThrow("could not search any tracked repository for open issues");
        expect(onUnreadable).not.toHaveBeenCalled();
      });

      it("getDashboardSummary names a rate limit even when another search is refused", async () => {
        const ds = makeDs((_route, params) => String(params.q).startsWith("is:issue")
          ? httpError(429, "API rate limit exceeded")
          : SEARCH_422);
        await expect(ds.getDashboardSummary("involves_me", vi.fn()))
          .rejects.toThrow("3 of 3 GitHub API requests failed: open issues: API rate limit exceeded; ");
      });

      it("getOpenPRs rejects on any other 422", async () => {
        setRepos(21);
        const ds = makeDs((_route, params) =>
          String(params.q).includes("repo:owner/repo20") && httpError(422, "Validation Failed: query is too long"));
        await expect(ds.getOpenPRs(undefined, "all", vi.fn())).rejects.toThrow("query is too long");
      });

      it("rejects when the caller did not opt in to a partial answer", async () => {
        setRepos(2);
        const ds = makeDs((_route, params) => params.repo === "repo1" && httpError(404, "Not Found"));
        await expect(ds.getFailingActions()).rejects.toThrow("2 of 4 GitHub API requests failed");
        await expect(ds.getDashboardSummary("involves_me")).rejects.toThrow("1 of 2 GitHub API requests failed");

        const noRuns = makeDs((route) => route === RUNS_ROUTE && httpError(403, "Resource not accessible"));
        await expect(noRuns.getDashboardSummary("involves_me")).rejects.toThrow("2 of 2 GitHub API requests failed");
      });
    });

    it("caps the number of failures listed in the error message and logs all to stderr", async () => {
      setRepos(5);
      await expect(makeDs(() => new Error("Bad Gateway")).getFailingActions()).rejects.toThrow(
        /^10 of 10 GitHub API requests failed: (?:[^;]+; ){2}[^;]+ \(and 7 more\)$/
      );
      expect(errorSpy).toHaveBeenCalledTimes(10);
    });

    it("formats non-Error rejection reasons via String()", async () => {
      const promise = makeDs(() => "raw failure string").getOpenPRs();
      await expect(promise).rejects.toThrow("1 of 1 GitHub API requests failed: owner/repo: raw failure string");
    });

    it("truncates large batch labels in the error message", async () => {
      setRepos(20);
      const promise = makeDs(() => new Error("Bad Gateway")).getOpenPRs();
      await expect(promise).rejects.toThrow(
        "1 of 1 GitHub API requests failed: owner/repo0, owner/repo1, owner/repo2 (+17 more): Bad Gateway"
      );
    });

    it("does not call GET /user when selectedRepos is empty", async () => {
      setRepos(0);
      const request = vi.fn().mockRejectedValue(new Error("should not be called"));
      const ds = new OctokitDataSource({ request });
      await expect(ds.getDashboardSummary("involves_me")).resolves.toEqual({
        openPRCount: 0, openIssueCount: 0, failingRunCount: 0, needsReviewCount: 0, approvedUnmergedCount: 0,
      });
      await expect(ds.getOpenPRs()).resolves.toEqual([]);
      await expect(ds.getOpenIssues()).resolves.toEqual([]);
      expect(request).not.toHaveBeenCalled();
    });
  });

  describe("getConfig", () => {
    it("returns the cached config", async () => {
      const config = {
        selectedRepos: [{ owner: "owner", name: "repo", fullName: "owner/repo" }],
        trackedUsers: [],
        upstreamRepos: [],
        monitoredRepos: [],
        enableActions: true,
      };
      setCachedConfig(config);
      const ds = new OctokitDataSource({ request: vi.fn() });
      const result = await ds.getConfig();
      expect(result).toEqual(config);
    });

    it("returns null when no config is set", async () => {
      clearCachedConfig();
      const ds = new OctokitDataSource({ request: vi.fn() });
      const result = await ds.getConfig();
      expect(result).toBeNull();
    });
  });
});

// ── WebSocketDataSource tests ──────────────────────────────────────────────────

describe("WebSocketDataSource", () => {
  beforeEach(() => {
    _mockIsConnected = true;
    _mockSendRequest = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    _mockIsConnected = false;
  });

  describe("getRateLimit", () => {
    it("unwraps nested { core: { limit, remaining, resetAt } } shape", async () => {
      const resetAt = new Date("2024-01-12T15:00:00Z").toISOString();
      _mockSendRequest = vi.fn().mockResolvedValue({
        core: { limit: 5000, remaining: 3200, resetAt },
        graphql: { limit: 1000, remaining: 950, resetAt },
      });

      const ds = new WebSocketDataSource();
      const rl = await ds.getRateLimit();

      expect(rl.limit).toBe(5000);
      expect(rl.remaining).toBe(3200);
      expect(rl.resetAt).toBeInstanceOf(Date);
      expect(rl.resetAt.toISOString()).toBe(resetAt);
    });

    it("falls back to flat { limit, remaining, resetAt } shape when core is absent", async () => {
      const resetAt = new Date("2024-01-12T16:00:00Z").toISOString();
      _mockSendRequest = vi.fn().mockResolvedValue({
        limit: 5000,
        remaining: 4800,
        resetAt,
      });

      const ds = new WebSocketDataSource();
      const rl = await ds.getRateLimit();

      expect(rl.limit).toBe(5000);
      expect(rl.remaining).toBe(4800);
      expect(rl.resetAt).toBeInstanceOf(Date);
      expect(rl.resetAt.toISOString()).toBe(resetAt);
    });

    it.each([
      ["{ core: null, graphql: {...} }", { core: null, graphql: { limit: 5000, remaining: 4900, resetAt: "2024-01-12T16:00:00Z" } }],
      ["null payload", null],
      ["empty object", {}],
      ["non-numeric limit", { core: { limit: "5000", remaining: 4900, resetAt: "2024-01-12T16:00:00Z" } }],
      ["NaN remaining", { core: { limit: 5000, remaining: Number.NaN, resetAt: "2024-01-12T16:00:00Z" } }],
      ["non-string resetAt", { core: { limit: 5000, remaining: 4900, resetAt: 1705075200 } }],
    ])("rejects on malformed relay payload: %s", async (_label, payload) => {
      _mockSendRequest = vi.fn().mockResolvedValue(payload);
      const ds = new WebSocketDataSource();
      await expect(ds.getRateLimit()).rejects.toThrow("Core rate limit data not available from relay");
    });

    it("rejects when relay returns an invalid resetAt timestamp", async () => {
      _mockSendRequest = vi.fn().mockResolvedValue({
        core: { limit: 5000, remaining: 4900, resetAt: "not-a-date" },
      });

      const ds = new WebSocketDataSource();
      await expect(ds.getRateLimit()).rejects.toThrow("Invalid rate limit resetAt timestamp from relay");
    });
  });
});

// ── CompositeDataSource tests ──────────────────────────────────────────────────

describe("CompositeDataSource", () => {
  beforeEach(() => {
    _mockIsConnected = false;
    _mockSendRequest = vi.fn();
    setCachedConfig({
      selectedRepos: [{ owner: "owner", name: "repo", fullName: "owner/repo" }],
      trackedUsers: [],
      upstreamRepos: [],
      monitoredRepos: [],
      enableActions: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    _mockIsConnected = false;
  });

  function makeOctokitDs(overrides: Partial<DataSource> = {}): DataSource {
    return {
      getDashboardSummary: vi.fn().mockResolvedValue({
        openPRCount: 1, openIssueCount: 1, failingRunCount: 0, needsReviewCount: 0, approvedUnmergedCount: 0,
      }),
      getOpenPRs: vi.fn().mockResolvedValue([]),
      getOpenIssues: vi.fn().mockResolvedValue([]),
      getFailingActions: vi.fn().mockResolvedValue([]),
      getPRDetails: vi.fn().mockResolvedValue(null),
      getRateLimit: vi.fn().mockResolvedValue({ limit: 5000, remaining: 5000, resetAt: new Date() }),
      getConfig: vi.fn().mockResolvedValue(null),
      getRepos: vi.fn().mockResolvedValue([]),
      ...overrides,
    };
  }

  it("uses Octokit when relay is disconnected", async () => {
    _mockIsConnected = false;
    const octokitDs = makeOctokitDs();
    const wsDs = new WebSocketDataSource();
    const composite = new CompositeDataSource(wsDs, octokitDs);

    const result = await composite.getOpenPRs();
    expect(octokitDs.getOpenPRs).toHaveBeenCalled();
    expect(result).toEqual([]);
  });

  it("uses relay when connected and relay succeeds", async () => {
    _mockIsConnected = true;
    _mockSendRequest = vi.fn().mockResolvedValue([{ id: 999, number: 1, title: "Relay PR" }]);

    const octokitDs = makeOctokitDs();
    const wsDs = new WebSocketDataSource();
    const composite = new CompositeDataSource(wsDs, octokitDs);

    const result = await composite.getOpenPRs();
    expect(_mockSendRequest).toHaveBeenCalled();
    expect(octokitDs.getOpenPRs).not.toHaveBeenCalled();
    expect(result).toHaveLength(1);
    expect((result[0] as { id: number }).id).toBe(999);
  });

  it("falls back to Octokit when relay is connected but request fails", async () => {
    _mockIsConnected = true;
    _mockSendRequest = vi.fn().mockRejectedValue(new Error("relay timeout"));

    const fallbackPRs = [{ id: 1, number: 1, title: "Octokit PR" }];
    const octokitDs = makeOctokitDs({
      getOpenPRs: vi.fn().mockResolvedValue(fallbackPRs),
    });
    const wsDs = new WebSocketDataSource();
    const composite = new CompositeDataSource(wsDs, octokitDs);

    const result = await composite.getOpenPRs();
    expect(_mockSendRequest).toHaveBeenCalled();
    expect(octokitDs.getOpenPRs).toHaveBeenCalled();
    expect(result).toEqual(fallbackPRs);
  });

  it("falls back to Octokit for getDashboardSummary when relay fails", async () => {
    _mockIsConnected = true;
    _mockSendRequest = vi.fn().mockRejectedValue(new Error("relay down"));

    const expectedSummary = {
      openPRCount: 5, openIssueCount: 3, failingRunCount: 1, needsReviewCount: 2, approvedUnmergedCount: 0,
    };
    const octokitDs = makeOctokitDs({
      getDashboardSummary: vi.fn().mockResolvedValue(expectedSummary),
    });
    const wsDs = new WebSocketDataSource();
    const composite = new CompositeDataSource(wsDs, octokitDs);

    const result = await composite.getDashboardSummary("involves_me");
    expect(result).toEqual(expectedSummary);
    expect(octokitDs.getDashboardSummary).toHaveBeenCalled();
  });

  it("falls back to Octokit for getRateLimit when relay returns { core: null }", async () => {
    _mockIsConnected = true;
    const resetAt = new Date("2024-01-12T17:00:00Z");
    _mockSendRequest = vi.fn().mockResolvedValue({
      core: null,
      graphql: { limit: 5000, remaining: 4900, resetAt: resetAt.toISOString() },
    });

    const expected = { limit: 5000, remaining: 4321, resetAt };
    const octokitDs = makeOctokitDs({
      getRateLimit: vi.fn().mockResolvedValue(expected),
    });
    const wsDs = new WebSocketDataSource();
    const composite = new CompositeDataSource(wsDs, octokitDs);

    const result = await composite.getRateLimit();
    expect(result).toEqual(expected);
    expect(octokitDs.getRateLimit).toHaveBeenCalled();
  });

  it("passes onUnreadable to the Octokit fallback", async () => {
    const octokitDs = makeOctokitDs();
    const composite = new CompositeDataSource(new WebSocketDataSource(), octokitDs);
    const onUnreadable = vi.fn();

    await composite.getDashboardSummary("all", onUnreadable);
    await composite.getOpenPRs("o/r", "draft", onUnreadable);
    await composite.getOpenIssues("o/r", onUnreadable);
    await composite.getFailingActions("o/r", onUnreadable);

    expect(octokitDs.getDashboardSummary).toHaveBeenCalledWith("all", onUnreadable);
    expect(octokitDs.getOpenPRs).toHaveBeenCalledWith("o/r", "draft", onUnreadable);
    expect(octokitDs.getOpenIssues).toHaveBeenCalledWith("o/r", onUnreadable);
    expect(octokitDs.getFailingActions).toHaveBeenCalledWith("o/r", onUnreadable);
  });

  it("throws when both relay fails and Octokit throws", async () => {
    _mockIsConnected = true;
    _mockSendRequest = vi.fn().mockRejectedValue(new Error("relay down"));

    const octokitDs = makeOctokitDs({
      getOpenPRs: vi.fn().mockRejectedValue(new Error("No GITHUB_TOKEN")),
    });
    const wsDs = new WebSocketDataSource();
    const composite = new CompositeDataSource(wsDs, octokitDs);

    await expect(composite.getOpenPRs()).rejects.toThrow("No GITHUB_TOKEN");
  });

  it("uses Octokit directly for all methods when relay is disconnected", async () => {
    _mockIsConnected = false;

    const octokitDs = makeOctokitDs();
    const wsDs = new WebSocketDataSource();
    const composite = new CompositeDataSource(wsDs, octokitDs);

    await composite.getOpenIssues();
    await composite.getFailingActions();
    await composite.getRateLimit();

    expect(octokitDs.getOpenIssues).toHaveBeenCalled();
    expect(octokitDs.getFailingActions).toHaveBeenCalled();
    expect(octokitDs.getRateLimit).toHaveBeenCalled();
    expect(_mockSendRequest).not.toHaveBeenCalled();
  });

  it("WebSocketDataSource.getFailingActions returns empty array for disabled sentinel", async () => {
    _mockIsConnected = true;
    _mockSendRequest = vi.fn().mockResolvedValue({ disabled: true, message: "Actions monitoring is disabled" });

    const wsDs = new WebSocketDataSource();
    const result = await wsDs.getFailingActions();
    expect(result).toEqual([]);
  });
});
