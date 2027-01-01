import { expect, test, type Page } from "@playwright/test";

const RESET_AT = new Date(Date.now() + 3600_000).toISOString();

/** The moment the fixture timestamps are written against. */
const FIXTURE_NOW = Date.parse("2026-04-03T12:05:00Z");

/** Moves a fixture timestamp so its age at capture time matches its age at FIXTURE_NOW. */
function fromCapture(iso: string): string {
  return new Date(Date.now() - (FIXTURE_NOW - Date.parse(iso))).toISOString();
}

const AVATAR_COLORS = ["#7c3aed", "#0891b2", "#db2777", "#ca8a04", "#059669"];

const STATUS_COMPONENTS = ["Actions", "API Requests", "Git Operations", "Issues", "Pull Requests"];

/** Mocks shared by every capture: an all-clear GitHub status and placeholder avatars instead of real people's photos. */
async function mockPageChrome(page: Page): Promise<void> {
  await page.route("https://www.githubstatus.com/**", (route) =>
    route.fulfill({
      status: 200,
      json: {
        components: STATUS_COMPONENTS.map((name) => ({ id: name, name, status: "operational" })),
        incidents: [],
      },
    })
  );
  await page.route("https://avatars.githubusercontent.com/**", (route) => {
    const id = Number(/\/(\d+)/.exec(new URL(route.request().url()).pathname)?.[1] ?? 0);
    const color = AVATAR_COLORS[id % AVATAR_COLORS.length];
    return route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" fill="${color}"/><circle cx="20" cy="15" r="7" fill="#fff"/><path d="M6 40a14 14 0 0 1 28 0z" fill="#fff"/></svg>`,
    });
  });
}

/** Resolves once the full refresh (including CI status and size enrichment) has landed. */
async function waitForRefresh(page: Page): Promise<void> {
  await expect(page.getByText(/^Updated \d+s ago$/)).toBeVisible({ timeout: 20_000 });
}

async function capture(page: Page, path: string): Promise<void> {
  await waitForRefresh(page);
  // Park the pointer where nothing reacts to hover, and finish CSS transitions.
  await page.mouse.move(0, 0);
  await page.screenshot({ path, animations: "disabled" });
}

// ── Synthetic data ────────────────────────────────────────────────────────────

// GraphQL node IDs are base64-encoded strings like "PR_kgDOBsomeId"
const lightPRNodes = [
  {
    id: "PR_kgDOBcAcmeCorp001",
    databaseId: 100001,
    number: 247,
    title: "feat: migrate authentication to passkey support",
    state: "OPEN",
    isDraft: false,
    url: "https://github.com/acme-corp/web-platform/pull/247",
    createdAt: fromCapture("2026-03-28T09:15:00Z"),
    updatedAt: fromCapture("2026-04-03T10:30:00Z"),
    author: { login: "jdoe", avatarUrl: "https://avatars.githubusercontent.com/u/12345?v=4" },
    repository: { nameWithOwner: "acme-corp/web-platform", stargazerCount: 1842 },
    headRefName: "feat/passkey-auth",
    baseRefName: "main",
    reviewDecision: "APPROVED",
    labels: { nodes: [{ name: "feature", color: "0075ca" }, { name: "security", color: "e4e669" }] },
  },
  {
    id: "PR_kgDOBcAcmeCorp002",
    databaseId: 100002,
    number: 312,
    title: "fix: resolve N+1 query in user profile endpoint",
    state: "OPEN",
    isDraft: false,
    url: "https://github.com/acme-corp/api-gateway/pull/312",
    createdAt: fromCapture("2026-04-01T08:20:00Z"),
    updatedAt: fromCapture("2026-04-03T08:45:00Z"),
    author: { login: "msmith", avatarUrl: "https://avatars.githubusercontent.com/u/67890?v=4" },
    repository: { nameWithOwner: "acme-corp/api-gateway", stargazerCount: 573 },
    headRefName: "fix/n-plus-one-profile",
    baseRefName: "main",
    reviewDecision: "CHANGES_REQUESTED",
    labels: { nodes: [{ name: "bug", color: "d73a4a" }, { name: "performance", color: "fef2c0" }] },
  },
  {
    id: "PR_kgDOBcAcmeCorp003",
    databaseId: 100003,
    number: 89,
    title: "chore: update design token naming to match Figma variables",
    state: "OPEN",
    isDraft: true,
    url: "https://github.com/acme-corp/design-system/pull/89",
    createdAt: fromCapture("2026-04-02T11:00:00Z"),
    updatedAt: fromCapture("2026-04-03T09:00:00Z"),
    author: { login: "jdoe", avatarUrl: "https://avatars.githubusercontent.com/u/12345?v=4" },
    repository: { nameWithOwner: "acme-corp/design-system", stargazerCount: 228 },
    headRefName: "chore/design-token-rename",
    baseRefName: "main",
    reviewDecision: "REVIEW_REQUIRED",
    labels: { nodes: [{ name: "design", color: "bfd4f2" }] },
  },
  {
    id: "PR_kgDOBJdoe004",
    databaseId: 100004,
    number: 15,
    title: "docs: add fish shell configuration and plugin bootstrap",
    state: "OPEN",
    isDraft: false,
    url: "https://github.com/jdoe/dotfiles/pull/15",
    createdAt: fromCapture("2026-03-30T16:45:00Z"),
    updatedAt: fromCapture("2026-04-02T20:10:00Z"),
    author: { login: "rlee", avatarUrl: "https://avatars.githubusercontent.com/u/99001?v=4" },
    repository: { nameWithOwner: "jdoe/dotfiles", stargazerCount: 47 },
    headRefName: "docs/fish-shell-guide",
    baseRefName: "main",
    reviewDecision: "APPROVED",
    labels: { nodes: [{ name: "documentation", color: "0075ca" }] },
  },
  {
    id: "PR_kgDOBOpenStack005",
    databaseId: 100005,
    number: 4821,
    title: "perf: parallelize volume attachment in compute scheduler",
    state: "OPEN",
    isDraft: false,
    url: "https://github.com/openstack/nova/pull/4821",
    createdAt: fromCapture("2026-03-25T07:30:00Z"),
    updatedAt: fromCapture("2026-04-03T11:15:00Z"),
    author: { login: "jdoe", avatarUrl: "https://avatars.githubusercontent.com/u/12345?v=4" },
    repository: { nameWithOwner: "openstack/nova", stargazerCount: 5102 },
    headRefName: "perf/parallel-volume-attach",
    baseRefName: "master",
    reviewDecision: "REVIEW_REQUIRED",
    labels: { nodes: [{ name: "performance", color: "fef2c0" }, { name: "compute", color: "c5def5" }] },
  },
  {
    id: "PR_kgDOBcAcmeCorp006",
    databaseId: 100006,
    number: 248,
    title: "refactor: extract shared rate-limiting middleware",
    state: "OPEN",
    isDraft: false,
    url: "https://github.com/acme-corp/web-platform/pull/248",
    createdAt: fromCapture("2026-04-03T08:00:00Z"),
    updatedAt: fromCapture("2026-04-03T12:00:00Z"),
    author: { login: "jdoe", avatarUrl: "https://avatars.githubusercontent.com/u/12345?v=4" },
    repository: { nameWithOwner: "acme-corp/web-platform", stargazerCount: 1842 },
    headRefName: "refactor/rate-limit-middleware",
    baseRefName: "main",
    reviewDecision: null,
    labels: { nodes: [{ name: "refactor", color: "e4e669" }] },
  },
];

