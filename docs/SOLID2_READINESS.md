# Solid 2 readiness

This document tracks what it would take to move GitHub Tracker from SolidJS 1.9 to Solid 2.0. It is **curated by hand**: [`scripts/solid2-inventory.sh`](../scripts/solid2-inventory.sh) prints the raw numbers, but its output is never written into this file automatically. Re-run the script (see [Re-running the inventory](#re-running-the-inventory)) and update the tables below when the codebase or the ecosystem changes.

**Decision: no-go for now.** Solid 2.0 and most of the ecosystem are stable, and a deeper 2026-12-22 audit closed the previously unverified API, Kobalte, Router, Sentry, bundle-size, v1 EOL, and framework-alternative questions. Hard blockers remain: `@solidjs/testing-library` 1.0 is still a release candidate (`1.0.0-rc.2`), Solid 2 + Router 2 adds an estimated **+10–12 KB gzip** to routed SPA boot bundles (threatening our `68 KB` cap and breaking the `scripts/bundle-baseline.json` ratchet of `59,386 B ± 512 B`), `@sentry/solid/solid2` is still labeled Alpha, and post-GA patch churn is high (`@solidjs/signals@2.0.6` landed 33+ fixes on 2026-12-20; `@kobalte/core@2.1.1` landed 33 fixes on 2026-12-14). Meanwhile Solid 1.9.x has **no announced EOL date** and remains actively maintained. No migration work has started and nothing in `src/` has been changed for Solid 2.

## Status snapshot

_Last updated: 2026-12-22._

Solid 2.0 final shipped on 2026-11-17 ("The Long Hold"). The 2.0 release candidates started on 2026-08-13 with `v2.0.0-rc.0`, which froze the API.

| Package | Pinned here | Latest (Solid 2 line) | Status |
|---|---|---|---|
| `solid-js` | 1.9.17 | 2.0.6 | Stable (`2.0.6` on 2026-12-20; early post-GA churn: 33+ fixes in `@solidjs/signals@2.0.6`). The 1.x line continues actively under `v1-latest` (`1.9.21` on 2026-12-12, now with CI OIDC npm provenance). |
| `@solidjs/router` | 1.0.0 | 2.0.1 | Stable (`2.0.0` on 2026-11-17, `2.0.1` on 2026-11-20; 1.x continues as `1.0.3`). **Full API rewrite:** removed `<Router>`, `<MemoryRouter>`, `<Route>`, `<A>`, and `<Navigate>` in favor of config-object `createRouter({ routes, history })` + `memoryHistory()`. Peers: `solid-js ^2.0.0`, `@solidjs/web ^2.0.0`. |
| `@kobalte/core` | 0.13.14 | 2.1.1 | Stable (`2.0.0` on 2026-11-28, `2.1.1` on 2026-12-14). `0.13.x` is in bug-fix-only maintenance (`0.13.15` on 2026-11-29). **Verified breaking changes:** removed the root `"."` package export (only `"./*"` subpaths exported) and `.Root` aliases; switched `ariaHideOutside` → `createInertOthers` (`2.1.1`); explicit `undefined` props now override defaults via Solid 2 `merge`; expands to 19 direct runtime dependencies (16 `@solid-primitives/*`). |
| `@solidjs/testing-library` | 0.8.10 | 1.0.0-rc.2 (`next` tag) | **Not stable (blocking).** `latest` on npm is still Solid 1 (`0.8.10`). Last commit on `next` was 2026-10-21 (devDeps still pin `solid-js@2.0.0-rc.16`), imports `createErrorBoundary` from non-semver `solid-js/internal`, has bus factor 1 (`Alex Lohr` 87% of recent commits), and has no CI release workflow (manual npm publish). Peers: `solid-js >=2.0.0-0`, `@solidjs/web >=2.0.0-0`. |
| `vite-plugin-solid` | 2.11.14 | `@solidjs/vite-plugin` 3.0.1 | Renamed (`3.0.1` on 2026-11-17; Solid 1 line continues as `vite-plugin-solid@2.11.17`). Requires Vite `^8 || ^9` and Node `>=22.12.0` (this repo is on Vite 8.3.7 and Node >=26). Defaults to native Rust/OXC `@solidjs/compiler` (23x–58x faster); `@babel/core` and `@solidjs/babel-plugin` are optional peers. No longer auto-sets Vitest `environment: "jsdom"` (our configs already set `happy-dom`). |
| `@sentry/solid` | 11.9.0 | 11.29.0 | Solid 2 support lives in `@sentry/solid/solid2` (first shipped in `11.15.0`/`11.16.0`, Nov 2026; root stays Solid 1 throughout v11). Still labeled **Alpha** in Sentry docs, though source inspection of `packages/solid/src/solid2/client/` confirms the client entry is a minimal ~40-LOC wrapper over `@sentry/browser` + Solid 2 `configureClientErrors` (`<Errored>` capture with `owner_path`/`boundary_path`). This repo disables tracing (`init` + `captureException` only), so `/solid2/solidrouter` is not needed. |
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
- [`@solidjs/vite-plugin` `README.md`](https://github.com/solidjs/solid-vite-plugin/blob/main/README.md) and [`3.0.0` release](https://github.com/solidjs/solid-vite-plugin/releases/tag/%40solidjs/vite-plugin%403.0.0)
- [`@solidjs/testing-library` `next` branch](https://github.com/solidjs/solid-testing-library/tree/next)
- [Sentry Solid 2 docs](https://docs.sentry.io/platforms/javascript/guides/solid/solid-2/) and [`packages/solid/src/solid2`](https://github.com/getsentry/sentry-javascript/tree/master/packages/solid/src/solid2)
- [Solid bundle audit `#2883`](https://github.com/solidjs/solid/issues/2883), [AheadKit 5-page SPA bundle study](https://aheadkit.hashnode.dev/solid-2-0-on-a-bigger-app-does-the-bundle-gap-shrink), [Barq benchmarks](https://salamaashoush.github.io/barq/reference/benchmarks), and [Pyreon benchmarks](https://pyreon.dev/compare/solid/)
- [`solid-migration-assistant`](https://www.npmjs.com/package/solid-migration-assistant) (`0.2.1` on npm predates 2.0 GA; [GitHub repo](https://github.com/solidjs-community/solid-migration-assistant) received codemod updates through 2026-11-09)

## API inventory

Counts come from `scripts/solid2-inventory.sh` over `src/` (`*.ts` and `*.tsx`) on 2026-12-22, supplemented with audits of `unwrap(`, `JSX` type imports, router test files, and `tests/` render sites. Script counts are **raw line matches**: import lines, comments, and same-named local helpers are included. "Files" is the number of distinct files with at least one match. Zero rows are kept so a future regression (someone adding `createResource` again) is visible.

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
| `<Suspense` | 3 | 3 | `<Loading fallback={...}>` | `App.tsx` wraps the router (lazy route components); `DashboardPage.tsx` and `CustomTabsSection.tsx` wrap the lazily loaded `CustomTabModal`. |
| `ErrorBoundary` | 4 | 2 | `<Errored fallback={(error) => ...}>` | `App.tsx` and one comment in `lib/chunk-reload.ts`. Fallback receives an error **accessor** (`error()`); unwrap before passing to `reportBoundaryError` / `handleRouteError`, and deduplicate with `@sentry/solid/solid2`'s `configureClientErrors`. |
| `<For` | 55 | 32 | Single `<For>`; default (keyed) mode matches 1.x `For` | Default receives `(item, indexAccessor)`. Mostly a no-op migration. |
| `<Index` | 3 | 1 | `<For keyed={false}>` | Only `RepoSelector.tsx`. Verified in `MIGRATION.md`: `keyed={false}` receives `(itemAccessor, numericIndex)` (matches 1.x `Index`); key-function mode `keyed={(item) => key}` receives `(itemAccessor, indexAccessor)`. |
| `onMount` | 28 | 12 | `onSettled` | Verified in `MIGRATION.md`: runs post-settle and returns an optional cleanup function. Audit async bootstraps to confirm settle timing. |
| `mergeProps` | 0 | 0 | `merge(...sources)` | Not used directly, but Kobalte 2 uses `merge` internally where explicit `undefined` overrides defaults. |
| `splitProps` | 0 | 0 | `omit(props, "a", "b")` | Not used. |
| `.Provider` | 0 | 0 | Context object is itself the component (`<Ctx value={...}>`) | Not used. |
| `createEffect(` | 74 | 28 | Split form `createEffect(compute, apply, options?)` | Heaviest sites: `DashboardPage.tsx` (21), `services/poll.ts` (9), `App.tsx` (5), tabs (12+). Single-arg `createEffect` throws `[MISSING_EFFECT_FN]` in dev and `TypeError` in prod. |
| `classList=` | 4 | 2 | Object or array `class` (`class={["base", { active: cond() }]}`) | `ToastContainer.tsx` and `RepoSelector.tsx`. Compile error in 2.0. |
| `from "solid-js/web"` | 1 | 1 | `from "@solidjs/web"` | `index.tsx` (`render`). Adds `@solidjs/web` as a dependency. |
| `from "solid-js/store"` | 5 | 5 | `from "solid-js"` | The store moved into core. Import-only change. |

Additional surfaces audited outside `scripts/solid2-inventory.sh`:

- **`unwrap(` → `snapshot(`**: 10 calls in `DashboardPage.tsx` (+ 1 in `tests/`).
- **`import type { JSX } from "solid-js"`**: 6 files in `src/` (`App.tsx`, `ItemRow.tsx`, `Section.tsx`, `SettingRow.tsx`, `RepoGroupHeader.tsx`, `Tooltip.tsx`) + `tests/helpers/index.tsx` must move to `@solidjs/web` (or `Element` from `solid-js`), alongside `tsconfig.json` `"jsxImportSource": "@solidjs/web"`.
- **Lowercase `on*` handlers / camelCase HTML attrs (`tabIndex`, `readOnly`, etc.)**: **0** occurrences in `src/` (clean).
- **Test surface**: **68 test files** import `@solidjs/testing-library` (~1,259 `render()` calls), **253 `createRoot()`** calls across `tests/`, and **10 test files** use `<MemoryRouter>` / `createMemoryHistory()` / `renderWithRouter`.
- **Other APIs to check during migration**: `lazy()` (`lib/chunk-reload.ts`), `createRoot` (`services/poll.ts:216` — module-level unowned, safe; nested `createRoot()` is now parent-owned unless wrapped in `runWithOwner(null, ...)`), `untrack` (8 files), and `getOwner` / `runWithOwner` (`App.tsx`).

### Risky sites

These are the places where a mechanical rewrite is most likely to change behaviour.

**`@solidjs/router` v2 full rewrite (`App.tsx`, `UpdateNavigator`, `tests/helpers/index.tsx`, 10 router test files).** Router 2.0.0 deleted `<Router>`, `<MemoryRouter>`, `<Route>`, `<A>`, and `<Navigate>`. `App.tsx` must switch to `createRouter({ routes, history })` with config objects (`defineRoutes(...)`), `<Router>{props => ...}</Router>` render-prop layout for `UpdateNavigator`, and `useNavigate()`/preload redirects in place of `<Navigate>`. All 10 router test files and `renderWithRouter` must migrate from `<MemoryRouter>` + `createMemoryHistory()` to `memoryHistory(initialPath)`.

**Synchronous DOM-update assumption in `lib/scroll.ts` (`withScrollLock`).** `withScrollLock(fn)` (also the `prefers-reduced-motion` path of `withFlipAnimation` in `RepoLockControls.tsx`) assumes Solid mutates the DOM synchronously inside `fn()` before calling `window.scrollTo(0, y)`. Under Solid 2's microtask-staged writes, `scrollTo` runs *before* the DOM reorders, silently breaking scroll preservation unless `flush()` is called immediately after `fn()`. (The animated `requestAnimationFrame` paths in `withFlipAnimation`, `TrackedTab.tsx`, and `JiraAssignedTab.tsx` survive because microtasks flush before the next frame.)

**`on()`-heavy effects in `components/dashboard/DashboardPage.tsx`** (5 `on(` calls, 21 `createEffect(` lines). Several effects depend on a small set of triggers and read other reactive values untracked inside the callback:

- Jira key detection depends on `[titleFingerprint, jiraAuthed]` and reads the dashboard store, Jira client, and config untracked — keep only the two triggers in `compute` and the rest in `apply`.
- Four `{ defer: true }` effects map to `createEffect(compute, apply, { defer: true })` (verified in `MIGRATION.md`).
- The Renovate dashboard body fetch uses `[() => coordinator()?.lastRefreshAt(), isGitHubApiOutage]` with an in-flight guard (`_fetchingDashboardBodies`); return the tuple from `compute` so `apply` sees a consistent snapshot.
- `lib/field-persistence.ts` uses `on(options.isReadOnly, (readOnlyNow, wasReadOnly) => ...)`. In 2.0, `apply` receives `(value, prev)` where `prev` is `undefined` on first run; rewrite explicitly.
- In `solid-js@2.0.5+`, writing signals/stores inside `onCleanup()` throws `REACTIVE_WRITE_IN_OWNED_SCOPE` in dev (only cleanups returned from `apply` or `onSettled` may write), and `ref` callbacks are unowned (`getOwner() === null`).

**Kobalte 0.13 → 2.1.1 breaking changes (`RepoSelector.tsx` and 9 Kobalte wrappers).**

- `RepoSelector.tsx:21,718` imports `{ Accordion } from "@kobalte/core"` and renders `<Accordion.Root>`. Both are **removed** in Kobalte 2 (`packages/core/package.json` exports only `"./*"`, and `.Root` aliases are gone) — switch to `@kobalte/core/accordion` and `<Accordion>`.
- Solid 2's `merge` treats explicit `undefined` as an override; audit all 9 Kobalte wrapper components (`Tooltip`, `FilterPopover`, `SortDropdown`, `NotificationDrawer`, `CustomTabModal`, `DependencyExclusionModal`, `GitHubStatusBadge`, `IgnoreBadge`, `TabBar`) for `prop={props.optional}` patterns that could clobber Kobalte defaults.
- Kobalte `2.1.1` replaced `ariaHideOutside` with `createInertOthers` (`#860`) and updated Presence exit-animation handling (`#840`); re-verify modal/dialog happy-dom and E2E tests.

**The `createMemo` plain-`let` cache in `components/onboarding/RepoSelector.tsx`** (`sortedOrgStates`). The memo mutates plain `let` variables (`frozenOrder`, `frozenOrgsKey`) as a memoization cache. Converting them to signals remains illegal (throws `REACTIVE_WRITE_IN_OWNED_SCOPE` in dev); re-verify the freeze-on-edit tests under microtask-staged updates.

**`produce` / `reconcile` / `unwrap` store helpers.**

- `stores/view.ts` (31 `produce`), `stores/config.ts` (7), `PersonalSummaryStrip.tsx` (5), and `DashboardPage.tsx` (4 `produce`, 17 `reconcile`, 10 `unwrap`, 6 `batch`): drop `produce(` wrappers, rewrite `reconcile(next, "id")(draft.field)`, rename `unwrap` → `snapshot`, and drop `batch(`.
- Re-check `DashboardPage.tsx` hot-poll mutations that capture values (`terminalPrIds`) out of setters and any code/test reading a store on the line immediately after a write (sees old value until next microtask or `flush()`).
- Optional post-migration win: Solid 2's `createStore(value, { shallow: true })` is purpose-built for wholesale-replaced polling lists like `dashboardData`.

**`<Suspense>` plus `lazy()`.** `lib/chunk-reload.ts` deliberately returns a never-resolving promise after a stale-chunk failure so the page stays on the fallback while reloading. Confirm `<Loading>` preserves that hold and `<Errored>` at the app root still catches genuine chunk-load failures.

**Lazy-activated tooltip in `components/shared/Tooltip.tsx`.**

- `children()` is confirmed still exported in `solid-js@2.0.6` (`packages/solid/src/index.ts`), so child node preservation across the placeholder swap stays viable.
- Recording `document.activeElement` before flipping the activation signal changes timing under microtask batching because the `<Show>` swap is no longer synchronous; re-verify focus restore and hover-timer tests.
- `onMount` becomes `onSettled`, and `createEffect(on(...))` becomes a split effect.

**Boot bundle-size budget collision.** Independent 2026 benchmarks show Solid 2.0's `@solidjs/signals` core + `@solidjs/router` v2 (which bundles ~19.8 KB pre-minify of `query`/form-action code even when unused) adds **~+10–12 KB gzip** on a comparable 5-page routed SPA (`15.38 → 27.70 KB gzip`, AheadKit; minimal floor `4.2 → ~9.8 KB gzip`, `solidjs/solid#2883`). Against `scripts/bundle-baseline.json` (`59,386 B ± 512 B`) and the `68 KB` (`69,632 B`) combined initial boot cap, a Solid 2 build is projected to break the ratchet immediately and push right up against or past the `68 KB` hard cap.

## Dependency blockers

Re-evaluated on 2026-12-22. Items marked "resolved" are kept for history.

| Dependency | Status | Blocking? |
|---|---|---|
| Solid 2.0 final | Shipped 2026-11-17 (latest `2.0.6` on 2026-12-20) | Resolved for GA, **watch post-GA churn** (`@solidjs/signals@2.0.6` landed 33+ fixes) and **+10–12 KB gzip boot size**. |
| `@solidjs/router` 2 | Stable (`2.0.0` on 2026-11-17, `2.0.1` latest) | Resolved as a dependency, **high migration scope** (full config-object rewrite of `App.tsx`, `renderWithRouter`, and 10 router test files). |
| `@kobalte/core` 2 | Stable (`2.0.0` on 2026-11-28, `2.1.1` on 2026-12-14) | Review done (**manageable, not blocking** once churn settles): fix `RepoSelector.tsx` root import & `<Accordion.Root>`, audit 9 wrappers for explicit `undefined` props, re-test `createInertOthers` modals, note 19 direct runtime deps. |
| `@solidjs/testing-library` 1.0 | Still RC (`1.0.0-rc.2`, last commit 2026-10-21); `latest` is Solid 1 `0.8.10` | **Blocking.** 68 test files (1,259 `render()` calls) depend on it; RC pins `2.0.0-rc.16`, imports `solid-js/internal`, has bus factor 1, and publishes manually with no CI release workflow. |
| `@sentry/solid` Solid 2 support | `@sentry/solid/solid2` in `11.15.0+` (`11.29.0` latest) | **Low technical risk, still Alpha.** Client code is a clean ~40-LOC wrapper over `@sentry/browser` + `configureClientErrors` (tree-shakes cleanly for `init` + `captureException`; tracing unused here), but Sentry still documents `/solid2` as Alpha. |
| `@solidjs/vite-plugin` 3 | Stable (`3.0.1`); requires Vite 8 or 9 | Not blocking (Vite 8.3.7 here), but verify compatibility with `@cloudflare/vite-plugin`, `vite-plugins/csp-hashes.ts`, and `vite-plugins/build-meta.ts`. |
| `solid-migration-assistant` | npm `0.2.1` (Aug 2026, RC-era); GitHub updated through Nov 9, 2026 | Not blocking. Advisory only; npm artifact predates GA. |
| `@solidjs/web` | `2.0.6` | New required dependency (replaces `solid-js/web`; peer of router 2 and Kobalte 2). |

## Solid 1.x EOL and maintenance posture

**No formal EOL date has been announced for Solid 1.x** (SolidJS does not publish an official LTS/EOL schedule). As of 2026-12-22:

- `solid-js@1.9.x` is actively maintained on branch `1.x` (`v1-latest` dist-tag, docs at `v1.solidjs.com`). `1.9.20` (Nov 19, 2026) added Trusted Types support and `1.9.21` (Dec 12, 2026) added a dedicated CI OIDC npm provenance release workflow (`#5285`) — strong operational evidence against abrupt abandonment.
- `@kobalte/core@0.13.x` is in bug-fix-only maintenance (`0.13.15` on Nov 29, 2026; new components ship on `2.x` only).
- `@solidjs/router@1.x` (`1.0.3`, Nov 11, 2026) and `vite-plugin-solid@2.x` (`2.11.17`, Nov 18, 2026, with Vite 8 and Vitest 5 fixes) remain patched.
- `@sentry/solid` keeps Solid 1 at the package root throughout v11 with no announced v12 removal.

**Practical EOL triggers to watch:** `vite-plugin-solid@2.x` declining future Vite 9 / Vitest 6 support, `@sentry/solid` v12 dropping Solid 1 root support, or an unpatched client-side CVE on `1.9.x`. (Note: 2026 `seroval` CVEs affect SSR deserialization only and are patched in `solid-js >= 1.9.16`; this SPA executes zero SSR.)

## Framework alternatives evaluated (2026-12-22)

Evaluated whether migrating away from Solid altogether would justify a rewrite (full comparison in `hack/research/fix-search-secondary-rate-limit-1797960357-solid-v2-migration.md`):

- **Svelte 5 (`5.63.0`) + Bits UI (`2.24.3`):** Strongest headless UI and GA testing library (`@testing-library/svelte@5.4.2`), but stable `oxlint --type-aware` skips `.svelte` files (`oxc-project/oxc#30721`; draft PR `#31011`), baseline bundle (~14–21 KB gzip) is no smaller than Solid 2, and it requires a 100% SFC rewrite.
- **Preact 11 (`11.3.0`) + `@preact/signals`:** Stays in `.tsx` and small (~6–11 KB gzip), but lacks a native Kobalte equivalent (Radix breaks under `preact/compat`, Base UI has TS/interop friction and ~12.5 KB/component) and loses `createStore` + keyed `reconcile`.
- **Vue 3.6 Vapor (`3.6.0-rc.19`) + Reka UI:** Vue 3.6 is still RC, experimental `reka-ui/vapor` explicitly throws in Node/`happy-dom` (requires a real browser for tests), mixing VDOM incurs a `+20 KB` brotli dual-runtime cliff, and `oxlint --type-aware` skips `.vue` files.
- **React 19 (`19.3.1`) + React Compiler + Base UI:** Unmatched ecosystem stability and `.tsx` Oxlint support, but `51–66 KB gzip` framework floor alone breaches our boot budget before router, Zod, or UI code.

**Conclusion:** Stay in the Solid ecosystem (Solid 1.9.x now, gated upgrade to Solid 2.0 later).

## Go/no-go criteria

Move to a migration branch when all of these hold (or a v1 EOL trigger above forces an early move):

1. Solid 2.0 final is out and post-GA patch churn has settled. **GA met; churn still settling (`2.0.6`).**
2. `@kobalte/core` 2.x is stable and breaking changes for our 6 primitives are reviewed. **Met** (actionable list documented above; watch `2.1.x` stabilization).
3. `@solidjs/testing-library` 1.0 is stable GA, or the team explicitly accepts either running on the RC or replacing it with a small local wrapper over `@solidjs/web`'s `render()` + `@testing-library/dom`. **Not met (`1.0.0-rc.2`).**
4. `@sentry/solid/solid2` exits Alpha (or passes a spike with our lazy facade and a stubbed/staging DSN). **Not met (Alpha, spike not run).**
5. `pnpm bundle:report` on a throwaway Solid 2 worktree spike measures exact combined boot JS against the `68 KB` cap and `scripts/bundle-baseline.json` (`59,386 B ± 512 B`) — either passing or informing an explicit budget revision. **Not done.**

The current result is **no-go** because of criteria 1 (churn), 3, 4, and 5.

## Suggested migration order

Do each step on its own branch (or stacked commits inside the lockstep peer-bump branch) so regressions bisect cleanly, and keep `pnpm typecheck`, `pnpm lint`, `pnpm test`, and `pnpm test:e2e` green:

1. **Tooling, compiler, and types.** Remove the `renovate.json` rule that disables major updates for `solid-js`, `@solidjs/router`, and `@kobalte/core`. Replace `vite-plugin-solid` with `@solidjs/vite-plugin` 3, add `@solidjs/web`, bump `solid-js`, `@solidjs/router`, and `@kobalte/core` together (shared `^2` peer). Update `tsconfig.json` `jsxImportSource` to `"@solidjs/web"`, move `solid-js/web` and 7 `type { JSX }` imports to `@solidjs/web`, and check compatibility with `@cloudflare/vite-plugin`, `vite-plugins/csp-hashes.ts`, and `vite-plugins/build-meta.ts`.
2. **Router rewrite.** Rewrite `App.tsx` and `UpdateNavigator` from `<Router>`/`<Route>`/`<Navigate>` to `createRouter({ routes, history })` config objects; rewrite `tests/helpers/index.tsx` (`renderWithRouter`) and all 10 router test files to `memoryHistory()`.
3. **Stores and synchronous-DOM hazards.** Update `solid-js/store` imports to `solid-js`; drop `produce(` wrappers (`stores/view.ts`, `stores/config.ts`, `PersonalSummaryStrip.tsx`, `DashboardPage.tsx`); rewrite `reconcile(next, "id")(draft.field)`; rename `unwrap(` → `snapshot(`; remove `batch(`. Add `flush()` inside `withScrollLock` in `lib/scroll.ts`.
4. **Effects and `on()`.** Convert all 74 `createEffect(` lines (28 files) to split `(compute, apply)` form, starting with the 15 `on(` lines across 9 files (using `{ defer: true }` as the 3rd arg). Replace `onMount` with `onSettled`. Ensure no `onCleanup()` writes signals and no `ref` callbacks depend on `getOwner()`.
5. **Async and resources.** Replace `createResource` in `OrgSelector.tsx` with an async `createMemo` under `<Loading>`/`<Errored>`; rename `<Suspense>` → `<Loading>` and `<ErrorBoundary>` → `<Errored>` (unwrapping `err()`); re-verify `lib/chunk-reload.ts`'s stale-chunk reload hold.
6. **Components and Sentry.** Replace `<Index>` → `<For keyed={false}>` and `classList=` → array `class`; switch `RepoSelector.tsx` to `@kobalte/core/accordion` + `<Accordion>`, audit all 9 Kobalte wrappers for explicit `undefined` props, and move `lib/sentry-init.ts` to `@sentry/solid/solid2` (deduplicating `<Errored>` capture in `App.tsx`).
7. **Tests and bundle verification.** Upgrade `@solidjs/testing-library` to `1.0.x`, update `tests/solid-singleton.ts` and its test for `@solidjs/web` / Solid 2 entries, add `flush()` where tests assert synchronously after signal/store writes, verify Kobalte 2 `createInertOthers` modal tests in `happy-dom`, and run `pnpm bundle:report` to evaluate/re-baseline `scripts/bundle-baseline.json`.

## Re-running the inventory

```bash
pnpm solid2:inventory   # package.json script that runs: bash scripts/solid2-inventory.sh
```

The script is read-only, scans `src/` only, and works with both GNU and BSD (macOS) `grep`. It prints a summary table (API, line count, file count) and then a per-API file list with per-file line counts. Zero matches are reported as `0` rather than failing the run.

`on(`, `batch(`, and `produce(` use the POSIX ERE boundary class `(^|[^.[:alnum:]_$])` so they do not match method calls or identifiers that merely end in those names (`button(`, `.on(`, `$on(`). `\w` is not a valid class escape inside a POSIX bracket expression, which is why the class is spelled out. If the `on(` count ever jumps into the hundreds, the boundary class has regressed.

Because the doc is curated, after re-running the script update the counts in the [API inventory](#api-inventory) table and the "Last updated" date in the [status snapshot](#status-snapshot) by hand, and re-check the version table against npm and the linked release pages.
