# GitHub Tracker User Guide

GitHub Tracker is a dashboard that aggregates open issues, pull requests, and GitHub Actions workflow runs across your repositories into a single view at [gh.gordoncode.dev](https://gh.gordoncode.dev).

Returning users can bookmark [gh.gordoncode.dev/app](https://gh.gordoncode.dev/app) or [gh.gordoncode.dev/dashboard](https://gh.gordoncode.dev/dashboard) directly to jump straight into the app without waiting for the landing page redirect.

## Table of Contents

- [Getting Started](#getting-started)
  - [OAuth Sign-In](#oauth-sign-in)
  - [Personal Access Token Sign-In](#personal-access-token-sign-in)
  - [Repository Selection](#repository-selection)
  - [Organization Access](#organization-access)
- [Dashboard Overview](#dashboard-overview)
  - [Tab Structure](#tab-structure)
  - [Custom Tabs](#custom-tabs)
  - [Personal Summary Strip](#personal-summary-strip)
  - [Repo Grouping and Expand/Collapse](#repo-grouping-and-expandcollapse)
  - [Scope Filter](#scope-filter)
  - [GitHub Status Badge](#github-status-badge)
- [Issues Tab](#issues-tab)
  - [Filters](#issues-filters)
  - [Dependency Dashboard Toggle](#dependency-dashboard-toggle)
  - [Sorting](#issues-sorting)
  - [Ignored Items](#ignored-items)
- [Pull Requests Tab](#pull-requests-tab)
  - [Status Indicators](#status-indicators)
  - [Filters](#pull-requests-filters)
  - [Sorting](#pull-requests-sorting)
- [Actions Tab](#actions-tab)
  - [Workflow Grouping](#workflow-grouping)
  - [Show PR Runs](#show-pr-runs)
  - [Filters](#actions-filters)
- [Dependencies Tab](#dependencies-tab)
  - [Auto-Detection](#auto-detection)
  - [Status Grouping](#status-grouping)
  - [Abandoned Dependencies](#abandoned-dependencies)
  - [Settings](#dependencies-settings)
  - [Filters](#dependencies-filters)
- [Multi-User Tracking](#multi-user-tracking)
- [Monitor-All Mode](#monitor-all-mode)
- [Upstream Repos](#upstream-repos)
- [Refresh and Polling](#refresh-and-polling)
- [Notifications](#notifications)
- [Tracked Items](#tracked-items)
- [Repo Pinning](#repo-pinning)
- [MCP Server Integration](#mcp-server-integration)
- [Jira Cloud Integration](#jira-cloud-integration)
  - [Prerequisites](#jira-prerequisites)
  - [Connecting via OAuth](#connecting-via-oauth)
  - [Connecting via API Token](#connecting-via-api-token)
  - [Issue Key Detection](#issue-key-detection)
  - [Jira Assigned Tab](#jira-assigned-tab)
  - [Bookmarking Jira Issues](#bookmarking-jira-issues)
  - [Disconnecting](#disconnecting-jira)
- [Settings Reference](#settings-reference)
- [Exporting and Importing Settings](#exporting-and-importing-settings)
  - [Exporting](#exporting)
  - [View Preferences Are Included Too](#view-preferences-are-included-too)
  - [Including Encrypted Credentials](#including-encrypted-credentials)
  - [Importing on the Settings Page](#importing-on-the-settings-page)
  - [Importing on the Login Page](#importing-on-the-login-page)
  - [The One-Time Code Is Single-Use](#the-one-time-code-is-single-use)
  - [Keep the Export File Safe](#keep-the-export-file-safe)
  - [Jira Credentials and Staleness](#jira-credentials-and-staleness)
  - [Same-Deployment Only](#same-deployment-only)
- [Updates & What's New](#updates--whats-new)
- [Troubleshooting](#troubleshooting)

---

## Getting Started

### OAuth Sign-In

OAuth is the recommended sign-in method. Click **Sign in with GitHub** on the login page and authorize the application. GitHub will redirect you back with a token that grants access to `repo` and `read:org` scopes.

OAuth tokens work across all organizations you belong to.

If an OAuth callback fails due to a transient error, your existing settings and Jira connection are preserved rather than wiped. Similarly, transient GitHub `401` responses do not immediately log you out — the app verifies against GitHub 3 times before expiring your session, and if a GitHub token expires, your configuration, view preferences, and Jira connection are preserved for when you sign back in (token expiry alone never clears Jira credentials; they are cleared by explicit **Sign out**, **Reset all**, signing in as a different GitHub account or when the app cannot tell which GitHub account the saved Jira connection belongs to, importing settings or credentials that don't match the saved Jira site, or Jira itself rejecting the connection).

### Personal Access Token Sign-In

If you prefer not to use OAuth, you can sign in with a GitHub Personal Access Token (PAT). Click **Use a Personal Access Token** on the login page and paste your token.

Two token formats are accepted:

- **Classic tokens** (starts with `ghp_`) — recommended. Works across all organizations you belong to. Required scopes: `repo`, `read:org` (under admin:org).
- **Fine-grained tokens** (starts with `github_pat_`) — also work, but only access one organization at a time. Required permissions: Actions (read), Contents (read), Issues (read), Pull requests (read and write to approve PRs or mark draft PRs ready from the dashboard, or read-only for viewing only).

The token is validated against the GitHub API before being stored. It is saved permanently in your browser's `localStorage` — you will not need to re-enter it on revisit.

Because GitHub does not expose the `GitHub-Authentication-Token-Expiration` header to browsers via CORS (and GitHub Tracker keeps PATs strictly client-side), you can optionally enter an **Expiration date (optional)** when signing in (or later via **Settings > Data > Token expiration reminder** or the **Replace** token panel). Incomplete or invalid dates are not saved. This date is stored locally only and triggers escalating Notification Drawer and toast reminders (**Update PAT in Settings**) at 7 days, 3 days, 1 day/today, and after expiration, alongside an inline countdown badge in Settings.

To replace your token later (e.g., after expiration or rotation), go to **Settings > Data > Authentication** and click **Replace**. You can also set or update the **Expiration date (optional)** there. The new token is validated before it replaces the old one. Other open tabs update automatically.

### Repository Selection

After signing in, the onboarding wizard asks you to select repositories to track. Search by name or browse by organization. Forked repositories are displayed with a muted name and a `Fork` badge so you can distinguish them from source repositories at a glance. Archived repositories are automatically excluded from the list. If a tracked repository is later archived on GitHub, its issues and PRs disappear from the dashboard on the next refresh (and are removed from your Tracked items), and the repository is removed from your selection the next time you open the repository list. You can change your selection at any time in **Settings > Repositories**.

### Organization Access

OAuth sign-in uses your existing GitHub org memberships. If a private organization does not appear in the repo selector, click **Manage org access** in Settings to open GitHub's OAuth application settings and grant access to that organization. When you return to the tracker, it automatically syncs your updated org list.

---

## Dashboard Overview

### Tab Structure

The dashboard has three built-in tabs by default, with optional additional tabs:

| Tab | Contents |
|-----|----------|
| **Issues** | Open issues across your selected repos where you are the author, assignee, or mentioned |
| **Pull Requests** | Open PRs where you are the author, reviewer, or assignee |
| **Actions** | Recent workflow runs for your selected repos |
| **Tracked** | Manually pinned issues and PRs (opt-in via Settings) |
| **Custom tabs** | Named filtered views you define (up to 10, see [Custom Tabs](#custom-tabs)) |

The active tab is remembered across page loads by default. You can set a fixed default tab in Settings.

### Custom Tabs

Custom tabs let you create named, filtered views over the Issues, PRs, or Actions data. For example, you could create a "My PRs" tab showing only PRs you authored, or a "Needs review" tab scoped to a single org.

**Creating a tab:** Click the **+** button at the right end of the tab bar (desktop) or go to **Settings > Custom Tabs** (mobile or desktop). Each tab requires:

- **Name** — displayed in the tab bar
- **Base type** — Issues, Pull Requests, or Actions
- **Scope** (optional) — restrict to a specific org or repo
- **Filter presets** (optional) — pre-apply one or more filters (e.g., Role: Author, Checks: Failing). Filters use the same options as the corresponding built-in tab. The value `_self` in user-based filters resolves to your authenticated login at runtime.

**Exclusive toggle:** When enabled, items that match the custom tab's scope and filters are hidden from the standard Issues, Pull Requests, or Actions tab. They appear only in the custom tab. Items in the Tracked tab are never hidden by exclusivity.

**Managing tabs:** In **Settings > Custom Tabs** you can edit, reorder, and delete custom tabs. Up to 10 custom tabs are supported.

**Pagination:** Custom tabs paginate like their base type, and each custom tab opens on its first page when you switch to it.

### Personal Summary Strip

A summary strip appears directly below the tab bar whenever there is actionable activity. It shows counts for:

- **Issues assigned** to you
- **PRs awaiting your review** (you are a requested reviewer and the PR needs review)
- **PRs ready to merge** (you are the author, checks pass, PR is approved or has no review requirement, not a draft)
- **PRs blocked** (you are the author, PR is not a draft, checks are failing or there is a merge conflict)
- **Actions running** (in-progress workflow runs, excluding ignored items)

Clicking any count switches to the relevant tab and applies filters that match what was counted. This lets you jump directly to the most important items.

Counts are computed across all repos regardless of any org or repo filter you have active on the tab.

### Repo Grouping and Expand/Collapse

Items are grouped by repository. Each repo group has a header row showing the repo name, item count, and a summary of statuses (check results, review decisions, role counts). Click a repo header to expand or collapse that group.

Use the **Expand all** / **Collapse all** buttons in the toolbar to set the default for that tab. The default applies to every group, including repos that appear later — so **Expand all** keeps newly-surfaced repos expanded without needing another click. Clicking an individual repo header overrides the default for just that repo and is remembered as an exception, until the next **Expand all** / **Collapse all** resets every group to the new default. GitHub tabs start collapsed by default; Jira project groups start expanded.

When a group is collapsed, a brief preview of any status change detected by the hot poll appears under the header for a few seconds before fading.

### Scope Filter

The **Scope** filter chip appears on the Issues and Pull Requests tabs when you have tracked users configured or monitor-all repos enabled. It has two options:

- **Involves me** (default) — shows items where you or any of your tracked users are involved (author, assignee, reviewer, or mentioned). For monitored repos, only items where you are the author, assignee, or reviewer are shown.
- **All activity** — shows every open item across your selected repos. Items involving you or your tracked users are highlighted with a colored left border.

The scope filter is hidden (and always set to "Involves me") when you have no tracked users and no monitor-all repos, because in that configuration all fetched data already involves you.

### GitHub Status Badge

A small status dot appears in the header, next to your avatar. It reflects GitHub's own reported status for the services this dashboard depends on — Actions, API Requests, Git Operations, Issues, and Pull Requests. Green means all tracked services are operational; yellow, orange, or red indicate minor, major, or critical disruption respectively.

Click the badge to see details on any active incident, including affected components and the latest status update, plus a link to [githubstatus.com](https://www.githubstatus.com). When **API Requests** reports a partial or major outage, the popover also notes that background syncs are paused automatically until GitHub recovers. Other GitHub services (Copilot, Codespaces, Pages, Packages, etc.) are not tracked by this badge.

---

## Issues Tab

### Issues Filters

| Filter | Options | Default |
|--------|---------|---------|
| Scope | Involves me / All activity | Involves me |
| Role | All / Author / Assignee | All |
| Comments | All / Has comments / No comments | All |
| User | All / (tracked user logins) | All (shown when tracked users are configured) |

Filters can be combined. Click **Reset all** to clear all active filters at once.

### Dependency Dashboard Toggle

The **Show Dep Dashboard** button controls whether the Renovate "Dependency Dashboard" issue appears in the list. The Dependency Dashboard issue is hidden by default. This setting applies across all repos.

### Issues Sorting

Sort by: Repo, Title, Author, Comments, Created, Updated (default: Updated, descending).

### Ignored Items

Each issue row has an ignore button (visible on hover). Ignored items are hidden from the list. To restore ignored items, click the **Ignored** badge in the toolbar, which lists all currently ignored items with an option to unignore each one. Ignored items are automatically pruned after 30 days.

---

## Pull Requests Tab

### Status Indicators

Each PR row displays several indicators:

#### Check Status Dot

A small colored dot shows the aggregate CI status for the PR's latest commit:

| Color | Meaning |
|-------|---------|
| Green (solid) | All checks passed |
| Yellow (pulsing) | Checks in progress |
| Amber (solid) | Checks pending human action (e.g., `/ok-to-test` or environment approval) |
| Yellow (ringed/muted) | Checks pending condition (queued or waiting on branch rules/merge queue) |
| Red (solid) | Checks failing |
| Yellow/faded (solid) | Checks blocked by merge conflict |
| Gray (solid) | No checks |

The dot links to the PR's checks page on GitHub. When checks are paused on human action or a pending condition, the PR row also displays an inline `Pending action` or `Pending condition` badge (in both comfortable and compact density across the Pull Requests and Tracked tabs).

CI systems that report through commit statuses rather than GitHub check runs (for example Jenkins, CircleCI, Buildkite, or Prow) mark a status as `pending` both while a build runs and while it waits on a condition, and GitHub's summary counts can't tell those apart. The app shows these as `Pending condition`. They are still re-checked every hot-poll cycle for the first 3 minutes of each pending stretch (see [Hot Poll](#hot-poll)), and the full refresh picks up the result after that.

#### Review Badges

| Badge | Meaning |
|-------|---------|
| Approved | At least one approving review, no blocking reviews |
| Changes requested | At least one reviewer requested changes |
| Needs review | Review has been requested but not yet submitted |
| Dismissed | Previously submitted review was dismissed |

#### Auto-Merge Badge

When GitHub auto-merge is enabled on a pull request, a read-only `auto` badge appears next to the review badge (in both comfortable and compact density across the Pull Requests, Dependencies, and Tracked tabs). Hover or focus the badge to view the configured merge method (`merge`, `squash`, or `rebase`).

#### Merge Queue Badge

When a pull request is in a GitHub merge queue, a badge next to the auto-merge badge shows its place in line, in both densities across the Pull Requests, Dependencies, and Tracked tabs. Click it to open the queue on GitHub, or hover or focus it for details such as `Number 3 of 5 in the merge queue, 15 of 17 checks finished`.

| Badge | Meaning |
|-------|---------|
| `Queue 3 of 5` | Third of five pull requests in the queue |
| `Queue #3` | Third in the queue, but the whole queue isn't loaded. Clicking opens the pull request |
| `Queue: conflict` | Conflicts with the base branch or a pull request ahead of it |
| `Queue: checks failed` | Checks failed on the merge group |
| `Queue: can't merge` | GitHub can't merge it as it is |

In compact density the badge shows only the position (`Q3`), in red when something is wrong. A failed check that isn't required doesn't turn the badge red.

Whole queues are loaded for pull requests you opened, added to the queue, or [track](#tracked-items), for up to 20 queues at a time, starting with those that hold your own. Other queued pull requests show `Queue #3`.

If your token can't read a repository's merge queue (for example `acme/widgets`), a warning in the notification drawer names the repository. It clears once the queue can be read.

#### Draft Badge & Mark Ready Action

Draft pull requests display a `Draft` badge (`D` in compact mode) across the Pull Requests, Dependencies, and Tracked tabs. When you are the author of an open draft PR, the badge is interactive and uses a two-step confirmation to mark the PR ready for review on GitHub:
1. Click **Draft** (or **D**) once to arm confirmation (**Ready?**). The confirmation state resets automatically after 4 seconds, on Escape, or when focus leaves the badge.
2. Click **Ready?** to execute `markPullRequestReadyForReview` on GitHub and transition the PR out of draft status.

Draft PRs authored by other users render as a read-only indicator.

#### Inline Approve Action

Open, non-draft pull requests not authored by you show an **Approve** button next to the pull request title on hover when branch protection requires a review (`Review needed`) or when a review has been requested of you or your team (unless you have already approved the PR without a fresh re-request). The **Approve** button is hidden when CI checks are failing (`checkStatus === "failure"`) or while the app is still re-fetching the PR's CI check status after a partial sync (`checkStatusStale`); it reappears once the next refresh or hot poll restores the check status.

Approval uses a two-step inline confirmation to prevent accidental clicks:
1. Click **Approve** once to arm confirmation (**Confirm?**, or **Confirm (auto)** when auto-merge is enabled on the PR). The confirmation state resets automatically after 4 seconds, on Escape, or when focus leaves the button.
2. Click **Confirm?** (or **Confirm (auto)**) to submit an `APPROVE` review bound to the PR's current head commit SHA (`commitOID`). If new commits were pushed since the last refresh, GitHub rejects the stale approval and the dashboard triggers a refresh.

#### Size Badges

PR size is computed from total lines changed (additions + deletions):

| Badge | Total lines changed |
|-------|---------------------|
| XS | Less than 10 |
| S | 10 to 99 |
| M | 100 to 499 |
| L | 500 to 999 |
| XL | 1,000 or more |

The size badge links to the PR's file diff on GitHub.

#### Role Badges

Shows your involvement in the PR: **Author**, **Reviewer**, **Assignee**, or **Involved** (for items in upstream repos where you have no direct role).

### Pull Requests Filters

| Filter | Options | Default |
|--------|---------|---------|
| Scope | Involves me / All activity | Involves me |
| Role | All / Author / Reviewer / Assignee | All |
| Review | All / Approved / Changes / Needs review / Mergeable | All |
| Status | All / Draft / Ready | All |
| Checks | All / Passing / Failing / Running / Pending action / Pending condition / Conflict / Blocked / No CI | All |
| Size | All / XS / S / M / L / XL | All |
| User | All / (tracked user logins) | All (shown when tracked users are configured) |

**Mergeable** in the Review filter matches PRs that are approved or have no review requirement (equivalent to "safe to merge from review standpoint").

**Blocked** in the Checks filter matches PRs with failing checks or a merge conflict.

### Pull Requests Sorting

Sort by: Repo, Title, Author, Checks (failing → conflict → pending action → running → pending condition → passing → none), Review, Size, Created, Updated (default: Updated, descending).

---

## Actions Tab

The Actions tab is enabled by default. You can disable it in **Settings > GitHub Actions > Show Actions tab**. Disabling it hides the tab, skips all workflow run API calls (saving REST API rate limit budget), suppresses workflow run notifications, and hides the "actions running" count from the summary strip. Custom tabs based on Actions are also hidden when disabled. Re-enabling restores the tab immediately; workflow run data refreshes on the next poll cycle.

### Workflow Grouping

Workflow runs are grouped first by repository, then by workflow name. Each workflow group shows its most recent runs up to the configured limit (default: 3 runs per workflow, up to 5 workflows per repo). Collapsed repository headers and workflow summary cards display counts and status accents for passing, failing, running, `pending action` (such as deployment or environment approval gates), and `pending condition` (queued, pending, or requested runs), and individual run rows show matching status icons and duration labels (`running...`, `pending action`, `pending condition`).

### Pagination

When your repos hold more workflows than fit on one page, the Actions tab paginates just like Issues and Pull Requests, using the same **Items per page** setting. The page size counts workflows, not individual runs, and a repository is never split across pages. Changing a filter or toggling **Show PR runs** returns you to the first page, and **Expand all** / **Collapse all** apply to every page.

### Show PR Runs

By default, runs triggered by pull request events are hidden to reduce noise. Toggle **Show PR runs** to include them. This preference is saved across sessions.

### Actions Filters

| Filter | Options | Default |
|--------|---------|---------|
| Result (Conclusion) | All / Success / Failure / Cancelled / Running / Pending action / Pending condition / Other | All |
| Event | All / Push / Pull request / Schedule / Workflow dispatch / Other | All |

---

## Dependencies Tab

The Dependencies tab is a built-in tab that groups dependency bot PRs separately from your regular Pull Requests view. It appears automatically when the app detects dependency bot PRs in your tracked repos and is enabled in **Settings > Dependencies**.

### Auto-Detection

The tab uses a multi-layer detection pipeline to identify dependency PRs:

1. **Known bot logins** — PRs from known dependency bots (dependabot[bot], renovate[bot], snyk-bot, depfu[bot], pyup-bot, scala-steward, mend-renovate-bot) are detected automatically.
2. **Tracked bot users** — any user added to your tracked users list with type "bot" in Settings is also detected.
3. **Branch name prefix** — branches starting with `dependabot/`, `renovate/`, `snyk-fix-`, `snyk-upgrade-`, or `pyup-update-` are flagged as dependency updates.
4. **Title pattern** — PR titles matching common dependency update patterns (e.g., "Bump X from Y to Z", "chore(deps): ...", "[Snyk] ...") are detected.
5. **Label match** — PRs with the `dependencies` label are included.

Dependency PRs claimed by the Dependencies tab are excluded from the standard Pull Requests tab and any custom tabs with exclusivity enabled. The tab title shows the current count of open dependency PRs. This exclusivity still applies to repos you've excluded from the Dependencies tab — their dependency PRs disappear entirely rather than reappearing in Pull Requests.

### Status Grouping

Unlike the Pull Requests tab (which groups by repo), the Dependencies tab groups items by their update status:

| Group | Criteria |
|-------|----------|
| **Mergeable** | CI passing (or no CI configured), not a draft, and no changes requested — ready to review or merge |
| **Pending Rebase** | PR has the configured rebase label — waiting for the bot to rebase |
| **Needs Action** | Failing, running, pending-action, or pending-condition CI checks, check status still being fetched by the app, merge conflicts, draft PR, or changes requested — rows display explicit reason badges (`Failing checks`, `Merge conflict`, `Checks running`, `Pending action`, `Pending condition`, `Checking status`, `Draft`, `Changes`) |
| **Stale** | PR has not been updated in over 14 days — may need a rebase or manual review |

Reason badges reflect each PR's current state, so the same badges also appear on rows in the **Pending Rebase** and **Stale** groups. On initial load, and during a refresh in which no PR's details have loaded yet, `Checking status` is withheld on dependency PRs without details, to avoid a flash of the badge on every row.

Within each group, PRs are sorted by repository name, then update category (maintenance, pin, digest, patch, minor, major), then update date.

### Abandoned Dependencies

If a Renovate Dashboard issue is detected in one of your tracked repos, abandoned dependency entries from its "Abandoned" section are shown as pill badges on matching PR rows. Each pill links directly to the Renovate Dashboard issue so you can investigate further.

The parser reads the Renovate Dashboard issue body to extract package names from the abandoned dependencies table and caches the parsed entries in `localStorage` (`github-tracker:dashboard-bodies`) keyed by issue `updatedAt`, so page reloads display `Abandoned` badges immediately without re-fetching unchanged Renovate Dependency Dashboard issue bodies. Repos excluded from the Dependencies tab (see Dependencies Settings below) are skipped for abandoned-package detection too — their Renovate Dashboard issue is never checked.

### Dependencies Settings

Go to **Settings > Dependencies** to configure:

| Setting | Default | Description |
|---------|---------|-------------|
| Enable Dependencies tab | On | Show or hide the tab. When disabled, dependency PRs appear in the standard Pull Requests tab. |
| Rebase label | `rebase` | PRs with this label are shown with a "Rebasing" indicator in the Dependencies tab. Change to match the label name your dependency bot uses to signal rebase-needed status. |
| Excluded repos/orgs | (none) | Hide specific repos or entire orgs from the Dependencies tab — including their Renovate Dashboard "Abandoned" package badges. Picked from your selected, upstream, and monitored repos. Excluding an org covers all repos under it, including ones added later. Regular issues, pull requests, and workflow runs for excluded repos are unaffected — only their dependency-bot PRs are hidden, and those don't reappear in Pull Requests either. |

### Dependencies Filters

| Filter | Options | Default |
|--------|---------|---------|
| Update type | All / Major / Minor / Patch / Digest | All |
| Bot | All / (detected bot logins) | All (shown when multiple bots are active) |

The update type filter reads the PR title for SemVer version bump signals (e.g., `1.x → 2.x` = Major). PRs with titles that do not contain recognizable version patterns are grouped under the currently active filter if it is set to All.

---

## Multi-User Tracking

You can track another GitHub user's issues and PRs alongside your own. Go to **Settings > Tracked Users**, enter a GitHub username, and click **Add**. The app validates the username against the GitHub API before saving.

- Tracked user items appear in the same Issues and Pull Requests tabs, mixed with your own items.
- Each item shows small avatar badges indicating which tracked users it was surfaced by.
- When multiple users are tracked, a **User** filter chip appears on the Issues and Pull Requests tabs, letting you view activity for one user at a time.
- Both regular GitHub users and bot accounts (e.g., `renovate[bot]`) can be tracked. Bot accounts are labeled with a "Bot" badge in the Tracked Users section.

**API usage note:** Each tracked user adds one GraphQL search query per poll cycle for every group of up to 20 repos it searches (your selected and upstream repos, excluding monitor-all repos), so tracking users across many repos multiplies the number of searches. Tracked bot accounts entered without the `[bot]` suffix search both login forms at first; once only one form returns results, the app remembers it for 30 minutes (a manual **Refresh** re-checks both). At 3 or more tracked users, a warning appears in Settings. The hard cap is 10 tracked users.

---

## Monitor-All Mode

Normally, the dashboard shows only issues and PRs that involve you (or a tracked user). Monitor-all mode shows every open issue and PR in a specific repo — regardless of whether anyone you track is involved.

**How to enable:** In **Settings > Repositories**, expand the repo panel. Each repo has an eye icon toggle. Enabling it adds the repo to the monitored list (maximum 10 monitored repos).

**Effect on display:** Repo groups for monitored repos show a **Monitoring all** badge in their header. In "Involves me" scope, monitored repo items are shown when you are the author, assignee, or reviewer; switch to "All activity" to see all monitored repo items. Monitored repo items bypass the User filter.

Upstream repos cannot be monitored (only selected repos are eligible).

---

## Upstream Repos

Upstream repos are repositories that you contribute to but do not own — for example, open-source projects you have pull requests in.

**Auto-discovery:** The app discovers upstream repos automatically by searching for issues and PRs involving you across GitHub (not limited to your selected repos). Discovered repos appear in **Settings > Repositories** under "Upstream repos" and are added to issue and PR fetches.

**Manual management:** You can add or remove upstream repos manually in the Settings repo panel.

Upstream repos are included in Issues and Pull Requests fetches but excluded from the Actions tab, since workflow run access requires explicit repo permissions.

---

## Refresh and Polling

### Full Refresh

The dashboard polls GitHub at a configurable interval (default: **5 minutes**). Each full refresh fetches all issues, PRs, and workflow runs. You can trigger a manual refresh by clicking the refresh button in the toolbar.

PR enrichment queries (reviewer lists, CI check rollups, merge conflict status, and line-change counts) run in 25-PR batches. If GitHub's GraphQL API is slow, returns a server error, or the request fails outright (`Failed to fetch`, which is how GitHub gateway timeouts appear in the browser), a failing batch is split in half repeatedly until batches are 6 PRs or fewer, then a lightweight fallback query fills in everything except CI check and merge-conflict status. Once a second batch in the same refresh fails before any PR's full details have loaded, later failing batches skip splitting and go straight to the fallback. Searches for your own and tracked users' items run in groups of up to 20 repos, and only a couple of repo groups are searched at once (for you and for each pair of tracked users) to stay under GitHub's burst limits, so with many selected repos the first results can take a few extra seconds to appear. Dependency PR and Renovate Dashboard body fetches also run in 25-node batches and split failing batches the same way (except after the 45-second safety timeout); any items still failing are retried once a 5-minute cooldown passes. Body fetches skipped during a [secondary rate limit](#secondary-rate-limits) pause aren't treated as failures and are retried on the next refresh after the pause. Settled PR enrichments — where CI checks are in a terminal state (not `running`, `waiting`, or `pending`) and the PR's `updatedAt` timestamp is unchanged — are cached in memory for your refresh interval plus one minute (at least 3 minutes), so a settled PR skips the enrichment query on the next automatic poll and is re-fetched on the one after (the cache is also invalidated automatically when repository events or PR actions occur). Changes that don't update a PR's `updatedAt` — such as a CI re-run, or a merge conflict caused by new commits on its base branch — aren't picked up while the cached entry is valid, so such a PR can show its previous check or merge status (including the **Approve** button) for up to about two refresh intervals. Clicking the manual **Refresh** button always bypasses this cache.

A subtle amber **Partial sync** indicator appears next to the Refresh button, while cached PR details are retained, when PR enrichment fails during a refresh and either leaves any PR without details or with unverified CI check status, or is rejected outright by GitHub (for example, a permissions error); otherwise it appears once enrichment failures persist across 3 consecutive polls. PRs whose CI check status couldn't be verified — filled in by the lightweight fallback query, changed (new `headSha` or `updatedAt`) during a degraded backfill, or forks whose CI lookup failed — have their check status cleared (`checkStatusStale`) rather than carried forward: they show `Checking status`, hide **Approve**, and are resolved automatically by the next hot-poll cycle or successful refresh. The indicator clears on the next full refresh whose PR enrichment succeeds, unless a search failure in that refresh leaves a PR still in this unverified state.

Setting the interval to **Off** disables automatic polling; manual refresh still works.

A ±30 second jitter is applied to the refresh interval to avoid synchronized API spikes from multiple browser tabs.

### GitHub Status Checks

Each full refresh also checks GitHub's own status page for outages affecting Actions, API Requests, Git Operations, Issues, or Pull Requests. This is a single lightweight, unauthenticated request and does not count against your GitHub API rate limit. It follows the same schedule as the full refresh — including the same visibility-based pausing — rather than running on its own timer.

When `githubstatus.com` reports a partial or major outage on **API Requests**, background syncs (full poll, hot poll, and events poll) pause automatically while status checks continue so syncing resumes as soon as GitHub recovers (even when automatic refresh is set to **Off**). Clicking the manual **Refresh** button bypasses the pause.

During an active **API Requests** outage, `401` session expiration is also suspended for up to 30 minutes while you are on the dashboard — a notification with a **Sign in again** link lets you re-authenticate manually if your token was actually revoked. If you open or reload the app during an API outage and startup verification hits repeated `401` responses, the app routes to the login page while keeping your saved token in browser storage so reloading after GitHub recovers restores your session automatically (or you can sign in again immediately if your token was revoked).

### Secondary Rate Limits

Besides your hourly request budget, GitHub applies *secondary* rate limits that throttle bursts of requests (for example, many searches at once) and answer with HTTP `403` or `429`. When the app hits one, it pauses background syncing for that API until the cooldown ends (actions you take, such as **Approve**, aren't blocked). GraphQL requests (searches, PR enrichment, body fetches, hot-poll PR status) and REST requests (workflow runs, the events feed) are tracked separately, so a pause on one API doesn't block requests that only need the other — for example, the hot poll keeps checking in-progress workflow runs during a GraphQL pause.

- **How long:** The pause lasts as long as GitHub's `Retry-After` header asks. When GitHub gives no wait time, the app waits 1 minute and doubles the wait for each consecutive limit (up to 15 minutes) until a request succeeds again. The pause is remembered for the browser tab, so reloading the page doesn't end it early; signing out clears it.
- **Background syncs pause:** While GraphQL is paused, the full refresh is skipped. The events poll pauses during either kind of pause (new activity it finds is picked up after the pause instead of being missed). The hot poll skips only the paused API's requests. A refresh runs automatically as soon as the pause ends — even when automatic refresh is **Off** — and regular polling continues on its usual schedule. If you reload the page during a pause, the dashboard shows a notification with the time remaining instead of new data until then.
- **Manual Refresh doesn't bypass it:** Clicking **Refresh** during a GraphQL pause sends no requests, leaves the automatic schedule unchanged, and shows how long until a refresh is available — GitHub asks clients not to retry before the wait time passes.
- **Your data stays visible:** If a refresh is cut short by a secondary limit, the dashboard keeps the items it loaded earlier from repos you still track instead of replacing them with partial results, and doesn't auto-remove tracked items. For workflow runs, earlier runs are kept only for repos that returned none. Because some of those kept items may have closed in the meantime, this lasts for at most 3 interrupted refreshes in a row; after that the dashboard shows only what was fetched until a refresh completes.
- **One notification:** All the parts of a refresh skipped by a secondary limit are summarized in a single rate-limit notification instead of one per repo group.

### Hot Poll

A second, faster poll loop runs alongside the full refresh specifically for in-flight items. It targets:

- **PRs with actively running (`running`) or stale (`checkStatusStale`) CI checks** — re-checks status until checks leave the running state (plus a 60-second window after an inline `Approve` or `Ready?` action to catch newly triggered workflows). PRs in `pending` (`Pending condition`) are re-checked for up to 3 minutes from when they were first seen pending on their current commit, which covers jobs waiting for a runner and gaps between dependent jobs; after that, PRs parked on a condition (such as review or draft status) wait for the next full refresh. A new commit or a return to `running` starts a fresh 3-minute window. PRs paused in `waiting` (`Pending action`) are not hot-polled. For PRs from forks whose CI runs only in the fork, the status is read from the fork's head commit, the same source the full refresh uses.
- **In-progress or queued workflow runs** — re-checks until the run completes or pauses on an environment approval gate (`waiting`), using conditional requests (`ETag` / `304 Not Modified`) so unchanged runs do not consume REST rate-limit budget

Default interval: **30 seconds** (configurable from 10 to 120 seconds in Settings).

While the hot poll is active, a subtle shimmer animation appears on affected PR rows. When a status changes, the row flashes briefly to draw attention.

The hot poll pauses automatically when the browser tab is hidden (since visual feedback has no value in a background tab).

Hover the rate limit display in the dashboard footer to see detailed remaining counts for the Core and GraphQL API pools, plus the reset time.

### Merge Queue Poll

Merge queue badges update every **CI status refresh** interval (30 seconds by default), but never more often than every **30 seconds**. The poll runs only while an open pull request targets a branch with a merge queue, and re-checks up to 100 of those each time.

- **Each poll** costs at most 6 GraphQL points per 30 seconds.
- **Each full refresh** also looks for new queues: 1 point per 50 open pull requests, plus 1 point per 25 repositories. Repositories without a merge queue are skipped for the next 30 minutes.

When requests fail, the badges keep their last known state and the poll slows down to at most 8 times its interval. It sends no requests during an **API Requests** outage or a GraphQL [secondary rate limit](#secondary-rate-limits) pause.

### Events Poll

A lightweight poll runs every **60 seconds** to detect new activity across all your tracked repos. Instead of re-fetching all issues, PRs, and workflow runs, it checks your recent GitHub events (pushes, PR updates, issue comments, etc.) and compares event IDs against the last seen ID.

When new events are detected, the dashboard immediately runs **targeted refreshes** for only the affected repos — so a push to `my-org/api-server` refreshes just that repo's data, not everything.

The events poll uses about **1 REST request per cycle** (~1% of your hourly rate-limit budget). If you have a high volume of recent activity (100+ events per cycle), it automatically fetches up to 3 pages to avoid missing older events.

### Tab Visibility Behavior

When the tab is hidden:

- The **hot poll always pauses** (it provides only visual feedback).
- **Merge queue badges** stop their 30-second poll and follow the **Background refresh** interval instead, in the one tab that keeps refreshing (see the next point). Other hidden tabs update their badges when you return to them.
- When **browser notifications are enabled** and **Refresh interval** is not **Off**, **one open dashboard tab** keeps refreshing in the background at your **Background refresh** interval (and continues running the lightweight events poll). If that tab is frozen or becomes unresponsive, another open dashboard tab automatically takes over.
- All other hidden dashboard tabs pause both the full refresh and the events poll to avoid duplicate API requests.
- Hidden tabs other than that single active tab never send browser notifications, while a tab you are actively viewing notifies for anything it detects. If you navigate away from the dashboard (for example, to **Settings**), that tab pauses background checks until a dashboard tab is open again.

When you return to a tab that has been hidden for more than 2 minutes (and another tab has not already refreshed recently), the dashboard waits a brief 2-second grace period (so the OS network connection can stabilize after waking from sleep) before firing a catch-up full refresh regardless of where the timer is in its cycle. If another tab already refreshed in the background while this tab was hidden, returning applies that saved snapshot right away without an extra network request. Automatic refreshes also pause while the browser is offline and resume automatically once connectivity returns.

---

## Notifications

### Notification Drawer

The bell icon in the header opens the notification drawer, which shows API errors, rate limit warnings, and other system messages. Notifications are dismissed automatically when the underlying condition clears on the next poll cycle.

Transient single-cycle PR enrichment blips are absorbed silently when cached PR details are available. Under the same conditions that show the **Partial sync** indicator (see [Full Refresh](#full-refresh)), a silent warning entry is logged to the Notification Drawer without popping a disruptive toast. Dependency PR and Renovate Dashboard body fetches similarly use 25-node batches with adaptive binary splitting and log a silent warning to the Notification Drawer only after 3 consecutive failing fetch cycles. For notifications that do trigger a toast, repeated identical toasts for the same source are rate-limited to once per 15 minutes.

### GitHub Outage Notifications

When a GitHub outage affecting a tracked service starts, a toast appears and an entry is added to the notification drawer. A second notification confirms it once the outage resolves. These always appear via the in-app toast and drawer — they are not part of the **Desktop Notifications** toggles below and cannot be disabled.

If `401` responses occur during an active **API Requests** outage, session expiration is suspended for up to 30 minutes and a warning notification with a **Sign in again** link is shown in case your token was revoked.

For Personal Access Token users who have configured a **Token expiration reminder**, escalating notifications with an **Update PAT in Settings** link appear at 7 days, 3 days, 1 day/today, and after expiration. Dismissing a reminder suppresses that tier while still escalating when the next threshold is reached.

### Desktop Notifications

Desktop notifications are disabled by default. To enable them:

1. Go to **Settings > Notifications**.
2. Click **Grant permission** and allow notifications in the browser prompt.
3. Toggle **Enable notifications** on.

Per-type toggles (all default to on when notifications are enabled):

| Toggle | What triggers a notification |
|--------|------------------------------|
| Issues | New issues are opened in your tracked repos |
| Pull Requests | New PRs are opened or updated |
| Workflow Runs | Workflow runs complete |

**Background refresh:** When browser notifications are enabled, you can choose how often a hidden dashboard tab checks for new activity under **Settings > Notifications > Background refresh** (options: **5**, **10**, **15**, **30**, or **60 minutes**; default **5 minutes**). Background checks are best-effort: browsers may delay or pause hidden tabs, so alerts can arrive late, and notifications only work while at least one GitHub Tracker tab is open on the dashboard. When **Refresh interval** is set to **Off**, background checks are turned off too and the **Background refresh** control is disabled.

---

## Tracked Items

The Tracked tab lets you pin issues and PRs into a personal TODO list that you can manually reorder by priority.

**Enabling:** Go to **Settings > Tabs** and toggle **Enable tracked items**. A fourth **Tracked** tab appears on the dashboard.

**Pinning items:** On the Issues and Pull Requests tabs, hover over any row to reveal a bookmark icon. Click it to pin the item to your tracked list. Click it again to unpin. The bookmark appears filled and highlighted on tracked items.

**Tracked tab:** Shows your pinned items in a flat list (not grouped by repo). Each item shows a repo badge, a type badge (Issue or PR), and uses live data from the poll cycle — labels, comments, and timestamps stay current. Tracked PRs display the same metadata as the Pull Requests tab: review status, size badge, check status dot, draft indicator, and role badge. Tracked issues show a role badge (author/assignee). In compact density, the repo badge abbreviates to just the repo name (hover for the full owner/repo). Items whose repo is no longer being polled show a minimal fallback row with stored metadata. PRs being hot-polled show a shimmer animation and a spinner in the left margin.

**Reordering:** Use the chevron buttons on the left side of each row to move items up or down. Items slide smoothly into their new position.

**Auto-removal:** When a tracked issue is closed or a tracked PR is merged, it is automatically removed from the list. Closure is detected by absence from the `is:open` poll results, so items from a selected repository that is archived or deleted on GitHub (or that you lose access to) are also removed. For PRs detected as closed by the hot poll, removal happens within seconds. Auto-removal is suspended when the API returns errors (e.g., rate limiting) to prevent false pruning.

**Relationship to other features:** The Tracked tab bypasses the org/repo filter — it always shows all your pinned items regardless of which repo filter is active. Ignoring an item from the Issues or Pull Requests tab also removes it from the tracked list. The tracked list is preserved when tracking is disabled and restored when re-enabled.

---

## Repo Pinning

Each repo group header has a pin (lock) control, visible on hover on desktop and always visible on mobile. Pinning a repo keeps it at the top of the list regardless of sort order or how recently it was updated. Pinned repos remain visible even when filters exclude all their items — they appear as compact, de-emphasized rows with the repo name and pin controls still accessible.

- Click the pin icon to pin a repo to the top.
- Click it again to unpin.
- Use the up/down arrows (visible when pinned) to reorder pinned repos relative to each other.

Pin state is per-tab — pinning a repo on the Issues tab does not pin it on Pull Requests or Actions. Each tab maintains its own independent pin list and ordering.

---

## MCP Server Integration

The MCP (Model Context Protocol) server lets AI clients like Claude Code and Cursor query your dashboard data — open PRs, issues, failing CI — without leaving the editor.

MCP access is fully opt-in. Nothing is exposed unless you explicitly run the standalone server or enable the WebSocket relay in Settings.

### Standalone mode

Run the MCP server with a GitHub token for direct API access:

```bash
GITHUB_TOKEN=ghp_... npx github-tracker-mcp
```

This works without the dashboard open. The server fetches data directly from GitHub using the token. See the [MCP server README](https://github.com/gordon-code/github-tracker/tree/main/mcp) for Claude Code configuration and the full tool reference.

### WebSocket relay mode

For richer data without extra API calls, connect the MCP server to the running dashboard:

1. Open **Settings > MCP Server Relay**
2. Toggle **Enable relay** on
3. The status indicator shows "Connected" when the MCP server is running and linked

When connected, the MCP server receives live dashboard data over a local WebSocket connection (`ws://127.0.0.1:9876`). This provides the same enriched data you see in the dashboard — GraphQL-sourced review decisions, check statuses, and reviewer lists — without consuming additional API quota.

The relay falls back to direct GitHub API calls automatically when the dashboard is closed. Set `GITHUB_TOKEN` even when using the relay as a safety net — without it, all tool calls fail if the relay disconnects.

### Available tools

| Tool | What it returns |
|------|----------------|
| `get_dashboard_summary` | Counts: open PRs, open issues, failing CI, PRs needing review, approved but unmerged |
| `get_open_prs` | Open PRs with CI status, review decision, size, reviewers |
| `get_open_issues` | Open issues across tracked repos |
| `get_failing_actions` | In-progress or recently failed workflow runs |
| `get_pr_details` | Full details for a specific PR |
| `get_rate_limit` | Current GitHub API quota |

---

## Jira Cloud Integration

GitHub Tracker can optionally connect to Jira Cloud to show you assigned issues, detect Jira issue keys referenced in GitHub items, and let you bookmark Jira issues alongside GitHub items in the Tracked tab.

The integration is opt-in and requires a Jira Cloud account. It can be enabled and disabled at any time from Settings.

### Jira Prerequisites

**Atlassian account:** You need a Jira Cloud account with access to at least one Jira site.

**OAuth app (if using OAuth):** The app must be configured with a registered Atlassian OAuth 2.0 (3LO) client ID. If you are running your own deployment, register an app at [developer.atlassian.com](https://developer.atlassian.com/console/myapps/) with:
- **Classic scopes:** `read:jira-work`, `read:jira-user`
- **Callback URLs:** `https://your-domain/jira/callback` and `http://localhost:5173/jira/callback` (for local dev)
- Set `VITE_JIRA_CLIENT_ID` in `.env` and provision `JIRA_CLIENT_ID` + `JIRA_CLIENT_SECRET` as Worker secrets (see [Deployment](#jira-production-secrets)).

**API token (if not using OAuth):** Generate one at [id.atlassian.com/manage-profile/security/api-tokens](https://id.atlassian.com/manage-profile/security/api-tokens). Use **Create API token** (not "Create API token with scopes") — this type inherits your account's full access to Jira projects. The app uses the token read-only: it searches for assigned issues and fetches issue details.

### Connecting via OAuth

OAuth is the recommended method. It gives the app short-lived access tokens refreshed automatically and does not require you to copy credentials.

1. Go to **Settings > Jira Cloud Integration**
2. Click **Connect with Jira**
3. You will be redirected to Atlassian's consent screen — authorize the requested scopes (`read:jira-work`, `read:jira-user`)
4. If your account has access to multiple Jira sites, a site picker appears — select the site you want to use
5. You are redirected back to Settings with the integration active

The integration label shows "OAuth" and displays the connected site name and URL.

### Connecting via API Token

Use this method if OAuth is unavailable (e.g., your organization does not allow third-party OAuth apps).

1. Go to **Settings > Jira Cloud Integration**
2. Click **Use API token** to switch modes
3. Enter your Atlassian account **email**, your **API token**, and your **site URL** (e.g., `https://myorg.atlassian.net`)
4. Click **Connect** — the app auto-discovers your Jira Cloud ID from the site URL, then validates the credentials against the Jira API
5. On success the integration activates. The API token is encrypted server-side (AES-256-GCM) before storage; the plaintext token is never saved in the browser

The integration label shows "API Token" and displays the connected site name and URL.

To rotate or replace your API token at any time — or after a token expires — without disconnecting: go to **Settings > Jira Cloud Integration > Auth method** and click **Replace**. Your stored Atlassian email is pre-filled (and can be edited if needed) while your connected site, custom fields, custom scopes, issue key detection setting, and custom issue order remain preserved. Paste the new API token and click **Replace token** — the new token is validated against Jira and encrypted before replacing the old one.

### Issue Key Detection

When issue key detection is enabled, the app scans GitHub issue and PR titles (and PR branch names) for Jira issue key patterns (e.g., `PROJ-123`, `TEAM-42`) after each full data refresh. Matched keys are looked up in Jira and displayed as inline badges on the GitHub item rows showing the issue key, status, and a color indicating status category (blue = new, yellow = in progress, green = done).

Clicking a badge opens the Jira issue in a new tab.

Toggle: **Settings > Jira Cloud Integration > Auto-detect Jira keys** (visible only when connected).

Keys must be uppercase (e.g., `PROJ-123`), 2–10 capital letters followed by a dash and a number. Lowercase patterns are not matched.

### Jira Assigned Tab

When Jira is connected, a **Jira** tab appears in the tab bar. It shows all open Jira issues assigned to you (via `assignee = currentUser() AND statusCategory != Done`), fetched in the same 5-minute poll cycle as GitHub data.

**Filters:** Status category (New, In Progress) and priority (Highest through Lowest) filters are available in the filter popover.

**Grouping:** Issues are grouped by Jira project key, similar to how GitHub items are grouped by repo — except when Custom order is active (see below), which shows one flat list.

**Custom order:** By default, issues show in one flat list across all projects, ranked in whatever order you've arranged them (each row shows its project as a small badge). Use the up/down arrows on each row to move it — moves work across page boundaries and the page view follows the row. Arrows are only enabled while viewing "Assigned to me" with no status/priority filter applied (your arrangement is still visible otherwise, just not editable from that view). Pick any other option from the sort dropdown to switch to grouped/sorted display instead; a small "Custom order" button next to the dropdown switches back. Project group locking (pinning a project to the top) is only available in grouped views.

**Pagination:** Client-side over up to 100 fetched issues.

**Polling:** Jira issues refresh after each full GitHub poll cycle. There is no hot poll for Jira — issues update every 5 minutes.

If your Jira OAuth session or API token expires, the **Jira Assigned** tab remains visible with an **Expired** warning badge while preserving your connected site, custom fields, custom scopes, issue key detection setting, and custom sort order. Both the warning toast and the notification drawer include a clickable **Open Jira settings** link (also shown inside the expired tab callout) that jumps directly to **Settings > Jira Cloud Integration** — and automatically opens the token replacement form for API token users.

### Configuring Custom Fields

You can choose up to 10 Jira custom fields to display in the expandable detail panel on the Jira Assigned tab. System fields (status, priority, assignee, etc.) are always shown and are not part of this list.

1. Go to **Settings > Jira Cloud Integration > Configure fields**
2. Search or scroll through the list of available custom fields for your Jira site
3. Select up to 10 fields — selected fields are highlighted and checked
4. Click **Save**

Selected fields appear in the expandable detail panel when you click a Jira issue row on the Jira tab. If no custom fields are configured, the detail panel shows only the system fields.

Changes take effect on the next poll cycle (up to 5 minutes).

### Configuring Custom Scopes

You can add custom scope options to the Jira tab's scope dropdown by selecting user-type fields. Each selected field adds a new scope option alongside the built-in ones ("Assigned to me", "Created by me", "Watching").

For example, selecting an "Architect" user field adds an "Architect" option to the scope dropdown, which shows Jira issues where the Architect field is set to your account (`Architect = currentUser()`).

1. Go to **Settings > Jira Cloud Integration > Configure scopes**
2. Search or scroll through the list of available user-type fields (only fields where `= currentUser()` is valid JQL are shown)
3. Select any fields you want to use as scope options
4. Click **Save**

Custom scopes are independent of custom fields — a field can be selected for both display in the detail panel and as a scope option.

### Bookmarking Jira Issues

From the Jira Assigned tab, click the **pin icon** on any issue to add it to the Tracked tab alongside your pinned GitHub items.

Pinned Jira items show the issue key (linked), summary, status, and project group. They are removed automatically from the Tracked tab when the issue no longer appears in your assigned list (i.e., it was reassigned, resolved, or marked Done).

To unpin manually, use the remove button on the item in the Tracked tab.

### Disconnecting Jira

Go to **Settings > Jira Cloud Integration > Disconnect**. This clears all stored Jira credentials and tokens from the browser, disables the Jira tab, and removes Jira issue key detection. Pinned Jira items in the Tracked tab are also cleared.

### Jira Production Secrets

For production deployments, provision these Worker secrets via the Cloudflare CLI (`cf`) — do not put them in `.env` or `.dev.vars`:

```bash
pnpm exec cf workers secrets update --type secret_text JIRA_CLIENT_ID
pnpm exec cf workers secrets update --type secret_text JIRA_CLIENT_SECRET
```

Local development uses `.dev.vars` (see `.dev.vars.example`). The Jira Cloud Integration section always appears in Settings. When `VITE_JIRA_CLIENT_ID` is set, both OAuth and API token connection methods are available. When it is absent, only the API token method is shown.

### Troubleshooting Jira

**"Reconnect in Settings" notification appears.**
Your OAuth refresh token has expired (90-day inactivity limit) or your API token expired or was revoked. Your Jira settings (connected site, custom fields, custom scopes, issue key detection, and custom sort order) remain preserved while the **Jira Assigned** tab displays an **Expired** badge. Click **Open Jira settings** in the toast notification, notification drawer, or expired tab callout to jump straight to **Settings > Jira Cloud Integration** — then click **Reconnect** (for OAuth) or use the inline **Replace** / **Replace token** form (for API tokens, which opens automatically) to re-authenticate.

**OAuth button not visible in Settings.**
`VITE_JIRA_CLIENT_ID` is not set or contains an invalid value. Check your `.env` file or deployment configuration. The API token method is always available regardless of this variable.

**"No Jira Cloud sites found" error after OAuth.**
Your Atlassian account does not have access to any Jira Cloud sites. Confirm your account has at least one Jira site in the Atlassian admin portal.

**"Could not look up your Jira site" error when connecting via API token.**
The app auto-discovers your Jira Cloud ID from the site URL. This error means the site URL is unreachable or not a valid Jira Cloud instance. Verify the URL is correct (e.g., `https://yourorg.atlassian.net`) and that the site is accessible.

**Jira badges not appearing on GitHub items.**
Check that **Auto-detect Jira keys** is toggled on in Settings. Keys must appear in issue/PR titles or PR branch names and match the pattern `[A-Z]{2,10}-\d+` exactly (uppercase only).

**"Access denied" error on the Jira Assigned tab (API token mode).**
Your API token may lack the required permissions, or your account may have been removed from the Jira site. Check your app permissions in Atlassian settings. The dashboard preserves your auth state — you do not need to reconnect unless the token itself is revoked.

**Jira disconnects across multiple browser tabs.**
Jira uses rotating refresh tokens — each refresh invalidates the previous token. If two tabs attempt a token refresh simultaneously, one may fail and clear auth in all tabs. Refresh the affected tab or reconnect in Settings. This is a rare timing condition that only occurs when tokens expire in multiple tabs at the same instant.

---

## Settings Navigation

The Settings page organizes its sections into four groups: **Data Sources** (Orgs & Repos, Tracked Users, Refresh, API Usage), **Display** (Appearance, Tabs, Custom Tabs), **Integrations** (GitHub Actions, Notifications, MCP Relay, Jira), and **Account** (Data).

On desktop (1024px+), a sticky sidebar on the left shows a table of contents with all sections grouped and highlighted as you scroll. Click any item to jump to that section. On smaller screens, a dropdown bar appears below the header showing the current section name — tap it to open a section picker.

The header shrinks as you scroll to maximize content space.

## Settings Reference

Settings are saved automatically to `localStorage` and persist across sessions. Changes you make in one browser tab, including dashboard view preferences such as filters, sort order, and expanded groups, are applied to your other open tabs automatically; if two tabs change the same setting at almost the same moment, the later change wins. All settings can be exported as a JSON file via **Settings > Data > Export**. The current build version (`<version>+<commit-sha>`) is shown in **Settings > Data > About** (alongside a **What's new** button and a link to the changelog) and in the dashboard footer, both linking to the GitHub Releases page.

### Config Settings

| Setting | Default | Description |
|---------|---------|-------------|
| Refresh interval | 5 minutes | How often to poll GitHub for new data. Options: 1, 2, 5, 10, 15, 30 minutes, or Off. |
| CI status refresh (hot poll interval) | 30 seconds | How often to re-check in-flight CI checks and workflow runs. Range: 10–120 seconds. |
| Show Actions tab | On | Show the Actions tab and track workflow runs. Disable to skip all workflow run API calls and simplify the dashboard. |
| Max workflows per repo | 5 | Number of active workflows to track per repository. Range: 1–20. Disabled when Actions is off. |
| Max runs per workflow | 3 | Number of recent runs to show per workflow. Range: 1–10. Disabled when Actions is off. |
| Notifications enabled | Off | Master toggle for desktop notifications. |
| Notify: Issues | On | Notify when new issues open (requires notifications enabled). |
| Notify: Pull Requests | On | Notify when PRs are opened or updated (requires notifications enabled). |
| Notify: Workflow Runs | On | Notify when workflow runs complete (requires notifications enabled). Disabled when Actions is off. |
| Background refresh | 5 minutes | How often a hidden dashboard tab checks for new items when notifications are enabled. Options: 5, 10, 15, 30, or 60 minutes. Best-effort (browsers may throttle hidden tabs; requires an open dashboard tab). Disabled when notifications are off or Refresh interval is Off. |
| Theme | Auto | UI color theme. Auto follows system dark/light preference (Corporate for light, Dim for dark). |
| View density | Comfortable | Spacing between list items. Options: Comfortable, Compact. |
| Items per page | 25 | Number of items per page in each tab. Options: 10, 25, 50, 100. |
| Default tab | Issues | Tab shown when opening the dashboard fresh (without remembered last tab). |
| Remember last tab | On | Return to the last active tab on revisit. |
| Enable tracked items | Off | Show the Tracked tab for pinning issues and PRs to a personal TODO list. |
| API Usage | — | Displays per-source API call counts, pool labels (Core/GraphQL), and last-called timestamps for the current rate limit window. Counts auto-reset when the rate limit window expires. Use "Reset counts" to clear manually. |
| MCP relay enabled | Off | Allow a local MCP server to receive live dashboard data over WebSocket. |
| MCP relay port | 9876 | Port for the WebSocket relay connection. Must match the MCP server's `MCP_WS_PORT`. |
| Token expiration reminder | Not set | (PAT sign-in only) Optional local-only expiration date for your PAT that shows an inline status badge and triggers escalating reminders (**Update PAT in Settings**) at 7 days, 3 days, 1 day/today, and expired. |

### View State Settings

These are UI preferences that persist across sessions in your browser. Most of them also travel with an exported settings file — see [View Preferences Are Included Too](#view-preferences-are-included-too) for exactly what's included and what isn't.

| Setting | Default | Description |
|---------|---------|-------------|
| Scope filter (Issues) | Involves me | Whether to show only items involving you or all activity. |
| Scope filter (Pull Requests) | Involves me | Whether to show only items involving you or all activity. |
| Show PR runs (Actions) | Off | Whether to show workflow runs triggered by pull request events. |
| Hide Dependency Dashboard | On | Whether to hide the Renovate Dependency Dashboard issue. |
| Sort preferences | Updated (desc) | Sort field and direction per tab, remembered across sessions. |
| Pinned repos | (none) | Repos pinned to the top of the list, stored per tab independently. |
| Tracked items | (none) | Issues and PRs pinned to the Tracked tab (max 200). |

---

## Exporting and Importing Settings

You can export your configuration to a JSON file and import it back later — on the same machine, a new machine, or an incognito window for testing. Import is available both from the Settings page (when you are already signed in) and from the Login page (before you sign in, so a single file can restore your settings *and* sign you in).

### Exporting

Go to **Settings > Data > Export** and click **Export**. A dialog opens with two choices:

- **Export config only** — downloads `github-tracker-settings.json` immediately: your full configuration (repositories, organizations, tracked users, tabs, refresh interval, notification preferences, Jira display settings, and everything else on the Settings page) plus your view preferences (below), with no credentials.
- **Export with encrypted credentials** — see [Including Encrypted Credentials](#including-encrypted-credentials).

A plaintext export (config only) contains **no credentials**. Your Atlassian email and local PAT expiration reminder (`patExpiresAt`) are also omitted (the email is personally identifiable, and `patExpiresAt` is tied to your local token). Importing a plaintext export restores your settings but does not sign you in — you still authenticate normally, and your local machine's authentication method and PAT expiration date are preserved.

### View Preferences Are Included Too

Every export — plaintext or with credentials — also carries a curated set of view preferences. On import, these are restored automatically alongside your configuration, for whichever GitHub identity that import establishes:

- Jira custom sort order
- Expand/collapse state and pinned/locked repos, per tab
- Tab filters (including per-tab username filters) and custom tab filter values
- Dependency-group expansion state
- The Show PR Runs and Hide Dependency Dashboard toggles
- Your Ignored Items and Tracked Items lists

A few things are deliberately left out:

- Issue/PR **titles and URLs**, and a tracked Jira issue's **status** (e.g. "In Progress"), are never included. On the target machine, tracked GitHub issues/PRs pick up their real title again automatically once the app has fetched their repo's data; tracked Jira issues show a blank title and status, and Ignored items show a blank title, until you interact with them again (re-track or re-ignore) — tracking and ignoring still work either way, since both are keyed by a stable identifier (item ID or Jira key), not the title.
- What DOES travel for those lists — repo names, issue/PR numbers, Jira keys — is plaintext in the export file, the same as the rest of your configuration. So are your saved filter values (per-tab username filters, custom tab filter text).
- The **org/repo filter** at the top of the dashboard is not included — it's transient and resets on a new browser or session anyway.
- View preferences travel in the **plaintext** part of the export, never inside the encrypted credentials section — there's nothing secret in them.

### Including Encrypted Credentials

To migrate a full session (or set up an incognito test session) without re-authenticating, choose **Export with encrypted credentials** in the export dialog. Right above that choice, the dialog shows a warning: *"This is a one-time transfer, not a durable backup — the encrypted credentials can be imported once and expire in 30 days."* The export then also bundles your GitHub token (along with your PAT expiration reminder date when migrating a PAT session) and — if connected — your Jira credentials, encrypted so they can travel in the file safely.

When you export with credentials:

1. A **one-time code** is generated and shown in a dialog — 26 characters, shown in dashed groups for readability (`XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XX`). **This code is displayed only once.** Copy it and save it **separately from the export file** (for example, in a password manager) — you need *both* the file and the code to restore credentials, and it cannot be shown again or recovered later. When retyping it, case doesn't matter, and the letters I, L, and O are read as 1, 1, and 0 respectively, so a common misreading of the code still works.
2. The file downloads only *after* you acknowledge the code dialog. If you dismiss the dialog without acknowledging, nothing is downloaded.

The code never leaves your browser and is never written into the export file. The credentials inside the file are encrypted with it, so the file alone cannot reveal them.

The encrypted-credentials portion of an export **expires 30 days after it is created**. After that, the credentials can no longer be imported and you must re-export. The plaintext configuration in the same file always imports regardless of age.

### Importing on the Settings Page

Go to **Settings > Data > Import** and choose an export file.

- **Plaintext file (no credentials):** you are asked to confirm, then your current settings are replaced.
- **File with encrypted credentials:** you are prompted for the one-time code. Enter it (use the show/hide toggle to check a manually typed code), then confirm. Because you are already signed in, the Settings page **always** shows an identity confirmation — "This will sign you in as @username and replace your current settings" — before finishing. You can also choose **Continue without credentials** to import just the plaintext configuration.

### Importing on the Login Page

Before signing in, click **Import from backup** on the Login page and choose an export file.

- A file **without** encrypted credentials cannot sign you in. You are told to sign in normally first, then use Import on the Settings page to restore your configuration.
- A file **with** encrypted credentials prompts for the one-time code and then signs you in automatically. If this browser already has settings from prior use (you have completed onboarding or selected any repos/orgs), an identity confirmation is shown first. A genuinely fresh browser or incognito window skips the confirmation and goes straight to the dashboard.

If you have this app open in other browser tabs, importing credentials for a different GitHub identity reloads those tabs automatically so they reflect the new identity — any unsaved in-tab state there (such as a partially typed filter) is lost.

### The One-Time Code Is Single-Use

The encrypted-credentials portion of an export can be **decrypted only once — the moment you first submit the one-time code**, not once per successful import. That first submission is irreversible for that file. This means any of the following, *after* the first code submission, permanently consumes the credentials portion:

- declining the identity confirmation,
- the GitHub token turning out to be revoked or expired,
- reloading the page or closing the tab.

If any of these happen, you'll see a message like *"Couldn't restore credentials — this file may already have been used (single-use), or the code/file don't match. Re-export to try again."* The plaintext configuration still imports fine, but the credentials can no longer be restored from that file — **re-export to get a fresh, single-use file** for another migration, test session, or retry.

Entering a wrong code is **not** one of these. Your one-time code is never sent to the server — it's checked locally against the result of that first submission — so a typo is safely retryable in the same session: just retype it and submit again, as long as you have not already declined the confirmation, reloaded the page, or closed the tab.

### Keep the Export File Safe

Anyone who obtains the export file — **even without the one-time code** — can trigger that single, irreversible decryption step and thereby invalidate the file's credentials portion for the rest of its lifetime. This is an availability/griefing consideration, **not** a confidentiality break: the one-time code still protects the credentials' secrecy, and recovery is simply re-exporting. Treat the export file as sensitive, and re-export if you suspect it was exposed.

### Jira Credentials and Staleness

Jira **OAuth** credentials in an export often go stale quickly. Atlassian rotates refresh tokens on every refresh, and a signed-in machine refreshes roughly once an hour — so an exported Jira-OAuth credential is typically invalidated within about an hour of export. For a reliable Jira-OAuth migration, **re-export immediately before importing**, or simply **reconnect Jira on the target machine** after importing (the import degrades gracefully with a reconnect prompt rather than failing the whole import). Jira **API-token** mode and GitHub tokens do not rotate and are unaffected.

### Same-Deployment Only

Encrypted credentials are sealed by this deployment's server and can only be imported back into **the same deployment**. Credentials exported from `gh.gordoncode.dev` cannot be imported into a different deployment (a self-hosted fork or a different domain). Plaintext configuration is portable across deployments; credentials are not.

---

## Updates & What's New

GitHub Tracker checks `/version.json` in the background (30 seconds after load, when returning to a tab, and on full poll cycles, at most once a minute) to detect when a new build has been deployed.

- **Update Banner:** When the deployed build differs from the one you are running, a banner appears at the bottom of the screen (*"A new version is available."*) with a **Reload** button and a link to the **Changelog**, and an informational entry is added to the Notification Drawer (without a pop-up toast, since the banner is already showing). If a later check reports the build you are running again (for example after a rollback), the banner and the notification go away.
- **Automatic Reload on Navigation:** If an update is waiting when you navigate between pages (for example, opening **Settings** or returning to the **Dashboard**), the app saves any pending configuration or view-state changes from this tab to `localStorage` (except in a read-only tab, see below) and performs a full page reload into the new build automatically. This happens once per new version in a tab. Only the settings this tab changed are written before the reload, so settings you changed in other tabs are kept (if two tabs changed the same setting, the one that saves last wins).
- **Read-Only Older Tabs:** When a new build changes how settings and view preferences are stored, a tab still running the older build stops saving and loading them so it can't corrupt the newer data. The banner then adds *"This tab can't save changes, and Settings are read-only, until you reload."* and everything on the **Settings** page is disabled, including **Sign out** and **Export**. Nothing you change in that tab is saved (dashboard filters, ignored or tracked items, and so on), and finishing onboarding, signing in with a token, or importing settings on the login page shows a message asking you to reload first. Reload the tab (or open another page, which reloads automatically) to continue.
- **Account Changes in Other Tabs:** If you sign in, sign out, or replace your token in another tab, any unsaved settings changes in this tab are discarded rather than written over that account's settings. After a sign-in or token replacement, this tab stops saving until it has confirmed the account is still the same user, then catches up with what the other tab saved; if it can't confirm (for example the check times out), a warning asks you to reload the tab. After a sign-out, this tab expires its token and goes to the sign-in page.
- **Stale Chunk Recovery:** If a lazily loaded part of the app (a page, a dialog, or another on-demand module) fails to load and a newer version has been deployed, the app saves pending state and reloads once to load the current bundle. When no newer version is known yet, it checks first and reloads only if the check finds one, so a blocked or flaky request doesn't cause a reload; a page that cannot load at all reloads once on its own. It reloads at most once every 10 seconds and never while your browser reports being offline; in those cases the usual load-failure handling applies instead (for pages, a **Failed to load page** card with a **Reload page** button).
- **What's New Dialog:** Click the **What's new** star icon in the dashboard header (or **What's new** in **Settings > Data > About**) to view recent release notes directly in the app. A small unread indicator dot appears on the header icon whenever a newer release has shipped since you last opened the dialog, and clears automatically once opened. The icon's accessible label reads "What's new, unread release notes" while the dot is shown.
- **Version & Changelog:** You can view the running build version (`<version>+<commit-sha>`, linking to [GitHub Releases](https://github.com/gordon-code/github-tracker/releases)) in **Settings > Data > About** and in the dashboard footer, and open the [Changelog](https://github.com/gordon-code/github-tracker/blob/main/CHANGELOG.md) directly from **Settings > Data > About** (as well as from the **What's New** dialog and the update banner).

---

## Troubleshooting

**Items I expect to see are not showing up.**

- Check that the Scope filter is set correctly. "Involves me" shows items involving you or your tracked users; items from monitored repos where you are not directly involved (author, assignee, or reviewer) are hidden. Switch to "All activity" to see everything.
- Verify the repo is in your selected repo list (Settings > Repositories).
- Check if the item was accidentally ignored (toolbar Ignored badge).
- If you recently added the repo, wait for the next full refresh or click the manual refresh button.
- GitHub search returns at most 1,000 results per query. If a group of repos has more than 1,000 open items involving you or a tracked user, a warning appears and the extra items are hidden — select fewer or quieter repos.

**I see a rate limit warning.**

The tracker uses GitHub's GraphQL and REST APIs. Each poll cycle consumes some of your 5,000 request hourly budget. Tracking many repos, tracked users, or having a short refresh interval increases consumption. Increasing the refresh interval or reducing the number of tracked repos will reduce API usage.

If the message mentions a *secondary* rate limit, you haven't run out of your hourly budget — GitHub is throttling bursts of requests. Wait for the pause to end (see [Secondary Rate Limits](#secondary-rate-limits)); the dashboard refreshes on its own as soon as the pause ends. If it keeps recurring, reduce the number of tracked users or selected repos, or lengthen the refresh interval.

A lightweight 60-second events poll (~1 REST request per cycle) detects new activity by comparing event IDs and triggers targeted per-repo refreshes only when needed.

For detailed per-source API call counts, see Settings > API Usage.

**PAT vs OAuth: what is the difference?**

OAuth tokens (from "Sign in with GitHub") work across all your organizations and support all features. Classic PATs with the correct scopes (`repo`, `read:org`) behave identically to OAuth.

Fine-grained PATs are limited to one organization at a time. Required permissions: Actions (read), Contents (read), Issues (read), Pull requests (read and write to approve PRs or mark draft PRs ready from the dashboard, or read-only for viewing only).

**Approving a PR or marking a draft PR ready fails with a permission error (403 / FORBIDDEN).**

Your token does not have write permission for pull requests. If you are using a fine-grained Personal Access Token, open GitHub Settings, edit or regenerate the token with **Pull requests** set to **Read and write** (`Pull requests: Read and write`), and replace your token in **Settings > Data > Authentication**.

**Data looks stale after switching back to the tab.**

When a tab has been hidden for more than 2 minutes, a catch-up fetch fires automatically on return. The lightweight events poll (~1 REST request per 60-second cycle) continues running in background tabs, so changes are detected even while the tab is hidden without the cost of a full refresh.

**I want to stop tracking a repository.**

Go to **Settings > Repositories > Manage Repositories**, find the repo, and deselect it. If it was in the monitored list, it will be removed from monitoring automatically.

**MCP relay shows "Connecting..." but never connects.**

- Verify the MCP server is running (`GITHUB_TOKEN=ghp_... npx github-tracker-mcp` or `pnpm mcp:serve`)
- Check that the port in Settings matches the MCP server's port (default: 9876)
- The MCP server binds to `127.0.0.1` only — it must run on the same machine as your browser

**MCP tools return empty or stale data.**

- If the dashboard is open with the relay enabled, the MCP server uses live dashboard data. Navigate to the Dashboard tab to trigger a data load.
- If the dashboard is closed, the MCP server falls back to direct API calls using `GITHUB_TOKEN`. REST search lacks check status and review decision data, so PR filters like `failing` and `approved` may return empty results. Use the relay for full filter accuracy.
- An answer that starts with `INCOMPLETE` names tracked repositories GitHub refused to show. Check whether they were deleted or renamed, and whether the token may read them.
- The relay snapshot updates on each full refresh (every 5 minutes by default). Hot poll updates are not forwarded to the relay.

**How do I sign out or reset everything?**

- **Sign out**: Settings > Data > Sign out. This clears your GitHub token, Jira credentials, and cached data, resets your local config and view preferences, and returns you to the login page (whereas automatic token expiry preserves your config, view preferences, and Jira connection for same-user re-authentication).
- **Reset all**: Settings > Data > Reset all. This clears all settings, cache, auth tokens, API usage data, and reloads the page. All configuration is lost.