const heavyPRNodes = [
  {
    databaseId: 100001,
    headRefOid: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
    headRepository: { owner: { login: "jdoe" }, nameWithOwner: "jdoe/web-platform-fork" },
    mergeStateStatus: "CLEAN",
    assignees: { nodes: [] },
    reviewRequests: { nodes: [] },
    latestReviews: {
      totalCount: 2,
      nodes: [{ author: { login: "msmith" } }, { author: { login: "rlee" } }],
    },
    additions: 312,
    deletions: 47,
    changedFiles: 8,
    comments: { totalCount: 6 },
    reviewThreads: { totalCount: 1 },
    statusCheckRollup: { state: "SUCCESS" },
  },
  {
    databaseId: 100002,
    headRefOid: "b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3",
    headRepository: { owner: { login: "msmith" }, nameWithOwner: "acme-corp/api-gateway" },
    mergeStateStatus: "BLOCKED",
    assignees: { nodes: [{ login: "jdoe" }] },
    reviewRequests: { nodes: [] },
    latestReviews: {
      totalCount: 1,
      nodes: [{ author: { login: "jdoe" } }],
    },
    additions: 89,
    deletions: 23,
    changedFiles: 4,
    comments: { totalCount: 12 },
    reviewThreads: { totalCount: 3 },
    statusCheckRollup: { state: "SUCCESS" },
  },
  {
    databaseId: 100003,
    headRefOid: "c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4",
    headRepository: { owner: { login: "jdoe" }, nameWithOwner: "acme-corp/design-system" },
    mergeStateStatus: "DRAFT",
    assignees: { nodes: [] },
    reviewRequests: { nodes: [{ requestedReviewer: { login: "msmith" } }] },
    latestReviews: { totalCount: 0, nodes: [] },
    additions: 1240,
    deletions: 890,
    changedFiles: 31,
    comments: { totalCount: 2 },
    reviewThreads: { totalCount: 0 },
    statusCheckRollup: { state: "PENDING" },
  },
  {
    databaseId: 100004,
    headRefOid: "d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5",
    headRepository: { owner: { login: "rlee" }, nameWithOwner: "jdoe/dotfiles" },
    mergeStateStatus: "CLEAN",
    assignees: { nodes: [] },
    reviewRequests: { nodes: [] },
    latestReviews: {
      totalCount: 1,
      nodes: [{ author: { login: "jdoe" } }],
    },
    additions: 45,
    deletions: 8,
    changedFiles: 3,
    comments: { totalCount: 1 },
    reviewThreads: { totalCount: 0 },
    statusCheckRollup: { state: "SUCCESS" },
  },
  {
    databaseId: 100005,
    headRefOid: "e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6",
    headRepository: { owner: { login: "jdoe" }, nameWithOwner: "openstack/nova" },
    mergeStateStatus: "BLOCKED",
    assignees: { nodes: [] },
    reviewRequests: { nodes: [{ requestedReviewer: { login: "msmith" } }, { requestedReviewer: { login: "rlee" } }] },
    latestReviews: { totalCount: 0, nodes: [] },
    additions: 678,
    deletions: 142,
    changedFiles: 14,
    comments: { totalCount: 8 },
    reviewThreads: { totalCount: 2 },
    statusCheckRollup: { state: "FAILURE" },
  },
  {
    databaseId: 100006,
    headRefOid: "f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1",
    headRepository: { owner: { login: "jdoe" }, nameWithOwner: "acme-corp/web-platform" },
    mergeStateStatus: "UNKNOWN",
    assignees: { nodes: [] },
    reviewRequests: { nodes: [{ requestedReviewer: { login: "msmith" } }] },
    latestReviews: { totalCount: 0, nodes: [] },
    additions: 156,
    deletions: 34,
    changedFiles: 6,
    comments: { totalCount: 0 },
    reviewThreads: { totalCount: 0 },
    statusCheckRollup: null,
  },
];

const lightIssueNodes = [
  {
    databaseId: 200001,
    number: 1023,
    title: "OAuth login fails on Safari when third-party cookies are blocked",
    state: "OPEN",
    url: "https://github.com/acme-corp/web-platform/issues/1023",
    createdAt: fromCapture("2026-03-29T10:00:00Z"),
    updatedAt: fromCapture("2026-04-02T15:30:00Z"),
    author: { login: "bwilson", avatarUrl: "https://avatars.githubusercontent.com/u/44444?v=4" },
    assignees: { nodes: [{ login: "jdoe" }] },
    labels: { nodes: [{ name: "bug", color: "d73a4a" }, { name: "auth", color: "e4e669" }] },
    comments: { totalCount: 14 },
    repository: { nameWithOwner: "acme-corp/web-platform", stargazerCount: 1842 },
  },
  {
    databaseId: 200002,
    number: 445,
    title: "Add request tracing headers for distributed debugging",
    state: "OPEN",
    url: "https://github.com/acme-corp/api-gateway/issues/445",
    createdAt: fromCapture("2026-04-01T09:20:00Z"),
    updatedAt: fromCapture("2026-04-03T11:00:00Z"),
    author: { login: "jdoe", avatarUrl: "https://avatars.githubusercontent.com/u/12345?v=4" },
    assignees: { nodes: [] },
    labels: { nodes: [{ name: "enhancement", color: "a2eeef" }, { name: "observability", color: "c5def5" }] },
    comments: { totalCount: 3 },
    repository: { nameWithOwner: "acme-corp/api-gateway", stargazerCount: 573 },
  },
  {
    databaseId: 200003,
    number: 62,
    title: "Button component missing aria-disabled when loading state active",
    state: "OPEN",
    url: "https://github.com/acme-corp/design-system/issues/62",
    createdAt: fromCapture("2026-03-31T13:45:00Z"),
    updatedAt: fromCapture("2026-04-01T09:00:00Z"),
    author: { login: "jdoe", avatarUrl: "https://avatars.githubusercontent.com/u/12345?v=4" },
    assignees: { nodes: [{ login: "jdoe" }] },
    labels: { nodes: [{ name: "accessibility", color: "7057ff" }, { name: "bug", color: "d73a4a" }] },
    comments: { totalCount: 7 },
    repository: { nameWithOwner: "acme-corp/design-system", stargazerCount: 228 },
  },
  {
    databaseId: 200004,
    number: 7834,
    title: "Live migration fails when instance has SR-IOV NIC attached",
    state: "OPEN",
    url: "https://github.com/openstack/nova/issues/7834",
    createdAt: fromCapture("2026-03-20T08:00:00Z"),
    updatedAt: fromCapture("2026-04-03T10:00:00Z"),
    author: { login: "kpatel", avatarUrl: "https://avatars.githubusercontent.com/u/55555?v=4" },
    assignees: { nodes: [{ login: "jdoe" }, { login: "msmith" }] },
    labels: { nodes: [{ name: "bug", color: "d73a4a" }, { name: "compute", color: "c5def5" }, { name: "high-priority", color: "e11d48" }] },
    comments: { totalCount: 31 },
    repository: { nameWithOwner: "openstack/nova", stargazerCount: 5102 },
  },
];

