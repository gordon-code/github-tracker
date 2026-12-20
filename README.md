<p align="center">
  <img src="public/assets/logo.svg" width="96" height="96" alt="GitHub Tracker logo">
</p>

# GitHub Tracker

A dashboard for tracking GitHub issues, PRs, and Actions workflow runs across many repos and orgs. Built with SolidJS, deployed on Cloudflare Workers.

**Live demo:** [https://gh.gordoncode.dev/](https://gh.gordoncode.dev/) (landing page) · [Open app](https://gh.gordoncode.dev/app)

<table>
<tr>
<td align="center"><strong>Comfortable</strong></td>
<td align="center"><strong>Compact</strong></td>
</tr>
<tr>
<td><img src="docs/dashboard-screenshot.png" alt="Dashboard — comfortable view"></td>
<td><img src="docs/dashboard-screenshot-compact.png" alt="Dashboard — compact view"></td>
</tr>
</table>

<img src="docs/jira-screenshot.png" alt="Jira integration — custom fields and scopes">

## Documentation

For detailed feature documentation, see the [User Guide](docs/USER_GUIDE.md). For release history, see [CHANGELOG.md](./CHANGELOG.md).

## Features

### Issues

Open issues where you're the creator, assignee, or mentioned. A scope filter lets you toggle between "Involves me" and all activity in the repo. Role badges (author, assignee, mentioned) appear on each item. Dependency Dashboard issues — typically noisy bot aggregators — are hidden by default with a toggle to show them. Filterable, sortable, and paginated.

### Pull Requests

Open PRs with CI status dots (green for passing, pulsing yellow for checks in progress, solid amber for checks pending human action, ringed yellow for checks pending a condition, red for failing) and inline `Pending action` / `Pending condition` badges, review decision badges, a read-only `auto` badge when GitHub auto-merge is enabled (with merge method tooltip), size badges (XS–XL by lines changed), clickable two-step `Draft` → `Ready?` badges on your own draft PRs (read-only draft indicators on others'), and a two-step inline `Approve` button on PR rows requiring approval (hidden when CI checks are failing). A "blocked" filter catches PRs where checks are failing or a review requested changes. The scope filter works here too. Reviewer avatars stack for multiple reviewers.

### Actions

Workflow runs grouped by repo and workflow name, with duration, triggering actor, and status/conclusion indicators (including `Pending action` for deployment approval gates and `Pending condition` for queued/pending runs). Accordion collapse per group. A toggle hides runs triggered by PRs so you can focus on branch/schedule runs.

### Personal Summary Strip

A row of clickable stat chips at the top of the dashboard: assigned issues, PRs awaiting your review, PRs ready to merge, blocked PRs, and running Actions. Clicking any chip applies the matching filter on the relevant tab.

### Multi-User Tracking

Track other GitHub users' activity alongside your own. Add up to 10 users; each gets an independent global search across all selected repos. Bot accounts (GitHub App bots) are supported and labelled with a bot badge. Items surface the tracked user's avatar so you can see at a glance who triggered what.

### Monitor-All Mode

Per-repo opt-in to see all open issues and PRs in that repo, not just ones involving tracked users. Useful for repos where you want full visibility without filtering by involvement. Monitored repos show a "Monitoring all" badge on their group header.

### Upstream Repo Discovery

When you sign in, the app searches for repos you've interacted with that aren't in your selected list and offers to add them as "upstream" repos. These are included in issue/PR fetches but excluded from workflow run polling. In the org and personal repository picker, forked repositories are highlighted with a muted name and a `Fork` badge, and archived repositories are automatically excluded from both the repository list and upstream discovery.

### Hot Polling

A second, faster poll loop (default 30s, configurable 10–120s) targets only actively running items — PRs with actively running (`Checks running`) or stale CI checks (plus a 60s window after inline `Approve` or `Ready?` actions, and the first 3 minutes of a `Pending condition` stretch to catch queued jobs) and in-progress/queued workflow runs, while skipping checks paused on human action (`Pending action`) or parked on a condition beyond that window. These are updated via minimal GraphQL `nodes()` queries and individual REST calls rather than full re-fetches, keeping API usage low during active development.

### Desktop Notifications

Browser notifications for new issues, PRs, and failed runs. Per-type toggles in settings. Notification permission requested on first enable. New items are detected via the Events API polling loop and full refresh cycles.

### GitHub Status Badge

A status dot in the header reflects GitHub's own reported status for the services this dashboard depends on (Actions, API Requests, Git Operations, Issues, Pull Requests). Click it for incident details and a link to githubstatus.com. Toast and drawer notifications fire on incident start and resolution.

### Repo Pinning and Reordering

Lock repos to the top of each tab's list so they don't shift around as activity changes. Drag-to-reorder within the locked set. Lock controls appear on hover on desktop, always visible on mobile.

### State Visibility

Shimmer animations on items being updated by the hot poll, flash highlights when values change (check status, review decision), and an inline peek on collapsed repo headers that shows what changed for 3 seconds. All animations respect `prefers-reduced-motion`.

### Star Counts

Star counts appear in repo group headers, fetched as part of the standard data refresh.

### Dependencies Tab

An auto-detected built-in tab that appears when dependency bot PRs are found in your tracked repos. Dependency PRs are identified via a multi-layer bot detection pipeline (PR author login, branch name prefix, configurable label). Items are grouped by status — **Mergeable** (CI passing or no CI configured, not a draft, and no changes requested), **Pending Rebase**, **Needs Action** (with explicit reason badges for `Failing checks`, `Merge conflict`, `Checks running`, `Pending action`, `Pending condition`, `Checking status`, `Draft`, or `Changes`), and **Stale** (not updated in over 14 days) — rather than by repo. Abandoned dependency pills link directly to the Renovate Dashboard issue for bulk resolution. Configurable via **Settings > Dependencies**.

### Custom Tabs

Create named filtered views over the existing Issues, PRs, and Actions data. Each custom tab has a name, a base type (Issues, PRs, or Actions), an optional org/repo scope, and optional filter presets. An "exclusive" toggle hides matching items from the standard tabs so they only appear in the custom tab. Up to 10 custom tabs can be created. Manage them via the "+" button in the tab bar or in **Settings > Custom Tabs**.

### Jira Cloud Integration

Opt-in Jira Cloud integration: auto-detect Jira issue keys in GitHub issue and PR titles and display inline status badges, view your assigned Jira issues in a dedicated tab with status/priority filters, and bookmark Jira issues to the Tracked tab alongside GitHub items. Supports OAuth 2.0 (3LO) and API token authentication.

### Themes

9 themes: auto (follows system), corporate, cupcake, light, nord, dim, dracula, dark, forest. Theme is applied immediately on selection with no page reload.

### Ignore System

Hide specific items with a persistent ignore list. An "N ignored" badge on the repo group header lets you see what's hidden and unignore items without leaving the tab.

### ETag Caching and Auto-Refresh

Conditional requests using `If-None-Match` headers — GitHub doesn't count 304 responses against the rate limit. A 60-second events poll uses ETag requests to detect changes and trigger targeted per-repo refreshes, keeping data fresh even in background tabs at zero rate-limit cost.

## Tech Stack

- SolidJS + @solidjs/router
- Tailwind CSS v4 + daisyUI v5
- @kobalte/core (accessible headless UI primitives)
- TypeScript (strict)
- Vite 8 + @cloudflare/vite-plugin
- GitHub GraphQL + REST APIs via @octokit/core
- Cloudflare Workers (static assets + OAuth token exchange)
- Vitest 4 (happy-dom) + Playwright (E2E)
- pnpm

## Project Structure

```
src/
  shared/           # Browser-agnostic types, schemas, format utils shared with MCP server
  app/
    components/
      dashboard/    # DashboardPage, IssuesTab, PullRequestsTab, ActionsTab,
                    # ItemRow, WorkflowRunRow, WorkflowSummaryCard, IgnoreBadge,
                    # PersonalSummaryStrip
      layout/       # Header, TabBar, FilterBar
      onboarding/   # OnboardingWizard, OrgSelector, RepoSelector
      settings/     # SettingsPage, TrackedUsersSection, ThemePicker, Section, SettingRow
      shared/       # 29 shared components: FilterInput, FilterChips, StatusDot,
                    # ReviewBadge, AutoMergeBadge, DraftBadge, SizeBadge, RoleBadge, SortDropdown, PaginationControls,
                    # LoadingSpinner, SkeletonRows, ToastContainer, NotificationDrawer,
                    # RepoLockControls, UserAvatarBadge, ExpandCollapseButtons,
                    # RepoGitHubLink, ChevronIcon, ExternalLinkIcon, Tooltip/InfoTooltip
    lib/            # 15 modules: format, errors, notifications, oauth, pat, url,
                    # flashDetection, grouping, reorderHighlight, collections,
                    # emoji, label-colors, sentry, mcp-relay, github-emoji-map.json
    landing/        # Static landing page redirect module and shared CSS
    pages/          # LoginPage, OAuthCallback, JiraCallback
    services/
      api.ts        # GitHub API methods — issues, PRs, workflow runs, user validation,
                    # upstream repo discovery, tracked user search
      github.ts     # Octokit client factory with ETag caching and rate limit tracking
      poll.ts       # Poll coordinator: 5-min full refresh + hot poll loop
    stores/
      auth.ts       # OAuth/PAT token management, localStorage persistence
      cache.ts      # IndexedDB cache with TTL eviction and ETag support
      config.ts     # Zod v4-validated config with localStorage persistence
      view.ts       # View state (tabs, sorting, filters, ignored items, locked repos)
  worker/
    index.ts        # OAuth token exchange endpoint, CORS, security headers
mcp/
  src/              # MCP server: tools, resources, WebSocket relay, Octokit fallback
  tests/            # MCP server unit + integration tests
tests/              # SPA unit/component tests
e2e/                # Playwright E2E tests
```

## Development

```sh
pnpm install
pnpm run dev        # Start Vite dev server
pnpm test           # Run unit/component tests
pnpm test:e2e       # Run Playwright E2E tests
pnpm run typecheck  # TypeScript check
pnpm lint           # Run type-aware linter (oxlint)
pnpm run build      # Production build
pnpm run screenshot # Capture dashboard screenshot
```

## Security

OAuth tokens are stored in `localStorage` under an app-specific key — this is standard for single-user personal dashboards and matches the threat model here. CSP headers block script injection via Cloudflare (`script-src 'self'` with a SHA-256 exception for the dark-mode initialization script only). An Octokit hook blocks all non-GET REST requests and all GraphQL mutations except explicit user-confirmed PR approval (`addPullRequestReview` with `event: APPROVE`) and marking draft PRs ready (`markPullRequestReadyForReview`) — the repo scope is required for private repo access, and all other write operations are rejected client-side. OAuth state is generated with `crypto.getRandomValues` and verified on callback. Token validation runs on every page load via `GET /user`, and `401` responses (at boot or runtime) are verified 3 times and checked against GitHub's API status before expiring the token (`expireToken()` preserves config, view preferences, and same-user Jira credentials).

## Install as an app

GitHub Tracker includes a Web App Manifest (`public/manifest.webmanifest`) with `any` and `maskable` icons and `start_url: "/app"`, so supporting browsers let you install it as a standalone app (for example, Chrome's **Install GitHub Tracker** address-bar action or Safari's **Add to Dock** / **Add to Home Screen**). No service worker is registered — the app always talks directly to GitHub and Cloudflare without offline asset interception.

## Deployment

See [DEPLOY.md](./DEPLOY.md) for Cloudflare, OAuth App, and CI/CD setup.

## MCP Server

An optional MCP (Model Context Protocol) server lets AI clients like Claude Code and Cursor query your dashboard data — open PRs, issues, failing CI — without leaving the editor. See the [MCP server README](mcp/README.md) for setup, available tools, and configuration.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md).
