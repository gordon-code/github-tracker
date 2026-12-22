# Solid 2 readiness

This document tracks what it would take to move GitHub Tracker from SolidJS 1.9 to Solid 2.0. It is **curated by hand**: [`scripts/solid2-inventory.sh`](../scripts/solid2-inventory.sh) prints the raw numbers, but its output is never written into this file automatically. Re-run the script (see [Re-running the inventory](#re-running-the-inventory)) and update the tables below when the codebase or the ecosystem changes.

**Decision: no-go for now.** Solid 2.0 is stable and most of the ecosystem has shipped stable releases, but a few blockers remain (see [Dependency blockers](#dependency-blockers)). No migration work has started and nothing in `src/` has been changed for Solid 2.

## Status snapshot

_Last updated: 2026-12-20._

Solid 2.0 final shipped on 2026-11-17 ("The Long Hold"). The 2.0 release candidates started on 2026-08-13 with `v2.0.0-rc.0`, which froze the API.

| Package | Pinned here | Latest (Solid 2 line) | Status |
|---|---|---|---|
| `solid-js` | 1.9.17 | 2.0.6 | Stable. The 1.x line continues under the `v1-latest` dist-tag (1.9.21). |
| `@solidjs/router` | 1.0.0 | 2.0.1 | 2.0.0 is stable (2026-11-17). 1.x continues as 1.0.3. Peers: `solid-js ^2.0.0`, `@solidjs/web ^2.0.0`. |
| `@kobalte/core` | 0.13.14 | 2.1.1 | 2.0.0 is stable (2026-11-28). The 0.13.x line is the Solid 1 line. Peers: `solid-js ^2.0.0`, `@solidjs/web ^2.0.0`. Per-component breaking changes from 0.13 to 2.x have not been reviewed. |
| `@solidjs/testing-library` | 0.8.10 | 1.0.0-rc.2 (`next` tag) | **Not stable.** `latest` on npm is still the Solid 1 line (0.8.10). Peers on the RC: `solid-js >=2.0.0-0`, `@solidjs/web >=2.0.0-0`. |
| `vite-plugin-solid` | 2.11.14 | `@solidjs/vite-plugin` 3.0.1 | Renamed. The v3 plugin requires Vite 8 or 9 (this repo is on Vite 8.3.7) and defaults to a Rust/OXC-based compiler; a Babel preset is still available. Peers of 3.0.1: `vite ^8 || ^9`, `solid-js ^2`, `@solidjs/web ^2`, `@solidjs/babel-plugin ^2` (plus `@babel/core`). |
| `@sentry/solid` | 11.9.0 | 11.28.0 | Solid 2 support lives in the `@sentry/solid/solid2` subpath (with `/solid2/client`, `/solid2/server`, `/solid2/cloudflare`, `/solid2/solidrouter`). The package root stays on Solid 1 in v11. The subpath first ships in `@sentry/solid` 11.15.0 (published 2026-11-19); the pinned 11.9.0 predates it, so a bump to at least 11.15.0 is required. |
| `@solidjs/web` | not installed | 2.0.6 | New package. Replaces `solid-js/web`; also a peer dependency of the router and Kobalte 2. |

Corrections to older write-ups that may still circulate:

- The Solid 2 discussion ["The Road to 2.0"](https://github.com/solidjs/solid/discussions/2425) still marks the RC phase as "current". It is outdated and not authoritative for the stable release.
- There is no `@sentry/solid-2` package. [getsentry/sentry-javascript#24517](https://github.com/getsentry/sentry-javascript/pull/24517) was closed without merging; its work was folded into `@sentry/solid` as the `solid2` subpath and landed through a series of follow-up PRs. Whether each follow-up was merged or only closed was not individually confirmed.
- The npm `next` tags for the router (`2.0.0-next.44`) and the vite plugin are stale; use `latest`.

Sources:

- [Solid v2.0.0-rc.0 release notes](https://github.com/solidjs/solid/releases/tag/v2.0.0-rc.0) (removed APIs, split effects, compiler)
- [Solid 2.0.0 release notes](https://github.com/solidjs/solid/releases/tag/solid-js%402.0.0)
- [Solid 1.x to 2.0 migration guide](https://docs.solidjs.com/migration/from-solid-1) (the older `v2.solidjs.com` URL redirects here)
- [Solid Router releases](https://github.com/solidjs/solid-router/releases)
- [Kobalte releases](https://github.com/kobaltedev/kobalte/releases)
- [Sentry PR #24517](https://github.com/getsentry/sentry-javascript/pull/24517) (closed; superseded by the `@sentry/solid/solid2` subpath)
- [`solid-migration-assistant`](https://www.npmjs.com/package/solid-migration-assistant) (`npx solid-migration-assistant`, a read-only analyzer; its latest release, 0.2.1, predates Solid 2.0 stable and covers the RC, so coverage of stable-era changes is unverified)

## API inventory

Counts come from `scripts/solid2-inventory.sh` over `src/` (`*.ts` and `*.tsx`) on 2026-12-20. They are **raw line matches**: import lines, comments, and same-named local helpers are included. "Files" is the number of distinct files with at least one match. Zero rows are kept so a future regression (someone adding `createResource` again) is visible.

| API (1.x) | Lines | Files | Solid 2 replacement | Notes |
|---|---:|---:|---|---|
| `createResource` | 2 | 1 | `createMemo` returning a promise, wrapped in `<Loading>` | Only `OrgSelector.tsx` (one import, one call). `.loading` becomes `<Loading>` or `isPending()`; `.error` becomes `<Errored>`; `refetch` becomes `refresh()`. |
| `startTransition` / `useTransition` | 0 | 0 | `<Loading>`, `isPending()`, optimistic primitives | Not used. |
| `batch(` | 7 | 2 | Removed: writes batch in a microtask by default | `DashboardPage.tsx` (6) wraps groups of store writes (three keyed `reconcile` writes, sometimes alongside a plain store patch or signal setters); `stores/config.ts` (1). Do not replace with `flush()`; that forces synchronous work. Use `flush()` only where state must be observed synchronously (typically tests). |
| `on(` | 14 | 9 | Move dependencies into the compute half of a split `createEffect`; `defer` option for the old `{ defer: true }` | See [risky sites](#risky-sites). Sanity range for this count is roughly 9 to 20 lines; a sudden jump to hundreds would mean the boundary class in the script is broken and is matching method calls or identifiers such as `button(`. |
| `produce(` | 47 | 4 | Pass the draft callback directly to the store setter | `stores/view.ts` (31), `stores/config.ts` (7), `PersonalSummaryStrip.tsx` (5), `DashboardPage.tsx` (4). Includes at least one comment match. See [risky sites](#risky-sites). |
| `createComputed` | 0 | 0 | `createMemo`, split `createEffect`, or function-form `createSignal(fn)` | Not used. |
| `createMutable` | 0 | 0 | `createStore` with draft setters | Not used. |
| `reconcile(` | 19 | 2 | Still exists, but is applied to a draft: `reconcile(next, key)(draft.items)` | 17 of the 19 lines are Solid's `reconcile` in `DashboardPage.tsx`. The 2 in `lib/field-persistence.ts` are a **local function with the same name**, not the Solid API. The keyed `{ key: "id", merge: true }` options object used by every call must be re-checked against the Solid 2 signature (unverified). |
| `<Suspense` | 3 | 3 | `<Loading fallback={...}>` | `App.tsx` wraps the router (lazy route components); `DashboardPage.tsx` and `CustomTabsSection.tsx` wrap the lazily loaded `CustomTabModal`. |
| `ErrorBoundary` | 4 | 2 | `<Errored fallback={(error) => ...}>` | `App.tsx` (import plus the app-level boundary) and one comment in `lib/chunk-reload.ts`. The fallback receives an error **accessor**, so call `error()`; the current fallback passes `err` straight to `reportBoundaryError` and `handleRouteError`, which both need the unwrapped value. |
| `<For` | 55 | 32 | Single `<For>`; default (keyed) mode matches 1.x `For` | In the default mode the item is the plain value and the index is an accessor, the same shape as 1.x. Mostly a no-op migration. |
| `<Index` | 3 | 1 | `<For keyed={false}>` | Only `RepoSelector.tsx`. In `keyed={false}` mode the item is an accessor and the index is a plain number, the same shape as 1.x `Index`. The exact key-function mode callback shape is unverified. |
| `onMount` | 28 | 12 | `onSettled` | Returns its cleanup from the callback. The exact `onSettled` signature was not confirmed against a reference page. Many call sites are async bootstraps; check that each still wants to run after async dependencies settle. |
| `mergeProps` | 0 | 0 | `merge(...sources)` | Not used. Note: an explicit `undefined` overrides in `merge`, unlike `mergeProps`. |
| `splitProps` | 0 | 0 | `omit(props, "a", "b")` | Not used. `omit` returns only the remainder, not a tuple. |
| `.Provider` | 0 | 0 | The context object is itself the component | Not used. |
| `createEffect(` | 74 | 28 | Split form `createEffect(compute, apply)` | Heaviest sites: `DashboardPage.tsx` (21), `services/poll.ts` (9), `App.tsx` (5), `IssuesTab.tsx` (4), `PullRequestsTab.tsx` (4), `JiraAssignedTab.tsx` (4). Every effect needs a compute and apply split; see [risky sites](#risky-sites). |
| `classList=` | 4 | 2 | Object or array `class` | `ToastContainer.tsx` and `RepoSelector.tsx`. Not part of the original removed-API list but listed in the v2.0.0-rc.0 release notes. |
| `from "solid-js/web"` | 1 | 1 | `from "@solidjs/web"` | `index.tsx` (`render`). Adds `@solidjs/web` as a dependency. |
| `from "solid-js/store"` | 5 | 5 | `from "solid-js"` | The store moved into core. Import-only change. |

APIs not covered by the script but worth a glance during migration: `lazy()` (wrapped by `lazyWithReload` in `lib/chunk-reload.ts`), `createRoot` (module-level root in `services/poll.ts`), `untrack` (8 files across `components/`, `services/`, and `stores/`; heaviest in `services/poll.ts`, `stores/view.ts`, and `RepoSelector.tsx`), and `getOwner` / `runWithOwner` (`App.tsx` only). The 2.0 behaviour of these was not part of the verified research for this snapshot.

### Risky sites

These are the places where a mechanical rewrite is most likely to change behaviour.

**`on()`-heavy effects in `components/dashboard/DashboardPage.tsx`** (5 `on(` calls, 21 `createEffect(` lines in the file). Several effects depend on a small set of triggers and then read many other reactive values untracked inside the callback:

- Jira key detection depends on `[titleFingerprint, jiraAuthed]` and reads the dashboard store, the Jira client, and config untracked. In a split effect only the compute half tracks, so the dependency list must stay exactly those two sources and everything else must be read in the apply half.
- Four `{ defer: true }` effects (Jira auth transition, post-refresh Jira poll, Jira scope filter change, and the Renovate dashboard body fetch below) rely on skipping the first run. These map to the `defer` option on the split effect; confirm its exact options shape before porting (unverified).
- The Renovate dashboard body fetch uses a tuple source `[() => coordinator()?.lastRefreshAt(), isGitHubApiOutage]` and an in-flight guard (`_fetchingDashboardBodies`). The compute half must return both values so the apply half sees a consistent snapshot.
- `lib/field-persistence.ts` uses the `(value, prev)` form of `on()`: `on(options.isReadOnly, (readOnlyNow, wasReadOnly) => ...)`. In 2.0 the compute function receives `prev` (`undefined` on first run), so this needs a rewrite, not a rename.

**The `createMemo` plain-`let` cache in `components/onboarding/RepoSelector.tsx`** (`sortedOrgStates`). The memo mutates plain `let` variables (`frozenOrder`, `frozenOrgsKey`) as a memoization cache: it replays a frozen sort order until org membership changes. This is deliberate, and a comment warns against turning them into signals because a signal write inside a memo would re-trigger the memo. Solid 2 stages signal writes and rejects writes inside memo computations in development, so converting these to signals is still wrong, but the memo itself has to keep working with batched/staged reads. Re-verify the "freeze the order while the user edits" behaviour in the existing tests after the port, since it depends on when the memo re-runs relative to effects that reset related state.

**`produce` store helpers.**

- `stores/view.ts` has about 30 `produce((draft) => ...)` setters. In 2.0 the setter itself receives a mutable draft, so the port is largely mechanical (drop the `produce(` wrapper), but writes to the store proxy outside a setter are silently ignored, so any code that mutates a store value obtained from a read must be found and fixed. The cross-tab adoption path in `stores/view.ts` uses `setViewState(produce((draft) => { Object.assign(draft, patch); }))`; the same pattern applies. One setter also carries a comment noting that schema transforms only run on parse, not on direct draft mutation, which stays true.
- `components/dashboard/DashboardPage.tsx` mutates `dashboardData` inside `produce` for hot-poll updates, including a loop over `state.workflowRuns` and a captured `terminalPrIds` assigned from inside the callback. A setter callback that either mutates the draft or returns a replacement is allowed in 2.0, but values captured out of the callback must be re-checked because writes are staged.
- Store writes in 2.0 are batched with signal writes, so code that reads a store value on the line after a write sees the old value until the next microtask. This matters for the `batch(() => { setDashboardData("issues", reconcile(...)); ... })` groups and any test that asserts immediately after a write.

**`<Suspense>` plus `lazy()`.** `lib/chunk-reload.ts` deliberately returns a never-resolving promise after a stale-chunk failure so the page stays on the Suspense fallback while it reloads. Confirm that `<Loading>` keeps that fallback up in the same situation, and that `<Errored>` at the app root still catches genuine chunk-load failures.

**Lazy-activated tooltip in `components/shared/Tooltip.tsx`.** The wrapper renders a plain placeholder span and only mounts the Kobalte tooltip tree after the first hover or focus. It depends on three Solid 1.x behaviours that need re-checking:

- It resolves children once with the `children()` helper and reuses that result after the swap, so the child DOM nodes move into the new trigger instead of being recreated. Confirm that `children()` still exists and resolves once in 2.0 (unverified; it was not part of the researched migration table).
- It records `document.activeElement` before flipping the activation signal, because the `<Show>` swap is synchronous in 1.9. In 2.0 signal writes are staged and commit on the next microtask, so the swap timing changes; the capture-before-write ordering should still hold, but the focus-restore logic needs re-testing.
- Its `onMount` (queued focus restore) becomes `onSettled`, and its `createEffect(on(...))` reset of stale hover state becomes a split effect.

## Dependency blockers

Re-evaluated against the 2026-12-20 status. Items marked "resolved" are no longer blockers; they are kept so the history is visible.

| Dependency | Status | Blocking? |
|---|---|---|
| Solid 2.0 final | Shipped 2026-11-17 (latest 2.0.6) | Resolved |
| `@solidjs/router` 2 | Stable (2.0.0 on 2026-11-17, 2.0.1 latest) | Resolved. Needs a major bump from 1.0.0 and a review of route and data-API changes (not reviewed here). |
| `@kobalte/core` 2 | Stable (2.0.0 on 2026-11-28, 2.1.1 latest) | **Partly open.** The release is stable, but this app is on 0.13.14, so it is a major upgrade. Per-component breaking changes for the components used here (Dialog, Popover, Select, Tabs, Tooltip, and Accordion) have not been reviewed. `RepoSelector.tsx` imports Accordion from the `@kobalte/core` root entry rather than a per-component subpath, so re-check that import against the 2.x exports. The Tooltip wrapper in `components/shared/Tooltip.tsx` and the tests that rely on Select's `aria-labelledby` behaviour are the most likely to need attention. |
| `@solidjs/testing-library` 1.0 | Still a release candidate (`1.0.0-rc.2`); `latest` is the Solid 1 line | **Blocking** for the test suite. The Vitest and Playwright suites cannot run against Solid 2 on a stable testing library yet. The v2.0.0-rc.0 release notes describe it as ready to use with the RC, so a spike is possible, but shipping on an RC test harness is a risk call. |
| `@sentry/solid` Solid 2 support | Available as `@sentry/solid/solid2`; no standalone `@sentry/solid-2` package | **Open question.** The subpath exists from 11.15.0 (the pinned 11.9.0 needs a bump), but its maturity (which of the follow-up PRs were merged versus only closed) is unconfirmed, and the package root remains Solid 1 in v11. The app lazy-loads Sentry behind a facade, so confirm the facade works against the subpath imports, including `@sentry/solid/solid2/solidrouter` for router tracing. |
| `@solidjs/vite-plugin` 3 | Stable (3.0.1); requires Vite 8 or 9 | Not blocking in principle (this repo is on Vite 8.3.7), but the default compiler changed to a Rust/OXC-based one, and this repo has custom Vite plugins (CSP hash injection, Cloudflare plugin). |
| `solid-migration-assistant` | 0.2.1, last published before 2.0 stable | Not blocking. Treat as an advisory analyzer; its coverage of stable-era changes is unverified. |
| `@solidjs/web` | 2.0.6 | New dependency (replaces `solid-js/web`); required as a peer by router and Kobalte. |

## Go/no-go criteria

Move to a migration branch when all of these hold:

1. Solid 2.0 final is out. **Met.**
2. `@kobalte/core` 2.x is stable **and** a review of the breaking changes for every Kobalte component used here finds nothing that needs a bespoke workaround. Stable: met. Review: not done.
3. `@solidjs/testing-library` 1.0 is stable, or the team has explicitly accepted running the suite on the RC. Not met.
4. `@sentry/solid/solid2` is confirmed to work with the lazy Sentry facade and router tracing (a spike with the production DSN path stubbed). Not done.
5. `npx solid-migration-assistant` produces a dry-run report on `src/` with no unexplained findings. Not done (and the tool's coverage of stable-era changes is unverified).
6. `pnpm bundle:report` shows the Solid 2 build staying within the existing boot-JS budgets and baseline. Not done.

The current result is **no-go** because of criteria 2 (review), 3, 4, 5, and 6.

## Suggested migration order

Do each step on its own branch so a regression bisects cleanly, and keep `pnpm typecheck`, `pnpm lint`, `pnpm test`, and `pnpm test:e2e` green at each step.

1. **Tooling and compiler.** Remove the `renovate.json` rule that disables major updates for `solid-js`, `@solidjs/router`, and `@kobalte/core`. Move to `@solidjs/vite-plugin` 3 (rename from `vite-plugin-solid`), add `@solidjs/web`, bump `solid-js`, `@solidjs/router`, and `@kobalte/core` together (they share the `solid-js ^2` peer). Update the `solid-js/web` import and check that the CSP-hash and Cloudflare Vite plugins still work with the new compiler. Run `solid-migration-assistant` here for a first report.
2. **Stores.** Update `solid-js/store` imports to `solid-js`; drop `produce(` wrappers in `stores/view.ts`, `stores/config.ts`, `PersonalSummaryStrip.tsx`, and `DashboardPage.tsx`; rework `reconcile(...)` calls to the draft form; remove `batch(`. Re-run the unit tests that assert immediately after store writes.
3. **Effects and `on()`.** Convert every `createEffect(` to the split compute/apply form, starting with the 14 `on(` call sites (see [risky sites](#risky-sites)). Replace `onMount` with `onSettled`. Audit effects that read reactive values after an early return.
4. **Async and resources.** Replace `createResource` in `OrgSelector.tsx` with an async memo under `<Loading>`; rename `<Suspense>` to `<Loading>` and `ErrorBoundary` to `<Errored>`; re-verify the stale-chunk reload path.
5. **Components.** `<Index>` to `<For keyed={false}>`; `classList=` to `class`; Kobalte 0.13 to 2.x component API changes; Sentry facade onto `@sentry/solid/solid2`.
6. **Tests.** Move to the stable `@solidjs/testing-library` 1.x, update the entry points pinned in `tests/solid-singleton.ts` and its test, replace any assertions that depend on synchronous store or signal reads after a write (use `flush()` there), and revisit the happy-dom `createResource` workaround.

## Re-running the inventory

```bash
pnpm solid2:inventory   # package.json script that runs: bash scripts/solid2-inventory.sh
```

The script is read-only, scans `src/` only, and works with both GNU and BSD (macOS) `grep`. It prints a summary table (API, line count, file count) and then a per-API file list with per-file line counts. Zero matches are reported as `0` rather than failing the run.

`on(`, `batch(`, and `produce(` use the POSIX ERE boundary class `(^|[^.[:alnum:]_$])` so they do not match method calls or identifiers that merely end in those names (`button(`, `.on(`, `$on(`). `\w` is not a valid class escape inside a POSIX bracket expression, which is why the class is spelled out. If the `on(` count ever jumps into the hundreds, the boundary class has regressed.

Because the doc is curated, after re-running the script update the counts in the [API inventory](#api-inventory) table and the "Last updated" date in the [status snapshot](#status-snapshot) by hand, and re-check the version table against npm and the linked release pages.