const workflowRunsResponse = {
  total_count: 8,
  workflow_runs: [
    {
      id: 9001,
      name: "CI",
      status: "completed",
      conclusion: "success",
      event: "push",
      workflow_id: 801,
      head_sha: "a1b2c3d4",
      head_branch: "main",
      run_number: 412,
      html_url: "https://github.com/acme-corp/web-platform/actions/runs/9001",
      created_at: fromCapture("2026-04-03T09:00:00Z"),
      updated_at: fromCapture("2026-04-03T09:12:00Z"),
      run_started_at: fromCapture("2026-04-03T09:00:30Z"),
      completed_at: fromCapture("2026-04-03T09:12:00Z"),
      run_attempt: 1,
      display_title: "feat: passkey auth",
      actor: { login: "jdoe" },
    },
    {
      id: 9002,
      name: "Deploy Preview",
      status: "completed",
      conclusion: "failure",
      event: "pull_request",
      workflow_id: 802,
      head_sha: "b2c3d4e5",
      head_branch: "fix/n-plus-one-profile",
      run_number: 87,
      html_url: "https://github.com/acme-corp/api-gateway/actions/runs/9002",
      created_at: fromCapture("2026-04-03T08:30:00Z"),
      updated_at: fromCapture("2026-04-03T08:41:00Z"),
      run_started_at: fromCapture("2026-04-03T08:30:15Z"),
      completed_at: fromCapture("2026-04-03T08:41:00Z"),
      run_attempt: 1,
      display_title: "fix: resolve N+1 query",
      actor: { login: "msmith" },
    },
    {
      id: 9003,
      name: "CI",
      status: "in_progress",
      conclusion: null,
      event: "pull_request",
      workflow_id: 803,
      head_sha: "c3d4e5f6",
      head_branch: "chore/design-token-rename",
      run_number: 34,
      html_url: "https://github.com/acme-corp/design-system/actions/runs/9003",
      created_at: fromCapture("2026-04-03T11:55:00Z"),
      updated_at: fromCapture("2026-04-03T12:01:00Z"),
      run_started_at: fromCapture("2026-04-03T11:55:30Z"),
      completed_at: null,
      run_attempt: 1,
      display_title: "chore: design token rename",
      actor: { login: "jdoe" },
    },
  ],
};

/** The runs endpoint is per repo, so only return the requested repo's runs. */
function workflowRunsFor(url: string): typeof workflowRunsResponse {
  const repo = /\/repos\/([^/]+\/[^/]+)\//.exec(url)?.[1];
  const runs = workflowRunsResponse.workflow_runs.filter((run) => run.html_url.includes(`/${repo}/`));
  return { total_count: runs.length, workflow_runs: runs };
}

// ── Synthetic Jira data ──────────────────────────────────────────────────────

