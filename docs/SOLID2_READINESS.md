# Solid 2 readiness

This document tracks what it would take to move GitHub Tracker from SolidJS 1.9 to Solid 2.0. It is **curated by hand**: [`scripts/solid2-inventory.sh`](../scripts/solid2-inventory.sh) prints the raw numbers, but its output is never written into this file automatically. Re-run the script (see [Re-running the inventory](#re-running-the-inventory)) and update the tables below when the codebase or the ecosystem changes.

**Decision: no-go for now.** Solid 2.0 and most of the ecosystem are stable, and a deeper 2026-12-22 audit closed the previously unverified API, Kobalte, Router, Sentry, bundle-size, v1 EOL, and framework-alternative questions. These blockers remain: `@solidjs/testing-library` 1.0 is still a release candidate (`1.0.0-rc.2`), third-party measurements put Solid 2 (with Router 2 on a routed app) at roughly **+8–12 KB gzip** (breaking the `scripts/bundle-baseline.json` ratchet of `58,966 B` + `512 B` and possibly our `68 KB` boot cap), `@sentry/solid/solid2` is still labeled Alpha, and post-GA patch churn is high (`@solidjs/signals@2.0.6` landed 33+ fixes on 2026-12-20; `@kobalte/core@2.1.1` landed 33 fixes on 2026-12-14). Meanwhile Solid 1.9.x has **no announced EOL date** and remains actively maintained. No migration work has started and nothing in `src/` has been changed for Solid 2.

## Status snapshot

_Last updated: 2026-12-22._

Solid 2.0 final shipped on 2026-11-17 ("The Long Hold"). The 2.0 release candidates started on 2026-08-13 with `v2.0.0-rc.0`, which froze the API.

| Package | Pinned here | Latest (Solid 2 line) | Status |
|---|---|---|---|
| `solid-js` | 1.9.17 | 2.0.6 | Stable (`2.0.6` on 2026-12-20; early post-GA churn: 33+ fixes in `@solidjs/signals@2.0.6`). The 1.x line continues actively under `v1-latest` (`1.9.21` on 2026-12-12, now with CI OIDC npm provenance). |
| `@solidjs/router` | 1.0.0 | 2.0.1 | Stable (`2.0.0` on 2026-11-17, `2.0.1` on 2026-11-20; 1.x continues as `1.0.3`). **Full API rewrite:** removed `<Router>`, `<MemoryRouter>`, `<Route>`, `<A>`, and `<Navigate>` in favor of config-object `createRouter({ routes, history })` + `memoryHistory()`. Peers: `solid-js ^2.0.0`, `@solidjs/web ^2.0.0`. |
| `@kobalte/core` | 0.13.14 | 2.1.1 | Stable (`2.0.0` on 2026-11-28, `2.1.1` on 2026-12-14). `0.13.x` is in bug-fix-only maintenance (`0.13.15` on 2026-11-29). **Breaking changes that affect us:** removed the root `"."` package export (only `"./*"` subpaths are exported); switched `ariaHideOutside` → `createInertOthers` (`2.1.1`); explicit `undefined` props now override defaults via Solid 2 `merge`; expands to 19 direct runtime dependencies (16 `@solid-primitives/*`). |
| `@solidjs/testing-library` | 0.8.10 | 1.0.0-rc.2 (`next` tag) | **Not stable (blocking).** `latest` on npm is still Solid 1 (`0.8.10`). Last commit on `next` was 2026-10-21 (devDeps still pin `solid-js@2.0.0-rc.16`), imports `createErrorBoundary` from `solid-js/internal`, depends mostly on one maintainer (50 of the last 100 commits on `next`), and has no CI release workflow (`1.0.0-rc.2` has no npm provenance). Peers: `solid-js >=2.0.0-0`, `@solidjs/web >=2.0.0-0`. |
| `vite-plugin-solid` | 2.11.17 | `@solidjs/vite-plugin` 3.0.1 | Renamed (`3.0.1` on 2026-11-17; the Solid 1 line continues as `vite-plugin-solid` 2.x, whose latest is the version pinned here). Requires Vite 8 or 9 and Node `>=22.12.0` (this repo is on Vite 8.4.2 and Node 26). Defaults to native Rust/OXC `@solidjs/compiler` (23x–58x faster in the compiler's own benchmarks); `@babel/core` and `@solidjs/babel-plugin` are optional peers. No longer auto-sets Vitest `environment: "jsdom"` (our configs already set `happy-dom`). |
| `@sentry/solid` | 11.24.0 | 11.29.0 | Solid 2 support lives in `@sentry/solid/solid2` (first shipped in `11.15.0`, announced as alpha in `11.16.0`, Nov 2026; already present in our pinned version; the package root is still Solid 1). Still labeled **Alpha** in Sentry docs, though source inspection of `packages/solid/src/solid2/client/` confirms the client entry is a minimal ~50-line wrapper over `@sentry/browser` + Solid 2 `configureClientErrors` (`<Errored>` capture with `owner_path`/`boundary_path`). This repo disables tracing (`init` + `captureException` only), so `/solid2/solidrouter` is not needed. |
| `@solidjs/web` | not installed | 2.0.6 | New package. Replaces `solid-js/web`, owns JSX/DOM types (`jsxImportSource: "@solidjs/web"`), and is a peer dependency of router 2 and Kobalte 2. |

Corrections to older write-ups that may still circulate:

- The Solid 2 discussion ["The Road to 2.0"](https://github.com/solidjs/solid/discussions/2425) still marks the RC phase as "current". It is outdated and not authoritative for the stable release.
- There is no `@sentry/solid-2` package. [getsentry/sentry-javascript#24517](https://github.com/getsentry/sentry-javascript/pull/24517) was closed without merging; its work landed in `@sentry/solid` as the `@sentry/solid/solid2` subpath (`#26543`, `#26589`, `#26627`, `#26634`, `#26690`).
- The npm `next` tags for the router (`2.0.0-next.44`) and the vite plugin are stale; use `latest`.
- `solid-js@1.10.0-beta.0` on npm was a dead-end pre-2.0 experiment; no `1.10.0` stable exists and Solid 1 remains on `1.9.x`.

Sources:

- [Solid 2.0 - The Long Hold (blog)](https://www.solidjs.com/blog/solid-2-0-the-long-hold/) and [Solid v2.0.0-rc.0 release notes](https://github.com/solidjs/solid/releases/tag/v2.0.0-rc.0)
- [Solid releases (`solid-js@2.0.6`, `solid-js@1.9.21`)](https://github.com/solidjs/solid/releases)
- [Solid 1.x to 2.0 migration guide](https://docs.solidjs.com/migration/from-solid-1) and repo [`MIGRATION.md`](https://github.com/solidjs/solid/blob/main/documentation/solid-2.0/MIGRATION.md) / [`04-stores.md`](https://github.com/solidjs/solid/blob/main/documentation/solid-2.0/04-stores.md)
- [Solid Router `v2.0.0` / `v2.0.1` releases](https://github.com/solidjs/solid-router/releases)
- [Kobalte `MIGRATION.md`](https://github.com/kobaltedev/kobalte/blob/main/MIGRATION.md), [`packages/core/package.json`](https://github.com/kobaltedev/kobalte/blob/main/packages/core/package.json), and [`@kobalte/core@2.1.1` release](https://github.com/kobaltedev/kobalte/releases/tag/%40kobalte/core%402.1.1)
- [`@solidjs/vite-plugin` `README.md`](https://github.com/solidjs/solid-vite-plugin/blob/main/README.md) and [`3.0.0` release](https://github.com/solidjs/solid-vite-plugin/releases/tag/%40solidjs/vite-plugin%403.0.0); [`@solidjs/compiler` benchmarks](https://github.com/solidjs/solid/blob/main/packages/compiler/README.md)
- [`@solidjs/testing-library` `next` branch](https://github.com/solidjs/solid-testing-library/tree/next)
- [Sentry Solid 2 docs](https://docs.sentry.io/platforms/javascript/guides/solid/solid-2/) and [`packages/solid/src/solid2`](https://github.com/getsentry/sentry-javascript/tree/master/packages/solid/src/solid2)
- [Solid bundle audit `#2883`](https://github.com/solidjs/solid/issues/2883), [AheadKit 5-page SPA bundle study](https://aheadkit.hashnode.dev/solid-2-0-on-a-bigger-app-does-the-bundle-gap-shrink), [Barq benchmarks](https://salamaashoush.github.io/barq/reference/benchmarks), and [Pyreon benchmarks](https://pyreon.dev/compare/solid/)
- [`solid-migration-assistant`](https://www.npmjs.com/package/solid-migration-assistant) (`0.2.1` on npm predates 2.0 GA; [GitHub repo](https://github.com/solidjs-community/solid-migration-assistant) received codemod updates through 2026-11-09)
- `seroval` security advisories: [GitHub database](https://github.com/advisories?query=seroval) and [maintainer's list](https://github.com/lxsmnsyc/seroval/security/advisories)
- Framework alternatives: [Oxlint type-aware SFC support `oxc#30721`](https://github.com/oxc-project/oxc/issues/30721), [Reka UI Vapor entry `reka-ui#3376`](https://github.com/unovue/reka-ui/pull/3376), [`vue-vapor-tax`](https://github.com/Hganavak/vue-vapor-tax), and [Base UI under `preact/compat` `base-ui#4670`](https://github.com/mui/base-ui/issues/4670)

## API inventory

Counts come from `scripts/solid2-inventory.sh` over `src/` (`*.ts` and `*.tsx`) on 2026-12-22, supplemented with audits of `unwrap(`, `JSX` type imports, router test files, and `tests/` render sites (commands in [Re-running the inventory](#re-running-the-inventory)). Script counts are **raw line matches**: import lines, comments, and same-named local helpers are included. "Files" is the number of distinct files with at least one match. Zero rows are kept so a future regression (someone adding `createResource` again) is visible.

| API (1.x) | Lines | Files | Solid 2 replacement | Notes |
|---|---:|---:|---|---|
| `createResource` | 2 | 1 | `createMemo` returning a promise, wrapped in `<Loading>` | Only `OrgSelector.tsx` (one import, one call). `.loading` becomes `<Loading>` or `isPending()`; `.error` becomes `<Errored>`; `refetch` becomes `refresh()`. |
| `startTransition` / `useTransition` | 0 | 0 | `<Loading>`, `isPending()`, optimistic primitives | Not used. |
| `batch(` | 7 | 2 | Removed: writes batch in a microtask by default | `DashboardPage.tsx` (6) wraps groups of store writes; `stores/config.ts` (1). Do not replace with `flush()`; reserve `flush()` for tests and synchronous DOM reads (`withScrollLock`). |
| `on(` | 15 | 9 | Move dependencies into the compute half of a split `createEffect`; `{ defer: true }` is the 3rd arg of `createEffect` | Verified in `MIGRATION.md`: `createEffect(compute, apply, { defer: true })`. See [risky sites](#risky-sites). Sanity range is ~9–20 lines. |
| `produce(` | 47 | 4 | Pass the draft callback directly to the store setter | `stores/view.ts` (31), `stores/config.ts` (7), `PersonalSummaryStrip.tsx` (5), `DashboardPage.tsx` (4). See [risky sites](#risky-sites). |
| `createComputed` | 0 | 0 | `createMemo`, split `createEffect`, or function-form `createSignal(fn)` | Not used. |
| `createMutable` | 0 | 0 | `createStore` with draft setters | Not used. |
| `reconcile(` | 19 | 2 | Applied inside a draft setter: `reconcile(next, "id")(draft.items)` | 17 of the 19 lines are Solid's `reconcile` in `DashboardPage.tsx`; the 2 in `lib/field-persistence.ts` are a **local function**. Verified in `04-stores.md` & `2.0.6`: `ReconcileOptions` (`{ key: "id", merge: true }`) is removed, merge is always on, 2nd arg is key string/fn (default `"id"`) or `null` (positional), and the returned fn mutates in place (`void`). |
| `<Suspense` | 4 | 3 | `<Loading fallback={...}>` | `App.tsx` wraps the router (lazy route components); `DashboardPage.tsx` and `CustomTabsSection.tsx` wrap the lazily loaded `CustomTabModal`; `DashboardPage.tsx` also wraps the lazily loaded `JiraAssignedTab`. |
| `ErrorBoundary` | 4 | 2 | `<Errored fallback={(error) => ...}>` | `App.tsx` and one comment in `lib/chunk-reload.ts`. Fallback receives an error **accessor** (`error()`); unwrap before passing to `reportBoundaryError` / `handleRouteError`, and deduplicate with `@sentry/solid/solid2`'s `configureClientErrors`. |
| `<For` | 55 | 32 | Single `<For>`; default (keyed) mode matches 1.x `For` | Default receives `(item, indexAccessor)`. Mostly a no-op migration. |
| `<Index` | 3 | 1 | `<For keyed={false}>` | Only `RepoSelector.tsx`. Verified in `MIGRATION.md`: `keyed={false}` receives `(itemAccessor, numericIndex)` (matches 1.x `Index`); key-function mode `keyed={(item) => key}` receives `(itemAccessor, indexAccessor)`. |
| `onMount` | 28 | 12 | `onSettled` | Not a plain rename. Runs post-settle and may return a cleanup function, but in dev it throws if the callback is `async`, calls `onCleanup()`, or creates memos or effects. See [risky sites](#risky-sites). |
| `mergeProps` | 0 | 0 | `merge(...sources)` | Not used directly, but Kobalte 2 uses `merge` internally where explicit `undefined` overrides defaults. |
| `splitProps` | 0 | 0 | `omit(props, "a", "b")` | Not used. |
| `.Provider` | 0 | 0 | Context object is itself the component (`<Ctx value={...}>`) | Not used. |
| `createEffect(` | 74 | 28 | Split form `createEffect(compute, apply, options?)` | Heaviest sites: `DashboardPage.tsx` (21), `services/poll.ts` (9), `App.tsx` (5), tabs (12+). Single-arg `createEffect` throws `[MISSING_EFFECT_FN]` in dev and `TypeError` in prod. |
| `classList=` | 4 | 2 | Object or array `class` (`class={["base", { active: cond() }]}`) | `ToastContainer.tsx` and `RepoSelector.tsx`. Compile error on native elements in 2.0. |
| `from "solid-js/web"` | 1 | 1 | `from "@solidjs/web"` | `index.tsx` (`render`). Adds `@solidjs/web` as a dependency. |
| `from "solid-js/store"` | 5 | 5 | `from "solid-js"` | The store moved into core. The setter, `produce`, `reconcile`, and `unwrap` APIs also change; see [risky sites](#risky-sites). |

Additional surfaces audited outside `scripts/solid2-inventory.sh`:

- **`unwrap(` → `snapshot(`**: 10 calls in `DashboardPage.tsx` (+ 1 in `tests/`).
- **`import type { JSX } from "solid-js"`**: 6 files in `src/` (`App.tsx`, `ItemRow.tsx`, `Section.tsx`, `SettingRow.tsx`, `RepoGroupHeader.tsx`, `Tooltip.tsx`) + `tests/helpers/index.tsx` must move to `@solidjs/web` (or `Element` from `solid-js`), alongside `tsconfig.json` `"jsxImportSource": "@solidjs/web"`.
- **camelCase HTML attributes**: 4 in `src/`: `tabIndex` (`WorkflowSummaryCard.tsx`), `colSpan` (`SettingsPage.tsx`), and `maxLength` (`SettingsPage.tsx`, `CustomTabModal.tsx`). `@solidjs/web` types declare only the lowercase names, so rename them to `tabindex`, `colspan`, and `maxlength`.
- **Lowercase `on*` handlers** (plain attributes in 2.0): **0** in `src/`.
- **Boolean ARIA attributes**: 44 lines in `src/` set `aria-pressed`, `aria-expanded`, `aria-checked`, `aria-busy`, or `aria-invalid` from an expression, usually a boolean. Solid 1 renders `"true"`/`"false"`; Solid 2 renders `true` as an empty string and removes the attribute for `false`, which breaks screen-reader state and tests that assert on `"true"`/`"false"`. Pass strings instead (`aria-expanded={open() ? "true" : "false"}`).
- **Path-style and object-form store setters**: 36 setter calls in 7 files do not use `produce`, and 2.0 setters accept only a function. 28 are path-form (17 of them wrap `reconcile`): `DashboardPage.tsx` (23), `ActionsTab.tsx` (2), `ThemePicker.tsx` (2), and `DensityPicker.tsx` (1). 8 pass an object: `DashboardPage.tsx` (5), `SettingsPage.tsx`, `lib/settings-transfer.ts`, and `stores/config.ts` (1 each).
- **Test surface**: **78 files** in `tests/` import `@solidjs/testing-library` (75 test and step files, 3 helpers; ~1,340 `render()` calls), and there are **291 `createRoot()`** calls across 21 files. **7 test files** render `<MemoryRouter>`, as does the `renderWithRouter` helper (which currently has no callers); `Header.test.tsx` and `LoginPage.test.tsx` stub it in a `vi.mock`.
- **Other APIs to check during migration**: `lazy()` (`lib/chunk-reload.ts`), `createRoot` (`services/poll.ts:216` — module-level unowned, safe; nested `createRoot()` is now parent-owned unless wrapped in `runWithOwner(null, ...)`), `untrack` (8 files), and `getOwner` / `runWithOwner` (`App.tsx`).

### Risky sites

These are the places where a mechanical rewrite is most likely to change behaviour.

**`@solidjs/router` v2 full rewrite (`App.tsx`, `UpdateNavigator`, `tests/helpers/index.tsx`, 7 router test files).** Router 2.0.0 deleted `<Router>`, `<MemoryRouter>`, `<Route>`, `<A>`, and `<Navigate>`. `App.tsx` must switch to `createRouter({ routes, history })` with config objects (`defineRoutes(...)`), `<Router>{props => ...}</Router>` render-prop layout for `UpdateNavigator`, and `useNavigate()`/preload redirects in place of `<Navigate>`. The 7 router test files and `renderWithRouter` must migrate from `<MemoryRouter>` + `createMemoryHistory()` to `memoryHistory(initialPath)`; every other `vi.mock("@solidjs/router")` stub needs a check against the v2 exports.

**Synchronous DOM-update assumption in `lib/scroll.ts` (`withScrollLock`).** `withScrollLock(fn)` (used on the `prefers-reduced-motion` paths of `withFlipAnimation`, called from `RepoLockControls.tsx`, and of `JiraAssignedTab.tsx`) assumes Solid mutates the DOM synchronously inside `fn()` before calling `window.scrollTo(0, y)`. Under Solid 2's microtask-staged writes, `scrollTo` runs *before* the DOM reorders, silently breaking scroll preservation unless `flush()` is called immediately after `fn()`. (The animated `requestAnimationFrame` paths in `withFlipAnimation`, `TrackedTab.tsx`, and `JiraAssignedTab.tsx` survive because microtasks flush before the next frame.)

**`on()`-heavy effects in `components/dashboard/DashboardPage.tsx`** (5 `on(` calls, 21 `createEffect(` lines). Several effects depend on a small set of triggers and read other reactive values untracked inside the callback:

- Jira key detection depends on `[titleFingerprint, jiraAuthed]` and reads the dashboard store, Jira client, and config untracked — keep only the two triggers in `compute` and the rest in `apply`.
- Four `{ defer: true }` effects map to `createEffect(compute, apply, { defer: true })` (verified in `MIGRATION.md`).
- The Renovate dashboard body fetch uses `[() => coordinator()?.lastRefreshAt(), isGitHubApiOutage]` with an in-flight guard (`_fetchingDashboardBodies`); return the tuple from `compute` so `apply` sees a consistent snapshot.
- `lib/field-persistence.ts` uses `on(options.isReadOnly, (readOnlyNow, wasReadOnly) => ...)`. In 2.0, `apply` receives `(value, prev)` where `prev` is `undefined` on first run; rewrite explicitly.
- In `solid-js@2.0.5+`, writing signals/stores inside `onCleanup()` throws `REACTIVE_WRITE_IN_OWNED_SCOPE` in dev (only cleanups returned from `apply` or `onSettled` may write), and `ref` callbacks are unowned (`getOwner() === null`).

**`onMount` and `onCleanup` ownership.** `onSettled` callbacks must be synchronous, must return a cleanup function or `undefined`, and cannot create memos or effects. Most of these mistakes compile and then throw in dev:

- 6 of the 16 `onMount` callbacks are `async` (`App.tsx` ×2, `JiraScopePicker.tsx`, `JiraFieldPicker.tsx`, `OAuthCallback.tsx`, `JiraCallback.tsx`). Wrap the body in `void (async () => { ... })()`.
- 5 `onCleanup()` calls sit inside `onMount` (`App.tsx` ×2, `SettingsPage.tsx`, `SettingsTOC.tsx`, `DashboardPage.tsx`). Return one cleanup function instead.
- `App.tsx` calls `initConfigPersistence()` / `initViewPersistence()` from `onMount`, and `DashboardPage.tsx` calls `createPollCoordinator()` and `createHotPollCoordinator()` there. This code both registers effects and cleanups (forbidden inside `onSettled`) and writes signals or stores (forbidden in a component body or any other owned scope), so moving the calls is not enough. Split them: register effects and cleanups in the component body, and run the writes and the first fetch (`adopt()`, `_setCoordinator()`, `doFetch()`) from `onSettled`.
- 4 effects call `onCleanup()` in their body (`FilterBar.tsx`, `WhatsNewDialog.tsx`, `SettingsTOC.tsx`, `DashboardPage.tsx`). Return the cleanup from `apply`: an `onCleanup()` registered there has no owner and never runs, which leaks silently in production.

**Kobalte 0.13 → 2.1.1 breaking changes (`RepoSelector.tsx` and 12 other Kobalte consumers).**

- `RepoSelector.tsx` imports `{ Accordion } from "@kobalte/core"` and renders `<Accordion.Root>`. That import no longer resolves in Kobalte 2 (`packages/core/package.json` exports only `"./*"`). Switch to `import { Accordion } from "@kobalte/core/accordion"` and render `<Accordion>`: the subpath's `Accordion` is itself the root component and has no `.Root` member. The same change already works on 0.13.
- Solid 2's `merge` treats explicit `undefined` as an override; audit `RepoSelector` and the 12 other Kobalte consumers (`Tooltip`, `FilterPopover`, `SortDropdown`, `NotificationDrawer`, `CustomTabModal`, `DependencyExclusionModal`, `GitHubStatusBadge`, `IgnoreBadge`, `TabBar`, `FilterBar`, `SettingsPage`, `WhatsNewDialog`) for `prop={props.optional}` patterns that could clobber Kobalte defaults.
- Kobalte `2.1.1` replaced `ariaHideOutside` with `createInertOthers` (`#860`) and updated Presence exit-animation handling (`#840`); re-verify modal/dialog happy-dom and E2E tests.

**The `createMemo` plain-`let` cache in `components/onboarding/RepoSelector.tsx`** (`sortedOrgStates`). The memo mutates plain `let` variables (`frozenOrder`, `frozenOrgsKey`) as a memoization cache. Converting them to signals remains illegal (throws `REACTIVE_WRITE_IN_OWNED_SCOPE` in dev); re-verify the freeze-on-edit tests under microtask-staged updates.

**`produce` / `reconcile` / `unwrap` store helpers.**

- `stores/view.ts` (31 `produce`), `stores/config.ts` (7), `PersonalSummaryStrip.tsx` (5), and `DashboardPage.tsx` (4 `produce`, 17 `reconcile`, 10 `unwrap`, 6 `batch`): drop `produce(` wrappers, rewrite `reconcile(next, "id")(draft.field)`, rename `unwrap` → `snapshot`, and drop `batch(`.
- Rewrite path-style setters as draft writes: `setConfig("theme", x)` becomes `setConfig((d) => { d.theme = x; })`. Solid 1 merges an object argument, so convert those with `Object.assign(d, partial)` inside the draft. Do not return the partial object: a returned value replaces the root, so `setDashboardData(() => ({ loading: false }))` would drop `issues`, `pullRequests`, and `workflowRuns`.
- Re-check every place that reads a signal or store right after writing it: reads return the old value until the next microtask or `flush()`, in production too. One known break: when a forced refresh is queued, `doFetch()` in `services/poll.ts` calls `setIsRefreshing(false)` and then `doFetch(true)` in the same tick, so the `isRefreshing()` guard still sees `true` and the refresh does not run. Track in-flight state in a plain variable there. (Capturing `terminalPrIds` out of a setter in `DashboardPage.tsx` is safe, because setter callbacks run synchronously.)
- Optional post-migration win: Solid 2's `createStore(value, { shallow: true })` is purpose-built for wholesale-replaced polling lists like `dashboardData`.

**`<Suspense>` plus `lazy()`.** `lib/chunk-reload.ts` deliberately returns a never-resolving promise after a stale-chunk failure so the page stays on the fallback while reloading. Confirm `<Loading>` preserves that hold and `<Errored>` at the app root still catches genuine chunk-load failures.

**Lazy-activated tooltip in `components/shared/Tooltip.tsx`.**

- `children()` is confirmed still exported in `solid-js@2.0.6` (`packages/solid/src/index.ts`), so child node preservation across the placeholder swap stays viable.
- Recording `document.activeElement` before flipping the activation signal changes timing under microtask batching because the `<Show>` swap is no longer synchronous; re-verify focus restore and hover-timer tests.
- `onMount` becomes `onSettled`, and `createEffect(on(...))` becomes a split effect.

**Boot bundle-size budget collision.** No Solid 2 build of this app has been measured; the figures below are third-party and indicative only.

- `solidjs/solid#2883` (maintainer audit): a minimal app grows from `4.2` to `~9.8 KB gzip`.
- Barq's JS Framework Benchmark app (author-run): roughly `+8 KB gzip`.
- AheadKit's 5-page routed SPA (single author-run demo): `15.38 → 27.70 KB gzip` (`+12.3 KB`) with Router 2, whose ~19.8 KB (pre-gzip) `query`/form-action file ships even when unused.

`pnpm bundle:report` currently measures combined initial boot JS at about `58,970 B` in CI, against the `58,966 B` + `512 B` ratchet in `scripts/bundle-baseline.json` and the `68 KB` (`69,632 B`) cap. Growth of 8–12 KB breaks the ratchet, and the top of that range exceeds the cap by about 1.6 KB. The `DashboardPage` chunk is tighter still, at about `62,400 B` against its own `69,632 B` cap, so growth from Kobalte 2 in that chunk could fail CI independently of boot size.

## Dependency blockers

Re-evaluated on 2026-12-22. Items marked "resolved" are kept for history.

| Dependency | Status | Blocking? |
|---|---|---|
| Solid 2.0 final | Shipped 2026-11-17 (latest `2.0.6` on 2026-12-20) | Resolved for GA, **watch post-GA churn** (`@solidjs/signals@2.0.6` landed 33+ fixes) and **boot size** (see [risky sites](#risky-sites)). |
| `@solidjs/router` 2 | Stable (`2.0.0` on 2026-11-17, `2.0.1` latest) | Resolved as a dependency, **high migration scope** (full config-object rewrite of `App.tsx`, `renderWithRouter`, and 7 router test files). |
| `@kobalte/core` 2 | Stable (`2.0.0` on 2026-11-28, `2.1.1` on 2026-12-14) | Review done (**manageable, not blocking** once churn settles): fix the `RepoSelector.tsx` root import, audit all 13 Kobalte consumers for explicit `undefined` props, re-test `createInertOthers` modals, note 19 direct runtime deps. |
| `@solidjs/testing-library` 1.0 | Still RC (`1.0.0-rc.2`, last commit 2026-10-21); `latest` is Solid 1 `0.8.10` | **Blocking** unless the team accepts one of the alternatives in go/no-go criterion 3. 78 files in `tests/` depend on it; see the [status snapshot](#status-snapshot) for its maintenance risks. |
| `@sentry/solid` Solid 2 support | `@sentry/solid/solid2` in `11.15.0+` (`11.29.0` latest) | **Low technical risk, still Alpha.** Client code is a ~50-line wrapper over `@sentry/browser` + `configureClientErrors` (tree-shakes cleanly for `init` + `captureException`; tracing unused here), but Sentry still documents `/solid2` as Alpha. |
| `@solidjs/vite-plugin` 3 | Stable (`3.0.1`); requires Vite 8 or 9 | Not blocking (Vite 8.4.2 here), but verify compatibility with `@cloudflare/vite-plugin`, `vite-plugins/csp-hashes.ts`, and `vite-plugins/build-meta.ts`. |
| `solid-migration-assistant` | npm `0.2.1` (Aug 2026, RC-era); GitHub updated through Nov 9, 2026 | Not blocking. Advisory only; npm artifact predates GA. |
| `@solidjs/web` | `2.0.6` | New required dependency (replaces `solid-js/web`; peer of router 2 and Kobalte 2). |

## Solid 1.x EOL and maintenance posture

**No formal EOL date has been announced for Solid 1.x** (SolidJS does not publish an official LTS/EOL schedule). As of 2026-12-22:

- `solid-js@1.9.x` is actively maintained on branch `1.x` (`v1-latest` dist-tag, docs at `v1.solidjs.com`). `1.9.20` (Nov 19, 2026) added Trusted Types support and `1.9.21` (Dec 12, 2026) added CI publishing with npm provenance (`#5285`), a sign of continued maintenance.
- `@kobalte/core@0.13.x` is in bug-fix-only maintenance (`0.13.15` on Nov 29, 2026; new components ship on `2.x` only).
- `@solidjs/router@1.x` (`1.0.3`, Nov 11, 2026) and `vite-plugin-solid@2.x` (`2.11.17`, Nov 18, 2026, whose peer range already includes Vite 9) remain patched.
- `@sentry/solid` keeps Solid 1 at the package root in v11; we found no announcement of its removal in v12.

**Practical EOL triggers to watch:** `vite-plugin-solid@2.x` no longer keeping up with new Vite or Vitest majors, `@sentry/solid` v12 dropping Solid 1 root support, or an unpatched client-side CVE on `1.9.x`. (Note: the `seroval` advisories concern serializing and deserializing untrusted data, which Solid uses for SSR; this SPA does no SSR, and `seroval` is not in the client bundle. Our lockfile resolves `seroval` `1.6.12`, which covers the advisories in GitHub's global database as of 2026-12-22. The maintainer's own list has later ones that still affect it and are fixed only in newer minors, and `solid-js` `1.9.21` still requires `~1.6.11`, so Solid 1 cannot pick up those fixes without an override.)

## Framework alternatives evaluated (2026-12-22)

Evaluated whether migrating away from Solid altogether would justify a rewrite. Bundle figures are third-party and approximate; none were measured on this app:

- **Svelte 5 (`5.63.0`) + Bits UI (`2.24.3`):** Strongest headless UI and GA testing library (`@testing-library/svelte@5.4.2`), but stable `oxlint --type-aware` skips `.svelte` files (`oxc-project/oxc#30721`; draft PR `#31011`), its minimal-app bundle (`14.9 KB` gzip in `solidjs/solid#2883`) is no smaller than Solid 2's, and it requires a 100% SFC rewrite.
- **Preact 11 (`11.3.0`) + `@preact/signals`:** Stays in `.tsx` and small, but lacks a native Kobalte equivalent (React headless libraries must run through `preact/compat`, where breakage has been reported, e.g. `mui/base-ui#4670`) and loses `createStore` + keyed `reconcile`.
- **Vue 3.6 Vapor (`3.6.0-rc.20`) + Reka UI:** Vue 3.6 is still RC, experimental `reka-ui/vapor` explicitly throws in Node/`happy-dom` (requires a real browser for tests), mixing in VDOM components costs about `20 KB` brotli for the second runtime, and `oxlint --type-aware` skips `.vue` files.
- **React 19 (`19.3.1`) + React Compiler + Base UI:** Unmatched ecosystem stability and `.tsx` Oxlint support, but React + ReactDOM alone is about `60 KB` gzip (`solidjs/solid#2883`), which uses up nearly all of our `68 KB` boot cap before router, Zod, or UI code.

**Conclusion:** Stay in the Solid ecosystem (Solid 1.9.x now, gated upgrade to Solid 2.0 later).

## Go/no-go criteria

Move to a migration branch when all of these hold (or a v1 EOL trigger above forces an early move):

1. Solid 2.0 final is out and post-GA patch churn has settled. **GA met; churn still settling (`2.0.6`).**
2. `@kobalte/core` 2.x is stable and breaking changes for our 6 primitives are reviewed. **Met** (actionable list documented above; watch `2.1.x` stabilization).
3. `@solidjs/testing-library` 1.0 is stable GA, or the team explicitly accepts either running on the RC or replacing it with a small local wrapper over `@solidjs/web`'s `render()` + `@testing-library/dom`. **Not met (`1.0.0-rc.2`).**
4. `@sentry/solid/solid2` exits Alpha (or passes a spike with our lazy facade and a stubbed/staging DSN). **Not met (Alpha, spike not run).**
5. `pnpm bundle:report` on a throwaway Solid 2 worktree spike measures exact combined boot JS against the `68 KB` cap and `scripts/bundle-baseline.json` (`58,966 B` + `512 B`) — either passing or informing an explicit budget revision. **Not done.**

The current result is **no-go** because of criteria 1 (churn), 3, 4, and 5.

## Suggested migration order

The packages in step 1 share `^2` peer ranges and must be bumped together, so nothing builds cleanly until the later steps catch up. Land steps 1–7 as separate commits on one migration branch, and require `pnpm typecheck`, `pnpm lint`, `pnpm test`, and `pnpm test:e2e` to be green before that branch merges. Work that Solid 1 already supports, such as the `RepoSelector.tsx` Accordion import, can ship to `main` beforehand:

1. **Tooling, compiler, and types.** Remove the `renovate.json` rule that disables major updates for `solid-js`, `@solidjs/router`, and `@kobalte/core`. Replace `vite-plugin-solid` with `@solidjs/vite-plugin` 3, add `@solidjs/web`, bump `solid-js`, `@solidjs/router`, and `@kobalte/core` together (shared `^2` peer), and upgrade `@solidjs/testing-library` to 1.0 (or its replacement from criterion 3) along with `tests/solid-singleton.ts` and its test, so later steps can be tested as they land. Update `tsconfig.json` `jsxImportSource` to `"@solidjs/web"`, move `solid-js/web` and 7 `type { JSX }` imports to `@solidjs/web`, and check compatibility with `@cloudflare/vite-plugin`, `vite-plugins/csp-hashes.ts`, and `vite-plugins/build-meta.ts`.
2. **Router rewrite.** Rewrite `App.tsx` and `UpdateNavigator` from `<Router>`/`<Route>`/`<Navigate>` to `createRouter({ routes, history })` config objects; rewrite `tests/helpers/index.tsx` (`renderWithRouter`) and the 7 router test files to `memoryHistory()`, and update the `vi.mock` router stubs.
3. **Stores and synchronous-DOM hazards.** Update `solid-js/store` imports to `solid-js` (5 files in `src/`, 6 test files besides `solid-singleton`); drop `produce(` wrappers (`stores/view.ts`, `stores/config.ts`, `PersonalSummaryStrip.tsx`, `DashboardPage.tsx`); rewrite `reconcile(next, "id")(draft.field)`; rename `unwrap(` → `snapshot(` (including the one in `tests/`); remove `batch(`; convert the remaining path-style and object-form setters to draft writes. Add `flush()` inside `withScrollLock` in `lib/scroll.ts`. Re-check code that reads a signal or store right after writing it, starting with the `isRefreshing()` guard in `services/poll.ts`, and re-verify the `sortedOrgStates` freeze-on-edit tests.
4. **Effects and `on()`.** Convert all 74 `createEffect(` lines (28 files) to split `(compute, apply)` form, starting with the 15 `on(` lines across 9 files (using `{ defer: true }` as the 3rd arg). Convert `onMount` to `onSettled` and effect-body `onCleanup()` calls to returned cleanups, as described under [risky sites](#risky-sites). Ensure no `onCleanup()` writes signals and no `ref` callbacks depend on `getOwner()`, and check the `untrack`, `getOwner`, and `runWithOwner` uses.
5. **Async and resources.** Replace `createResource` in `OrgSelector.tsx` with an async `createMemo` under `<Loading>`/`<Errored>`; rename `<Suspense>` → `<Loading>` and `<ErrorBoundary>` → `<Errored>` (unwrapping `err()`); re-verify `lib/chunk-reload.ts`'s stale-chunk reload hold.
6. **Components and Sentry.** Replace `<Index>` → `<For keyed={false}>` and `classList=` → array `class`; lowercase the 4 camelCase HTML attributes; pass `"true"`/`"false"` strings to boolean `aria-*` attributes; re-verify `Tooltip.tsx` focus restore and hover timers; switch `RepoSelector.tsx` to `@kobalte/core/accordion` + `<Accordion>`, audit all 13 Kobalte consumers for explicit `undefined` props, and move `lib/sentry-init.ts` and the type import in `lib/sentry.ts` to `@sentry/solid/solid2` (deduplicating `<Errored>` capture in `App.tsx`). Update the import guard in `tests/build/bundle-separation.test.ts`, and the four `no-restricted-imports` entries in `.oxlintrc.json`: both match the exact specifier `@sentry/solid`, so neither would catch an eager `@sentry/solid/solid2` import. Update the `@sentry/solid` mocks in `tests/lib/` too.
7. **Tests and bundle verification.** Add `flush()` where tests assert synchronously after signal/store writes, audit the 291 `createRoot()` calls in `tests/` for the new parent-ownership rule, verify Kobalte 2 `createInertOthers` modal tests in `happy-dom`, and run `pnpm bundle:report` to evaluate/re-baseline `scripts/bundle-baseline.json`.

## Re-running the inventory

```bash
pnpm solid2:inventory   # package.json script that runs: bash scripts/solid2-inventory.sh
```

The script is read-only, scans `src/` only, and works with both GNU and BSD (macOS) `grep`. It prints a summary table (API, line count, file count) and then a per-API file list with per-file line counts. Zero matches are reported as `0` rather than failing the run.

`on(`, `batch(`, and `produce(` use the POSIX ERE boundary class `(^|[^.[:alnum:]_$])` so they do not match method calls or identifiers that merely end in those names (`button(`, `.on(`, `$on(`). `\w` is not a valid class escape inside a POSIX bracket expression, which is why the class is spelled out. If the `on(` count ever jumps into the hundreds, the boundary class has regressed.

The counts under "Additional surfaces" and the Kobalte consumer list are not covered by the script. Reproduce them with:

```bash
grep -rnE '\bunwrap\(' src tests
grep -rlE 'import.*\bJSX\b.*solid-js' src tests
grep -rnE '\b(tabIndex|readOnly|maxLength|colSpan|rowSpan|autoFocus)=' src
grep -rnE '[[:space:]]on[a-z]+=\{' src
grep -rnE 'aria-(pressed|expanded|checked|busy|invalid)=\{' src | wc -l
grep -rnE '\bset(Config|DashboardData|ViewState|ExpandedWorkflows)\(' src  # subtract produce() calls and one comment
grep -rl '@solidjs/testing-library' tests | wc -l
grep -rnE '\brender\(' tests | wc -l
grep -rnE 'createRoot\(' tests | wc -l
grep -rlE 'createRoot\(' tests | wc -l
grep -rl 'untrack(' src
grep -rl '<MemoryRouter' tests
grep -rl '@kobalte/core' src
```

Because the doc is curated, after re-running the script update the counts in the [API inventory](#api-inventory) section and the "Last updated" date in the [status snapshot](#status-snapshot) by hand, and re-check the version table against npm and the linked release pages.