const jiraIssues = [
  {
    id: "10001",
    key: "PLATFORM-1234",
    self: "https://acme-corp.atlassian.net/rest/api/3/issue/10001",
    fields: {
      summary: "Migrate OAuth flow to PKCE challenge for enhanced security",
      status: { id: "3", name: "In Progress", statusCategory: { id: 4, key: "indeterminate", name: "In Progress" } },
      priority: { id: "2", name: "High" },
      assignee: { accountId: "abc123", displayName: "Jane Doe" },
      project: { id: "10000", key: "PLATFORM", name: "Platform Engineering" },
      created: "2026-04-15T09:00:00.000Z",
      updated: "2026-04-30T14:22:00.000Z",
      issuetype: { name: "Story" },
      customfield_10001: 8,
      customfield_10002: { name: "Sprint 24.9 – May", id: 142 },
      customfield_10003: { value: "Identity & Access" },
      customfield_10004: "PLATFORM-900",
      customfield_10005: ["security", "oauth"],
    },
  },
  {
    id: "10002",
    key: "PLATFORM-1187",
    self: "https://acme-corp.atlassian.net/rest/api/3/issue/10002",
    fields: {
      summary: "Add rate limiting to public API endpoints",
      status: { id: "5", name: "Code Review", statusCategory: { id: 4, key: "indeterminate", name: "In Progress" } },
      priority: { id: "1", name: "Highest" },
      assignee: { accountId: "abc123", displayName: "Jane Doe" },
      project: { id: "10000", key: "PLATFORM", name: "Platform Engineering" },
      created: "2026-04-08T11:00:00.000Z",
      updated: "2026-05-01T09:15:00.000Z",
      issuetype: { name: "Task" },
      customfield_10001: 5,
      customfield_10002: { name: "Sprint 24.9 – May", id: 142 },
      customfield_10003: { value: "Platform Core" },
      customfield_10005: ["api", "security"],
    },
  },
  {
    id: "10003",
    key: "PLATFORM-1302",
    self: "https://acme-corp.atlassian.net/rest/api/3/issue/10003",
    fields: {
      summary: "Fix SAML assertion replay vulnerability in SSO flow",
      status: { id: "3", name: "In Progress", statusCategory: { id: 4, key: "indeterminate", name: "In Progress" } },
      priority: { id: "1", name: "Highest" },
      assignee: { accountId: "abc123", displayName: "Jane Doe" },
      project: { id: "10000", key: "PLATFORM", name: "Platform Engineering" },
      created: "2026-04-28T15:30:00.000Z",
      updated: "2026-04-30T18:00:00.000Z",
      issuetype: { name: "Bug" },
      customfield_10001: 3,
      customfield_10002: { name: "Sprint 24.9 – May", id: 142 },
      customfield_10003: { value: "Identity & Access" },
      customfield_10004: "PLATFORM-900",
    },
  },
  {
    id: "10004",
    key: "PLATFORM-1198",
    self: "https://acme-corp.atlassian.net/rest/api/3/issue/10004",
    fields: {
      summary: "Design system token refresh for dark mode palette",
      status: { id: "8", name: "Blocked", statusCategory: { id: 4, key: "indeterminate", name: "In Progress" } },
      priority: { id: "3", name: "Medium" },
      assignee: { accountId: "abc123", displayName: "Jane Doe" },
      project: { id: "10000", key: "PLATFORM", name: "Platform Engineering" },
      created: "2026-04-10T10:00:00.000Z",
      updated: "2026-04-25T16:45:00.000Z",
      issuetype: { name: "Story" },
      customfield_10001: 13,
      customfield_10002: { name: "Sprint 24.8 – Apr", id: 141 },
      customfield_10003: { value: "Frontend Platform" },
    },
  },
  {
    id: "10005",
    key: "DATA-892",
    self: "https://acme-corp.atlassian.net/rest/api/3/issue/10005",
    fields: {
      summary: "Optimize Spark job partition strategy for skewed datasets",
      status: { id: "3", name: "In Progress", statusCategory: { id: 4, key: "indeterminate", name: "In Progress" } },
      priority: { id: "2", name: "High" },
      assignee: { accountId: "abc123", displayName: "Jane Doe" },
      project: { id: "10001", key: "DATA", name: "Data Engineering" },
      created: "2026-04-18T08:30:00.000Z",
      updated: "2026-04-29T11:00:00.000Z",
      issuetype: { name: "Story" },
      customfield_10001: 8,
      customfield_10003: { value: "Data Engineering" },
      customfield_10005: ["spark", "performance"],
    },
  },
  {
    id: "10006",
    key: "DATA-915",
    self: "https://acme-corp.atlassian.net/rest/api/3/issue/10006",
    fields: {
      summary: "Add data quality checks to ingestion pipeline",
      status: { id: "2", name: "Selected for Development", statusCategory: { id: 2, key: "new", name: "To Do" } },
      priority: { id: "3", name: "Medium" },
      assignee: { accountId: "abc123", displayName: "Jane Doe" },
      project: { id: "10001", key: "DATA", name: "Data Engineering" },
      created: "2026-04-22T14:00:00.000Z",
      updated: "2026-04-28T09:30:00.000Z",
      issuetype: { name: "Task" },
      customfield_10001: 5,
      customfield_10003: { value: "Data Engineering" },
      customfield_10005: ["quality", "pipeline"],
    },
  },
  {
    id: "10007",
    key: "INFRA-445",
    self: "https://acme-corp.atlassian.net/rest/api/3/issue/10007",
    fields: {
      summary: "Migrate Kubernetes clusters to 1.29",
      status: { id: "3", name: "In Progress", statusCategory: { id: 4, key: "indeterminate", name: "In Progress" } },
      priority: { id: "2", name: "High" },
      assignee: { accountId: "abc123", displayName: "Jane Doe" },
      project: { id: "10002", key: "INFRA", name: "Cloud Infrastructure" },
      created: "2026-03-15T10:00:00.000Z",
      updated: "2026-05-01T08:00:00.000Z",
      issuetype: { name: "Epic" },
      customfield_10001: 21,
      customfield_10003: { value: "Cloud Infrastructure" },
      customfield_10005: ["k8s", "migration"],
    },
  },
  {
    id: "10008",
    key: "INFRA-467",
    self: "https://acme-corp.atlassian.net/rest/api/3/issue/10008",
    fields: {
      summary: "Implement pod disruption budgets for critical services",
      status: { id: "7", name: "Ready for QA", statusCategory: { id: 4, key: "indeterminate", name: "In Progress" } },
      priority: { id: "3", name: "Medium" },
      assignee: { accountId: "abc123", displayName: "Jane Doe" },
      project: { id: "10002", key: "INFRA", name: "Cloud Infrastructure" },
      created: "2026-04-20T09:00:00.000Z",
      updated: "2026-04-30T16:00:00.000Z",
      issuetype: { name: "Task" },
      customfield_10001: 3,
      customfield_10002: { name: "Sprint 24.9 – May", id: 142 },
      customfield_10003: { value: "Cloud Infrastructure" },
      customfield_10004: "INFRA-445",
    },
  },
];

const jiraSearchResponse = {
  issues: jiraIssues,
  total: jiraIssues.length,
  maxResults: 100,
  startAt: 0,
};

// ── Tests ─────────────────────────────────────────────────────────────────────

test("capture dashboard screenshot", async ({ page }) => {
  // 1a. Seed localStorage before any navigation
  await page.addInitScript(() => {
    // Clear any stale view state (e.g. notification drawer open from a previous run)
    localStorage.removeItem("github-tracker:view");
    localStorage.setItem("github-tracker:auth-token", "fake-screenshot-token");
    localStorage.setItem(
      "github-tracker:config",
      JSON.stringify({
        onboardingComplete: true,
        selectedOrgs: ["acme-corp", "jdoe", "openstack"],
        selectedRepos: [
          { owner: "acme-corp", name: "web-platform", fullName: "acme-corp/web-platform" },
          { owner: "acme-corp", name: "api-gateway", fullName: "acme-corp/api-gateway" },
          { owner: "acme-corp", name: "design-system", fullName: "acme-corp/design-system" },
          { owner: "jdoe", name: "dotfiles", fullName: "jdoe/dotfiles" },
          { owner: "jdoe", name: "blog", fullName: "jdoe/blog" },
          { owner: "openstack", name: "nova", fullName: "openstack/nova" },
        ],
        trackedUsers: [
          {
            login: "jdoe",
            avatarUrl: "https://avatars.githubusercontent.com/u/12345?v=4",
            name: "Jane Doe",
            type: "user",
          },
        ],
        theme: "dark",
      })
    );
  });

  // 1b. Mock all GitHub API routes before navigation.
  // Routes are matched in reverse registration order (last registered = highest priority).
  // Register the catch-all FIRST so specific routes registered after it take priority.
  // The catch-all aborts unmocked requests so they fail loudly instead of silently succeeding.
  await page.route("https://api.github.com/**", (route) => route.abort());
  await mockPageChrome(page);

  await page.route("https://api.github.com/notifications*", (route) =>
    route.fulfill({ status: 200, json: [] })
  );

  await page.route("https://api.github.com/repos/*/*/actions/runs*", (route) =>
    route.fulfill({
      status: 200,
      json: workflowRunsFor(route.request().url()),
    })
  );

  await page.route("https://api.github.com/graphql", async (route) => {
    const body = route.request().postDataJSON() as { variables?: Record<string, unknown> } | null;
    const variables = body?.variables ?? {};

    // Heavy backfill: HEAVY_PR_BACKFILL_QUERY uses $ids variable
    if ("ids" in variables) {
      return route.fulfill({
        status: 200,
        json: {
          data: {
            nodes: heavyPRNodes,
            rateLimit: { limit: 5000, remaining: 4900, resetAt: RESET_AT },
          },
        },
      });
    }

    // Light combined search: LIGHT_COMBINED_SEARCH_QUERY uses invQ/prRevQ variables
    if ("invQ" in variables || "prRevQ" in variables) {
      return route.fulfill({
        status: 200,
        json: {
          data: {
            involved: {
              issueCount: lightIssueNodes.length + lightPRNodes.length,
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [...lightIssueNodes, ...lightPRNodes],
            },
            prReviewReq: {
              issueCount: 0,
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
            rateLimit: { limit: 5000, remaining: 4950, resetAt: RESET_AT },
          },
        },
      });
    }

    // Fallback: minimal rate limit response
    return route.fulfill({
      status: 200,
      json: {
        data: {
          rateLimit: { limit: 5000, remaining: 4900, resetAt: RESET_AT },
        },
      },
    });
  });

  // /user registered last so it has the highest priority (matched before the catch-all)
  await page.route("https://api.github.com/user", (route) =>
    route.fulfill({
      status: 200,
      json: {
        login: "jdoe",
        name: "Jane Doe",
        avatar_url: "https://avatars.githubusercontent.com/u/12345?v=4",
        id: 12345,
      },
    })
  );

  // 1c. Navigate and capture
  await page.goto("/dashboard");
  await page.getByRole("tablist").waitFor();

  // Switch to Pull Requests tab for a richer screenshot
  await page.getByRole("tab", { name: /pull requests/i }).click();
  await page.getByRole("tab", { name: /pull requests/i, selected: true }).waitFor();

  // Expand several repo groups for a richer screenshot
  const reposToExpand = ["acme-corp/web-platform", "openstack/nova", "acme-corp/api-gateway"];

  await page.getByText("acme-corp/web-platform").first().waitFor();
  for (const repo of reposToExpand) {
    const btn = page.getByRole("button", { expanded: false }).filter({ hasText: repo });
    if (await btn.isVisible()) {
      await btn.click();
      await page.getByRole("button", { expanded: true }).filter({ hasText: repo }).waitFor();
    }
  }

  await capture(page, "docs/dashboard-screenshot.png");

  // Switch to compact density via settings UI (client-side nav to preserve store state)
  await page.getByRole("link", { name: "Settings" }).click();
  await page.getByRole("button", { name: /view density: compact/i }).waitFor();
  await page.getByRole("button", { name: /view density: compact/i }).click();
  await page.getByRole("button", { name: /view density: compact/i, pressed: true }).waitFor();

  // Navigate back to dashboard (client-side, no full reload)
  await page.getByRole("link", { name: "Back to dashboard" }).click();
  await page.getByRole("tablist").waitFor();
  await page.getByRole("tab", { name: /pull requests/i }).click();
  await page.getByRole("tab", { name: /pull requests/i, selected: true }).waitFor();
  await page.getByText("acme-corp/web-platform").first().waitFor();
  for (const repo of reposToExpand) {
    const btn = page.getByRole("button", { expanded: false }).filter({ hasText: repo });
    if (await btn.isVisible()) {
      await btn.click();
      await page.getByRole("button", { expanded: true }).filter({ hasText: repo }).waitFor();
    }
  }

  await capture(page, "docs/dashboard-screenshot-compact.png");
});

test("capture dependencies screenshot", async ({ page }) => {
  const now = Date.now();
  const recentDate = new Date(now - 2 * 86_400_000).toISOString();     // 2 days ago
  const olderDate = new Date(now - 5 * 86_400_000).toISOString();      // 5 days ago
  const staleDate = new Date(now - 20 * 86_400_000).toISOString();     // 20 days ago
  const veryStaleDate = new Date(now - 35 * 86_400_000).toISOString(); // 35 days ago

  // Dep PR light nodes — detected via bot login, branch prefix, and title pattern
  const depLightPRNodes = [
    {
      id: "PR_kgDOBdep001",
      databaseId: 300001,
      number: 501,
      title: "Bump express from 4.18.2 to 4.19.0",
      state: "OPEN",
      isDraft: false,
      url: "https://github.com/acme-corp/web-platform/pull/501",
      createdAt: fromCapture("2026-04-01T10:00:00Z"),
      updatedAt: recentDate,
      author: { login: "dependabot[bot]", avatarUrl: "https://avatars.githubusercontent.com/in/29110?v=4" },
      repository: { nameWithOwner: "acme-corp/web-platform", stargazerCount: 1842 },
      headRefName: "dependabot/npm_and_yarn/express-4.19.0",
      baseRefName: "main",
      reviewDecision: null,
      labels: { nodes: [{ name: "dependencies", color: "0366d6" }] },
    },
    {
      id: "PR_kgDOBdep002",
      databaseId: 300002,
      number: 502,
      title: "Bump webpack from 5.89.0 to 5.91.0",
      state: "OPEN",
      isDraft: false,
      url: "https://github.com/acme-corp/web-platform/pull/502",
      createdAt: fromCapture("2026-03-31T09:00:00Z"),
      updatedAt: recentDate,
      author: { login: "dependabot[bot]", avatarUrl: "https://avatars.githubusercontent.com/in/29110?v=4" },
      repository: { nameWithOwner: "acme-corp/web-platform", stargazerCount: 1842 },
      headRefName: "dependabot/npm_and_yarn/webpack-5.91.0",
      baseRefName: "main",
      reviewDecision: "REVIEW_REQUIRED",
      labels: { nodes: [{ name: "dependencies", color: "0366d6" }] },
    },
    {
      id: "PR_kgDOBdep003",
      databaseId: 300003,
      number: 127,
      title: "Update dependency typescript to v5.5.0",
      state: "OPEN",
      isDraft: false,
      url: "https://github.com/acme-corp/api-gateway/pull/127",
      createdAt: fromCapture("2026-03-27T14:00:00Z"),
      updatedAt: olderDate,
      author: { login: "renovate[bot]", avatarUrl: "https://avatars.githubusercontent.com/in/2740?v=4" },
      repository: { nameWithOwner: "acme-corp/api-gateway", stargazerCount: 573 },
      headRefName: "renovate/typescript-5.x",
      baseRefName: "main",
      reviewDecision: null,
      labels: { nodes: [{ name: "renovate", color: "1a7f37" }] },
    },
    {
      id: "PR_kgDOBdep004",
      databaseId: 300004,
      number: 128,
      title: "chore(deps): update react monorepo to v18.3.1",
      state: "OPEN",
      isDraft: false,
      url: "https://github.com/acme-corp/api-gateway/pull/128",
      createdAt: fromCapture("2026-03-28T11:00:00Z"),
      updatedAt: olderDate,
      author: { login: "renovate[bot]", avatarUrl: "https://avatars.githubusercontent.com/in/2740?v=4" },
      repository: { nameWithOwner: "acme-corp/api-gateway", stargazerCount: 573 },
      headRefName: "renovate/react-monorepo",
      baseRefName: "main",
      reviewDecision: null,
      labels: { nodes: [{ name: "renovate", color: "1a7f37" }] },
    },
    {
      id: "PR_kgDOBdep005",
      databaseId: 300005,
      number: 503,
      title: "Bump axios from 1.6.0 to 1.7.2",
      state: "OPEN",
      isDraft: false,
      url: "https://github.com/acme-corp/web-platform/pull/503",
      createdAt: fromCapture("2026-03-25T08:00:00Z"),
      updatedAt: olderDate,
      author: { login: "dependabot[bot]", avatarUrl: "https://avatars.githubusercontent.com/in/29110?v=4" },
      repository: { nameWithOwner: "acme-corp/web-platform", stargazerCount: 1842 },
      headRefName: "dependabot/npm_and_yarn/axios-1.7.2",
      baseRefName: "main",
      reviewDecision: null,
      labels: { nodes: [{ name: "dependencies", color: "0366d6" }, { name: "rebase", color: "fbca04" }] },
    },
    {
      id: "PR_kgDOBdep006",
      databaseId: 300006,
      number: 45,
      title: "Update dependency @types/node to v20.12.0",
      state: "OPEN",
      isDraft: false,
      url: "https://github.com/acme-corp/design-system/pull/45",
      createdAt: fromCapture("2026-03-10T10:00:00Z"),
      updatedAt: staleDate,
      author: { login: "renovate[bot]", avatarUrl: "https://avatars.githubusercontent.com/in/2740?v=4" },
      repository: { nameWithOwner: "acme-corp/design-system", stargazerCount: 228 },
      headRefName: "renovate/types-node-20.x",
      baseRefName: "main",
      reviewDecision: null,
      labels: { nodes: [{ name: "renovate", color: "1a7f37" }] },
    },
    {
      id: "PR_kgDOBdep007",
      databaseId: 300007,
      number: 504,
      title: "Bump eslint from 8.56.0 to 9.0.0",
      state: "OPEN",
      isDraft: false,
      url: "https://github.com/acme-corp/web-platform/pull/504",
      createdAt: fromCapture("2026-02-20T09:00:00Z"),
      updatedAt: veryStaleDate,
      author: { login: "dependabot[bot]", avatarUrl: "https://avatars.githubusercontent.com/in/29110?v=4" },
      repository: { nameWithOwner: "acme-corp/web-platform", stargazerCount: 1842 },
      headRefName: "dependabot/npm_and_yarn/eslint-9.0.0",
      baseRefName: "main",
      reviewDecision: null,
      labels: { nodes: [{ name: "dependencies", color: "0366d6" }] },
    },
  ];

  // Heavy PR nodes for dep PRs — control check status to determine status grouping
  const depHeavyPRNodes = [
    {
      // express → mergeable (CI success, not approved)
      databaseId: 300001,
      headRefOid: "aaa111aaa111aaa111aaa111aaa111aaa111aaa1",
      headRepository: { owner: { login: "dependabot[bot]" }, nameWithOwner: "acme-corp/web-platform" },
      mergeStateStatus: "CLEAN",
      assignees: { nodes: [] },
      reviewRequests: { nodes: [] },
      latestReviews: { totalCount: 0, nodes: [] },
      additions: 12, deletions: 8, changedFiles: 2,
      comments: { totalCount: 0 }, reviewThreads: { totalCount: 0 },
      statusCheckRollup: { state: "SUCCESS" },
    },
    {
      // webpack → mergeable (CI success, review required but not approved)
      databaseId: 300002,
      headRefOid: "bbb222bbb222bbb222bbb222bbb222bbb222bbb2",
      headRepository: { owner: { login: "dependabot[bot]" }, nameWithOwner: "acme-corp/web-platform" },
      mergeStateStatus: "CLEAN",
      assignees: { nodes: [] },
      reviewRequests: { nodes: [] },
      latestReviews: { totalCount: 0, nodes: [] },
      additions: 45, deletions: 12, changedFiles: 3,
      comments: { totalCount: 0 }, reviewThreads: { totalCount: 0 },
      statusCheckRollup: { state: "SUCCESS" },
    },
    {
      // typescript → needs-action (CI failure)
      databaseId: 300003,
      headRefOid: "ccc333ccc333ccc333ccc333ccc333ccc333ccc3",
      headRepository: { owner: { login: "renovate[bot]" }, nameWithOwner: "acme-corp/api-gateway" },
      mergeStateStatus: "BLOCKED",
      assignees: { nodes: [] },
      reviewRequests: { nodes: [] },
      latestReviews: { totalCount: 0, nodes: [] },
      additions: 3, deletions: 3, changedFiles: 1,
      comments: { totalCount: 2 }, reviewThreads: { totalCount: 0 },
      statusCheckRollup: { state: "FAILURE" },
    },
    {
      // react monorepo → needs-action (CI pending)
      databaseId: 300004,
      headRefOid: "ddd444ddd444ddd444ddd444ddd444ddd444ddd4",
      headRepository: { owner: { login: "renovate[bot]" }, nameWithOwner: "acme-corp/api-gateway" },
      mergeStateStatus: "BLOCKED",
      assignees: { nodes: [] },
      reviewRequests: { nodes: [] },
      latestReviews: { totalCount: 0, nodes: [] },
      additions: 89, deletions: 34, changedFiles: 8,
      comments: { totalCount: 0 }, reviewThreads: { totalCount: 0 },
      statusCheckRollup: { state: "PENDING" },
    },
    {
      // axios → pending-rebase (has "rebase" label, CI success)
      databaseId: 300005,
      headRefOid: "eee555eee555eee555eee555eee555eee555eee5",
      headRepository: { owner: { login: "dependabot[bot]" }, nameWithOwner: "acme-corp/web-platform" },
      mergeStateStatus: "BEHIND",
      assignees: { nodes: [] },
      reviewRequests: { nodes: [] },
      latestReviews: { totalCount: 0, nodes: [] },
      additions: 18, deletions: 6, changedFiles: 2,
      comments: { totalCount: 1 }, reviewThreads: { totalCount: 0 },
      statusCheckRollup: { state: "SUCCESS" },
    },
    {
      // @types/node → stale (updatedAt 20 days ago)
      databaseId: 300006,
      headRefOid: "fff666fff666fff666fff666fff666fff666fff6",
      headRepository: { owner: { login: "renovate[bot]" }, nameWithOwner: "acme-corp/design-system" },
      mergeStateStatus: "BLOCKED",
      assignees: { nodes: [] },
      reviewRequests: { nodes: [] },
      latestReviews: { totalCount: 0, nodes: [] },
      additions: 2, deletions: 2, changedFiles: 1,
      comments: { totalCount: 0 }, reviewThreads: { totalCount: 0 },
      statusCheckRollup: { state: "PENDING" },
    },
    {
      // eslint → stale (updatedAt 35 days ago, major bump)
      databaseId: 300007,
      headRefOid: "ggg777ggg777ggg777ggg777ggg777ggg777ggg7",
      headRepository: { owner: { login: "dependabot[bot]" }, nameWithOwner: "acme-corp/web-platform" },
      mergeStateStatus: "BLOCKED",
      assignees: { nodes: [] },
      reviewRequests: { nodes: [] },
      latestReviews: { totalCount: 0, nodes: [] },
      additions: 312, deletions: 145, changedFiles: 18,
      comments: { totalCount: 5 }, reviewThreads: { totalCount: 1 },
      statusCheckRollup: { state: "FAILURE" },
    },
  ];

  // A few regular PRs for realistic tab bar counts
  const regularLightPRNodes = [
    {
      id: "PR_kgDOBreg001",
      databaseId: 100001,
      number: 247,
      title: "feat: migrate authentication to passkey support",
      state: "OPEN",
      isDraft: false,
      url: "https://github.com/acme-corp/web-platform/pull/247",
      createdAt: fromCapture("2026-03-28T09:15:00Z"),
      updatedAt: recentDate,
      author: { login: "jdoe", avatarUrl: "https://avatars.githubusercontent.com/u/12345?v=4" },
      repository: { nameWithOwner: "acme-corp/web-platform", stargazerCount: 1842 },
      headRefName: "feat/passkey-auth",
      baseRefName: "main",
      reviewDecision: "APPROVED",
      labels: { nodes: [{ name: "feature", color: "0075ca" }] },
    },
    {
      id: "PR_kgDOBreg002",
      databaseId: 100002,
      number: 312,
      title: "fix: resolve N+1 query in user profile endpoint",
      state: "OPEN",
      isDraft: false,
      url: "https://github.com/acme-corp/api-gateway/pull/312",
      createdAt: fromCapture("2026-04-01T08:20:00Z"),
      updatedAt: recentDate,
      author: { login: "msmith", avatarUrl: "https://avatars.githubusercontent.com/u/67890?v=4" },
      repository: { nameWithOwner: "acme-corp/api-gateway", stargazerCount: 573 },
      headRefName: "fix/n-plus-one-profile",
      baseRefName: "main",
      reviewDecision: "CHANGES_REQUESTED",
      labels: { nodes: [{ name: "bug", color: "d73a4a" }] },
    },
  ];

  const regularHeavyPRNodes = [
    {
      databaseId: 100001,
      headRefOid: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
      headRepository: { owner: { login: "jdoe" }, nameWithOwner: "jdoe/web-platform-fork" },
      mergeStateStatus: "CLEAN",
      assignees: { nodes: [] }, reviewRequests: { nodes: [] },
      latestReviews: { totalCount: 1, nodes: [{ author: { login: "msmith" } }] },
      additions: 312, deletions: 47, changedFiles: 8,
      comments: { totalCount: 6 }, reviewThreads: { totalCount: 1 },
      statusCheckRollup: { state: "SUCCESS" },
    },
    {
      databaseId: 100002,
      headRefOid: "b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3",
      headRepository: { owner: { login: "msmith" }, nameWithOwner: "acme-corp/api-gateway" },
      mergeStateStatus: "BLOCKED",
      assignees: { nodes: [{ login: "jdoe" }] }, reviewRequests: { nodes: [] },
      latestReviews: { totalCount: 1, nodes: [{ author: { login: "jdoe" } }] },
      additions: 89, deletions: 23, changedFiles: 4,
      comments: { totalCount: 12 }, reviewThreads: { totalCount: 3 },
      statusCheckRollup: { state: "SUCCESS" },
    },
  ];

  const depIssueNodes = [
    {
      databaseId: 200001,
      number: 1023,
      title: "OAuth login fails on Safari when third-party cookies are blocked",
      state: "OPEN",
      url: "https://github.com/acme-corp/web-platform/issues/1023",
      createdAt: fromCapture("2026-03-29T10:00:00Z"),
      updatedAt: recentDate,
      author: { login: "bwilson", avatarUrl: "https://avatars.githubusercontent.com/u/44444?v=4" },
      assignees: { nodes: [{ login: "jdoe" }] },
      labels: { nodes: [{ name: "bug", color: "d73a4a" }] },
      comments: { totalCount: 14 },
      repository: { nameWithOwner: "acme-corp/web-platform", stargazerCount: 1842 },
    },
  ];

  // Seed localStorage
  await page.addInitScript(() => {
    localStorage.removeItem("github-tracker:view");
    localStorage.setItem("github-tracker:auth-token", "fake-screenshot-token");
    localStorage.setItem(
      "github-tracker:config",
      JSON.stringify({
        onboardingComplete: true,
        selectedOrgs: ["acme-corp"],
        selectedRepos: [
          { owner: "acme-corp", name: "web-platform", fullName: "acme-corp/web-platform" },
          { owner: "acme-corp", name: "api-gateway", fullName: "acme-corp/api-gateway" },
          { owner: "acme-corp", name: "design-system", fullName: "acme-corp/design-system" },
        ],
        trackedUsers: [
          {
            login: "jdoe",
            avatarUrl: "https://avatars.githubusercontent.com/u/12345?v=4",
            name: "Jane Doe",
            type: "user",
          },
        ],
        theme: "dark",
        dependencies: { enabled: true, rebaseLabel: "rebase" },
      })
    );
    // Seed dep version metadata for richer display
    localStorage.setItem(
      "github-tracker:dep-meta",
      JSON.stringify({
        "300003": { packageName: "typescript", from: "5.4.5", to: "5.5.0", updateType: "minor" },
        "300004": { packageName: "react", from: "18.2.0", to: "18.3.1", updateType: "minor" },
        "300006": { packageName: "@types/node", from: "20.11.0", to: "20.12.0", updateType: "minor" },
      })
    );
  });

  // API mocks — catch-all first, specific routes override
  await page.route("https://api.github.com/**", (route) => route.abort());
  await mockPageChrome(page);

  await page.route("https://api.github.com/notifications*", (route) =>
    route.fulfill({ status: 200, json: [] })
  );

  await page.route("https://api.github.com/repos/*/*/actions/runs*", (route) =>
    route.fulfill({ status: 200, json: { total_count: 0, workflow_runs: [] } })
  );

  await page.route("https://api.github.com/graphql", async (route) => {
    const body = route.request().postDataJSON() as { variables?: Record<string, unknown> } | null;
    const variables = body?.variables ?? {};

    // Heavy backfill
    if ("ids" in variables) {
      return route.fulfill({
        status: 200,
        json: {
          data: {
            nodes: [...depHeavyPRNodes, ...regularHeavyPRNodes],
            rateLimit: { limit: 5000, remaining: 4900, resetAt: RESET_AT },
          },
        },
      });
    }

    // Light combined search
    if ("invQ" in variables || "prRevQ" in variables) {
      const allPRs = [...depLightPRNodes, ...regularLightPRNodes];
      return route.fulfill({
        status: 200,
        json: {
          data: {
            involved: {
              issueCount: depIssueNodes.length + allPRs.length,
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [...depIssueNodes, ...allPRs],
            },
            prReviewReq: {
              issueCount: 0,
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
            rateLimit: { limit: 5000, remaining: 4950, resetAt: RESET_AT },
          },
        },
      });
    }

    return route.fulfill({
      status: 200,
      json: {
        data: {
          rateLimit: { limit: 5000, remaining: 4900, resetAt: RESET_AT },
        },
      },
    });
  });

  await page.route("https://api.github.com/user", (route) =>
    route.fulfill({
      status: 200,
      json: {
        login: "jdoe",
        name: "Jane Doe",
        avatar_url: "https://avatars.githubusercontent.com/u/12345?v=4",
        id: 12345,
      },
    })
  );

  // Navigate and capture
  await page.goto("/dashboard");
  await page.getByRole("tablist").waitFor();

  // Switch to Dependencies tab
  await page.getByRole("tab", { name: /dependencies/i }).click();
  await page.getByRole("tab", { name: /dependencies/i, selected: true }).waitFor();

  // Wait for dep PRs to render (status group header text)
  await page.getByText("Mergeable").waitFor();

  // Expand all status groups for a comprehensive screenshot
  await page.getByRole("button", { name: /expand all/i }).click();
  await page.getByText("express").first().waitFor();

  await capture(page, "docs/dependencies-screenshot.png");
});

test("capture jira screenshot", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.removeItem("github-tracker:view");
    localStorage.setItem("github-tracker:auth-token", "fake-screenshot-token");
    localStorage.setItem(
      "github-tracker:config",
      JSON.stringify({
        onboardingComplete: true,
        selectedOrgs: ["acme-corp"],
        selectedRepos: [
          { owner: "acme-corp", name: "web-platform", fullName: "acme-corp/web-platform" },
        ],
        trackedUsers: [
          {
            login: "jdoe",
            avatarUrl: "https://avatars.githubusercontent.com/u/12345?v=4",
            name: "Jane Doe",
            type: "user",
          },
        ],
        theme: "dark",
        jira: {
          enabled: true,
          authMethod: "token",
          cloudId: "fake-cloud-id",
          siteUrl: "https://acme-corp.atlassian.net",
          siteName: "Acme Corp",
          email: "jane@acme-corp.com",
          issueKeyDetection: true,
          expandIssueDetails: true,
          customFields: [
            { id: "customfield_10001", name: "Story Points" },
            { id: "customfield_10002", name: "Sprint" },
            { id: "customfield_10003", name: "Team" },
            { id: "customfield_10004", name: "Epic Link" },
            { id: "customfield_10005", name: "Labels" },
          ],
          customScopes: [
            { id: "customfield_10100", name: "Code Reviewer" },
          ],
        },
      })
    );
    localStorage.setItem(
      "github-tracker:jira-auth",
      JSON.stringify({
        accessToken: "fake-sealed-token",
        sealedRefreshToken: "",
        expiresAt: Date.now() + 3_600_000,
        cloudId: "fake-cloud-id",
        siteUrl: "https://acme-corp.atlassian.net",
        siteName: "Acme Corp",
        email: "jane@acme-corp.com",
      })
    );
  });

  // GitHub API mocks (catch-all first, specific routes override via reverse registration priority)
  await page.route("https://api.github.com/**", (route) => route.abort());
  await mockPageChrome(page);

  await page.route("https://api.github.com/notifications*", (route) =>
    route.fulfill({ status: 200, json: [] })
  );

  await page.route("https://api.github.com/repos/*/*/actions/runs*", (route) =>
    route.fulfill({ status: 200, json: { total_count: 0, workflow_runs: [] } })
  );

  await page.route("https://api.github.com/graphql", (route) =>
    route.fulfill({
      status: 200,
      json: {
        data: {
          involved: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          prReviewReq: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          rateLimit: { limit: 5000, remaining: 4950, resetAt: RESET_AT },
        },
      },
    })
  );

  await page.route("https://api.github.com/user", (route) =>
    route.fulfill({
      status: 200,
      json: {
        login: "jdoe",
        name: "Jane Doe",
        avatar_url: "https://avatars.githubusercontent.com/u/12345?v=4",
        id: 12345,
      },
    })
  );

  // Jira proxy mock — handles all endpoints (search, issue, fields)
  await page.route("**/api/jira/proxy", async (route) => {
    const body = route.request().postDataJSON() as { endpoint?: string } | null;
    const endpoint = body?.endpoint ?? "search";

    if (endpoint === "fields") {
      return route.fulfill({
        status: 200,
        json: [
          { id: "summary", name: "Summary", custom: false, schema: { type: "string" } },
          { id: "status", name: "Status", custom: false, schema: { type: "status" } },
          { id: "customfield_10001", name: "Story Points", custom: true, schema: { type: "number" } },
          { id: "customfield_10002", name: "Sprint", custom: true, schema: { type: "json", custom: "com.pyxis.greenhopper.jira:gh-sprint" } },
          { id: "customfield_10003", name: "Team", custom: true, schema: { type: "option" } },
          { id: "customfield_10004", name: "Epic Link", custom: true, schema: { type: "string", custom: "com.pyxis.greenhopper.jira:gh-epic-link" } },
          { id: "customfield_10005", name: "Labels", custom: true, schema: { type: "array", items: "string" } },
          { id: "customfield_10100", name: "Code Reviewer", custom: true, schema: { type: "user" } },
        ],
      });
    }

    // Default: search endpoint
    return route.fulfill({ status: 200, json: jiraSearchResponse });
  });

  await page.goto("/dashboard");
  await page.getByRole("tablist").waitFor();

  // Switch to Jira tab
  await page.getByRole("tab", { name: /jira assigned/i }).click();
  await page.getByRole("tab", { name: /jira assigned/i, selected: true }).waitFor();

  // Wait for Jira issues to load
  await page.getByText("PLATFORM-1234").waitFor();

  // Select the custom scope to show it in the screenshot
  await page.getByRole("button", { name: /filter by scope/i }).click();
  await page.getByRole("button", { name: "Code Reviewer" }).click();

  // Wait for popover to close and re-fetch to complete
  await page.locator(".filter-popover-content").waitFor({ state: "detached" });
  await page.getByText("PLATFORM-1234").waitFor();

  await capture(page, "docs/jira-screenshot.png");
});
