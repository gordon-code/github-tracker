# Deployment Guide

## Fork Deployment Checklist

If you're deploying your own instance of GitHub Tracker, choose a deployment path:

- **OAuth + Cloudflare Worker** — "Sign in with GitHub" button, requires a backend for the OAuth client secret exchange
- **Static-only (PAT)** — Host anywhere, no backend needed, users paste a Personal Access Token

### Static-only deployment (no Cloudflare Worker)

GitHub Tracker can run as a pure static site without the Cloudflare Worker backend.
Use a Personal Access Token (PAT) instead of OAuth — the PAT flow validates directly
against `api.github.com` with no server-side component.

**Host the client build output (`.cloudflare/output/v1/workers/default/assets/`) on any static platform:** GitHub Pages, Netlify, Vercel,
S3 + CloudFront, or any CDN that serves SPAs with `index.html` fallback for client-side
routing. Note: `public/.nojekyll` is copied into that directory during `pnpm run build`
— keep this file when deploying to GitHub Pages so Jekyll does not strip the `_app/` directory
containing hashed JS and CSS bundles.

**What works without a backend:**
- All dashboard features (Issues, PRs, Actions tabs)
- PAT authentication (classic `ghp_` or fine-grained `github_pat_`)
- All GitHub API calls (GraphQL + REST, direct to `api.github.com`)
- Full poll + hot poll refresh cycles
- Desktop notifications
- Multi-user tracking, upstream repo discovery, monitor-all mode
- Repo pinning/reordering, themes, ignore system
- IndexedDB caching + ETag optimization
- Plaintext settings export and import (client-side only)
- MCP server (separate Node.js process, independent of Worker)

**What does NOT work without a backend:**
- **OAuth login** — requires server-side `client_secret` exchange. Use a PAT instead.
  The "Sign in with GitHub" button will still appear on the login page but will fail
  if no `VITE_GITHUB_CLIENT_ID` is configured.
- **Sentry error reporting** — do NOT set `VITE_SENTRY_DSN` on static-only deploys.
  The Sentry SDK is configured with `tunnel: "/api/error-reporting"`, which doesn't
  exist on a static host. Setting a DSN causes the SDK to silently lose all error
  reports via 404s. Leave `VITE_SENTRY_DSN` empty to cleanly disable Sentry.
- **CSP violation reporting** — reports silently dropped (no user impact). The
  `report-uri /api/csp-report` directive in `public/_headers` will produce harmless
  404 console errors on static hosts. Optionally remove the `report-uri` and
  `report-to` directives if the noise is unwanted.
- **Jira token sealing** (planned) — requires server-side encryption
- **Encrypted-credentials export/import** — the credential seal/unseal endpoints
  (`/api/proxy/seal`, `/api/proxy/unseal`) run only on the Worker. Plaintext settings
  export and import still work on static-only deploys; only the optional
  encrypted-credentials bundle needs the backend.

**Security note:** The `public/_headers` file sets Content-Security-Policy and other
security headers. Ensure your static host serves these headers — Cloudflare Pages,
Netlify, and Vercel support `_headers` files natively. Other hosts may need manual
header configuration.

**Build for static deployment:**
```sh
pnpm install
pnpm run build
# Upload the contents of .cloudflare/output/v1/workers/default/assets/ to your static host
```
No `VITE_GITHUB_CLIENT_ID` or `VITE_TURNSTILE_SITE_KEY` is needed for PAT-only
deployments — leave them empty. OAuth login won't work without a client ID (use
PAT instead), and Turnstile is only used by the planned Jira integration.

### OAuth + Cloudflare Worker

1. **Create a GitHub OAuth App** — [Settings → Developer settings → OAuth Apps](https://github.com/settings/developers)
   - Set the callback URL to `https://YOUR-DOMAIN/oauth/callback`
2. **Update `cloudflare.config.ts`** — Change `domains: ["gh.gordoncode.dev"]` to your domain
3. **Set GitHub Actions secrets and variables** — See sections below
4. **Set Cloudflare Worker secrets** — See "First deployment" below: on a new Worker they are uploaded together with the first deploy, which must happen before CI can deploy. **Critical:** `ALLOWED_ORIGIN` must exactly match your deployment URL (e.g., `https://your-domain.example.com`). An incorrect value causes all API requests to fail with CORS errors.
5. **Provision the credential-nonce KV namespace** — See "Cloudflare KV Namespaces" section below. Required for the encrypted-credential import feature; skipping it makes every encrypted-credential import fail with a 503 (plaintext-config import still works).

**Verify configuration:** After the first deployment, run `pnpm validate:deploy` locally to check that all required
Cloudflare Worker secrets are set. In CI, the deploy workflow runs
`pnpm validate:deploy` automatically before building.

### Optional (both deployment paths)

5. **MCP relay** — If deploying to a custom domain, set `MCP_RELAY_ALLOWED_ORIGINS=https://YOUR-DOMAIN` when running the MCP server (`https://gh.gordoncode.dev` is allowed by default)
6. **Sentry error reporting** — Set `VITE_SENTRY_DSN` (build-time, via GitHub Actions variable) and `SENTRY_DSN` (Worker secret, via `pnpm exec cf workers secrets update --type secret_text`) to the **same** DSN value. The Worker tunnel (`/api/error-reporting`) validates the incoming envelope DSN against `env.SENTRY_DSN` — different values cause all Sentry events to silently return 403. Leave both empty to disable. **Worker-only** — does not work on static deploys.
7. **Cloudflare Turnstile** — Create a widget and set `VITE_TURNSTILE_SITE_KEY` in `.env`. Only needed for the planned Jira token sealing feature. **Worker-only.**
8. **WAF smoke tests** — Set `DEPLOY_DOMAIN` as a GitHub Actions variable (e.g., `your-domain.example.com`). CI runs `pnpm test:waf https://$DEPLOY_DOMAIN` automatically. If `DEPLOY_DOMAIN` is not set, the WAF test is skipped, and so is the post-deploy `version.json` verification in `deploy.yml`. Run locally with: `pnpm test:waf https://YOUR-DOMAIN`. **Worker-only.**
9. **SEO & installability metadata** — Replace `gh.gordoncode.dev` with your domain in:
   - `public/robots.txt` (`Sitemap:` URL)
   - `public/sitemap.xml` (`<loc>` entries)
   - `landing.html` (`<link rel="canonical">`, `og:url`, `og:image`, `twitter:image`, and JSON-LD `url`)
   - `privacy.html` (`<link rel="canonical">`)
   - `index.html` (`og:url`, `og:image`, `twitter:image`)

   `public/manifest.webmanifest` uses root-relative paths (`/app`, `/`, `/assets/...`) and only needs editing if you customize app branding (`name`, `short_name`) or `theme_color`/`background_color`.
10. **Security contact** — Update the email and scope domain in `SECURITY.md`
11. **README** — Update the "Live demo" URL in `README.md`
12. **User Guide** — Update the domain reference in `docs/USER_GUIDE.md`
13. **App footer links** — Update "Source" and "Guide" URLs in `src/app/components/dashboard/DashboardPage.tsx` and `src/app/components/settings/SettingsPage.tsx` if you want them to point to your fork
14. **Contributing guide** — Update the clone URL and PR target in `CONTRIBUTING.md`

## GitHub Actions Secrets and Variables

### Secrets (GitHub repo → Settings → Secrets and variables → Actions → Secrets)

**`CLOUDFLARE_API_TOKEN`**
1. Go to [Cloudflare Dashboard](https://dash.cloudflare.com) → My Profile → API Tokens
2. Click "Create Token"
3. Use the "Edit Cloudflare Workers" template
4. Scope to your account and zone as needed
5. Copy the token and add it as a secret

**`CLOUDFLARE_ACCOUNT_ID`**
1. Go to [Cloudflare Dashboard](https://dash.cloudflare.com)
2. Select your account (Account Home)
3. Copy the Account ID from the right sidebar
4. Add it as a secret

### Variables (GitHub repo → Settings → Secrets and variables → Actions → Variables)

**`VITE_GITHUB_CLIENT_ID`**
- This is the GitHub OAuth App Client ID (not a secret — it is embedded in the built JS bundle)
- Add it as an Actions **variable** (not a secret)
- See OAuth App setup below for how to obtain it

## GitHub OAuth App Setup

1. Go to GitHub → Settings → Developer settings → OAuth Apps → **New OAuth App**
2. Fill in the details:
   - **Application name**: your app name (e.g. `gh-tracker-yourname`)
   - **Homepage URL**: `https://YOUR-DOMAIN` (e.g. `https://gh.gordoncode.dev`)
   - **Authorization callback URL**: `https://YOUR-DOMAIN/oauth/callback`
3. Click **Register application**
4. Note the **Client ID** — this is your `VITE_GITHUB_CLIENT_ID`
5. Click **Generate a new client secret** and save it for the Worker secrets below

### Scopes

The login flow requests `scope=repo read:org`:

| Scope | Used for |
|-------|----------|
| `repo` | Read issues, PRs, check runs, workflow runs (includes private repos) |
| `read:org` | `GET /user/orgs` — list user's organizations for the org selector |

**Note:** The `repo` scope grants write access to repositories. An Octokit request guard blocks all REST write operations (POST/PUT/PATCH/DELETE) and all GraphQL mutations except explicit user-confirmed PR approvals (`addPullRequestReview` with `event: APPROVE`) and marking draft PRs ready (`markPullRequestReadyForReview`).

### Local development OAuth App

Create a second OAuth App for local development:
- **Authorization callback URL**: `http://localhost:5173/oauth/callback`
- Set its Client ID and Secret in `.dev.vars` (see Local Development below)

## Cloudflare Worker Secrets

These are set via the [Cloudflare CLI](https://developers.cloudflare.com/cf/) (`cf`, a dev dependency of this repo) and are stored in the Cloudflare Worker runtime (not in GitHub). Sign in once with `pnpm exec cf auth login`. The commands below update an existing Worker, whose name `cf` reads from `cloudflare.config.ts`; for a Worker that does not exist yet, see "First deployment" below.

### Production environment

```sh
pnpm exec cf workers secrets update --type secret_text GITHUB_CLIENT_ID
pnpm exec cf workers secrets update --type secret_text GITHUB_CLIENT_SECRET
pnpm exec cf workers secrets update --type secret_text ALLOWED_ORIGIN
```

- `GITHUB_CLIENT_ID`: same value as `VITE_GITHUB_CLIENT_ID`
- `GITHUB_CLIENT_SECRET`: the Client Secret from your GitHub OAuth App
- `ALLOWED_ORIGIN`: `https://YOUR-DOMAIN` (e.g. `https://gh.gordoncode.dev`)

## Cloudflare KV Namespaces

The encrypted-credential import feature (`/api/proxy/unseal`) requires a KV namespace
bound as `CREDENTIAL_NONCE_KV`. It backs single-use consumption of credential-bundle
nonces, blocking an unseal-then-reseal renewal of a bundle's 30-day expiry. It holds only
opaque nonce values (never plaintext, ciphertext, or tokens), with a TTL bounded by each
bundle's own expiry window.

Create the namespace:

```sh
pnpm exec cf kv namespaces create --title CREDENTIAL_NONCE_KV
```

The command prints an `id`. Use it in `cloudflare.config.ts`, replacing the upstream value:

```ts
CREDENTIAL_NONCE_KV: bindings.kv({ id: "<your-namespace-id>" }),
```

Local development uses a simulated namespace, so no second one is needed.

`pnpm validate:deploy` does **not** check KV bindings — it validates Worker secrets and
build-time env vars only — so provision this manually. If the binding is missing or
misconfigured, every encrypted-credential import fails closed with a **503**; the
plaintext-configuration import path is unaffected and still works.

## Worker API Endpoints

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/api/oauth/token` | POST | Exchange OAuth authorization code for permanent access token. |
| `/api/health` | GET | Health check. Returns `OK`. |
| `/api/proxy/seal` | POST | Encrypt (seal) an API token or credential-export bundle for client-side storage. Requires Turnstile + session. |
| `/api/proxy/unseal` | POST | Decrypt (unseal) an encrypted credential-export bundle during import. Reachable pre-authentication (Login-page import). Requires Turnstile + the `CREDENTIAL_NONCE_KV` binding (single-use nonce enforcement). |

### Token Storage Security

The OAuth App access token is a permanent credential (no expiry). It is stored in `localStorage` under the key `github-tracker:auth-token`:

- **CSP protects against XSS token theft**: `script-src 'self'` prevents injection of unauthorized scripts that could read `localStorage`. The `github-tracker:csp-hashes` Vite plugin (`vite-plugins/csp-hashes.ts`) verifies at build time (`pnpm build`) that every emitted HTML file contains only allowed inline scripts (`index.html` executable scripts with exact SHA-256 hash parity against `public/_headers`, and data-only `application/ld+json` blocks on static pages), rejecting `'unsafe-inline'`, `'unsafe-eval'`, missing hashes, extra/stale hashes, and unsupported `<script type>` values. After editing any inline script in `index.html`, run `pnpm csp:update` (`pnpm build:nocsp && node scripts/update-csp-hashes.ts && pnpm build`) to regenerate the SHA-256 hash tokens in `public/_headers` while preserving `'self'` and `https://challenges.cloudflare.com`, then rebuild and verify `.cloudflare/output/v1/workers/default/assets/_headers`. Local development and `pnpm csp:update` target Node 26+ (pinned in `.nvmrc`) so Node executes `scripts/update-csp-hashes.ts` directly.
- On page load, `validateToken()` calls `GET /user` to verify the token is still valid
- On 401 (at boot or runtime), the app runs a 3x verification check (`[1s, 2s]`; concurrent runtime 401s share a single check, and a preserved result suppresses re-checks for 15 seconds) and checks `githubstatus.com` for an active **API Requests** outage before calling `expireToken()` and redirecting to login (during an active API Requests outage, `localStorage` tokens are preserved at boot so reloading after recovery restores the session, and runtime 401 expiration is suspended for up to 30 minutes)
- On explicit logout (`clearAuth()`), the token is removed from `localStorage` and all local state is cleared
- Transient network errors do NOT clear the token (permanent tokens survive connectivity issues)

### OAuth callback handling

`/oauth/callback` and `/jira/callback` receive a short-lived authorization code in the query string. Three measures keep it from being stored or reused:

- `redactQueryString: true` in `cloudflare.config.ts` removes query strings from the request URLs Cloudflare stores in Workers Logs. Keep it on in your own deployment.
- The Worker serves both pages with `Referrer-Policy: no-referrer`, and the app clears the query before it renders or requests anything. It then switches the page to `strict-origin`, so Turnstile and CSP reports still see the site's origin but never a path or query.
- GitHub sign-in uses PKCE (`S256`): the code can only be exchanged together with a verifier kept in the tab that started the sign-in. Atlassian does not document PKCE for Jira OAuth (3LO) apps, so the Jira flow relies on the other two measures and its `state` check.

### CORS

- `Access-Control-Allow-Origin`: exact match against `ALLOWED_ORIGIN` (no wildcards)
- No `Access-Control-Allow-Credentials` header (the `__Host-session` cookie is SameSite=Strict and is not relevant to cross-origin requests)

### Tunnel Endpoint Security

The two tunnel endpoints (`/api/error-reporting` and `/api/csp-report`) receive untrusted browser data and forward it to Sentry. They are hardened with layered fail-fast guards (Origin check → IP rate limit → size-limited body read → DSN validation). See `hack/docs/security-runbook.md` for the full threat model, per-endpoint rate limit values, Origin check behavior, CSP field sanitization details, Content-Length pre-check semantics, and fan-out amplification analysis.

### Proxy rate limits and body sizes

Proxy routes (`/api/proxy/*`, `/api/jira/proxy`) apply two Workers rate limit bindings, both declared in `cloudflare.config.ts` and created by the deploy:

| Binding | Key | Limit |
|---------|-----|-------|
| `PROXY_IP_RATE_LIMITER` | Client IP (IPv6 grouped by /64) | 60 per 60 seconds |
| `PROXY_RATE_LIMITER` | Session cookie; client IP on `/api/oauth/token` | 10 per 10 seconds |

Each Worker isolate also keeps an in-memory limit of 60 requests per minute per exact IP, which rejects bursts before the bindings are called. Cloudflare counts per location and approximately, so treat both as a brake on abuse and not an exact global cap. If either binding is missing, proxy routes return **503**; without `PROXY_RATE_LIMITER`, GitHub sign-in (`/api/oauth/token`) does too. Each `namespace` must be unique among the rate limits in your Cloudflare account.

Every endpoint counts the body's bytes while reading and answers **413** as soon as its limit is passed: 256 KB for `/api/error-reporting`, 64 KB for `/api/csp-report` and `/api/jira/proxy`, and 16 KB for the other endpoints.

### Static landing & privacy pages and `/app` entry route

- **Multi-page client build:** `vite.config.ts` builds three HTML entries: `index.html` (the SolidJS SPA), `landing.html` (static marketing landing page with a tiny external redirect module `src/app/landing/landing.ts`), and `privacy.html` (zero-JavaScript static privacy policy sharing `src/app/landing/static-pages.css`). Both static pages contain zero inline executable scripts (only a data-only `application/ld+json` block on `landing.html`) and zero inline styles, satisfying the strict CSP in `public/_headers`.
- **Worker routing (`runWorkerFirst` + `notFoundHandling: "none"`):** `cloudflare.config.ts` sets `notFoundHandling: "none"` and `runWorkerFirst: ["/", "/landing", "/landing.html", "/api/*"]`.
  - Existing static files (`/_app/*`, `/privacy`, `/assets/*`, `/robots.txt`, `/sitemap.xml`, `/manifest.webmanifest`, `/favicon.ico`, `/version.json`) are served directly by Cloudflare Static Assets with zero Worker invocations.
  - `/api/*` matches `runWorkerFirst` and always routes directly to the Worker.
  - For `GET`/`HEAD` requests:
    - `/landing` and `/landing.html` return `301` with `Location: /` and `SECURITY_HEADERS`.
    - `/` rewrites internally to `env.ASSETS.fetch(new Request(new URL("/landing", url), request))`, serving the static landing page while preserving method and headers (and stripping query strings on the asset lookup).
    - Missing non-`/_app/` routes (SPA deep links like `/app`, `/dashboard`, `/settings`, `/login`) miss static assets and fall through to the Worker, which serves `index.html` via `env.ASSETS.fetch(new Request(new URL("/", url), request))` with full `/*` security headers and `max-age=0, must-revalidate`.
    - Missing `/_app/*` paths miss static assets and fall through to the Worker, which logs `stale_asset_404` and returns `404 Not Found` (`Cache-Control: no-store`, `SECURITY_HEADERS`) for both subresource and navigation requests.
- **SPA entry route (`/app`):** Authenticated users visiting `/` are redirected client-side by `landing.ts` (checking only key presence, never reading the token value) to `/app`. Post-login (`LoginPage.tsx`), OAuth fallback (`sanitizeReturnTo`), and the SPA catch-all route (`/*`) all target `/app`, which routes via `RootRedirect` to `/login`, `/onboarding`, or `/dashboard`. Links from the SPA to `/privacy` use `rel="external"` so Solid Router triggers a full document load of the static page.
- **Cloudflare Free-plan Worker invocation note:** Because `notFoundHandling: "none"` routes missing paths through the Worker for SPA fallback, SPA deep-link document loads (like `/app` or `/dashboard`) invoke the Worker once per full page load while all static assets (`/_app/*`, `/assets/*`, `/privacy`, metadata files) bypass the Worker. Keep `runWorkerFirst` limited to `["/", "/landing", "/landing.html", "/api/*"]` — never add `/_app/*` or `/assets/*`.

### Static asset caching

- **Hashed bundles (`/_app/*`):** Vite outputs content-hashed JS and CSS bundles to `.cloudflare/output/v1/workers/default/assets/_app/`. `public/_headers` configures `Cache-Control: public, max-age=31536000, immutable` (one year) on `/_app/*` while inheriting the global security headers from `/*`.
- **Entry HTML (`index.html`, `landing.html`, `privacy.html`):** Entry HTML documents have no custom `Cache-Control` rule in `public/_headers` and use the Cloudflare Workers Static Assets platform default (`Cache-Control: public, max-age=0, must-revalidate`), ensuring browsers revalidate HTML on every load.
- **Unhashed public assets and metadata (`/assets/*`, `/favicon.ico`, `/robots.txt`, `/sitemap.xml`, `/manifest.webmanifest`):** `public/_headers` serves these files with `Cache-Control: public, max-age=3600` (short, non-immutable) so repeat visits avoid conditional 304 round-trips while updates propagate within an hour.
- **Build metadata (`/version.json`):** The build emits `version.json` at the client root (`{ version, sha, builtAt, schemaFp }`; `schemaFp` fingerprints the persisted config/view schema — structure, enums, defaults and the `.refine()` limits in `PERSISTED_LIMITS` — so an open tab on an older layout turns read-only; comments and refactors don't change it). `public/_headers` serves it with `Cache-Control: no-store` so open tabs always see the latest deployment, and the WAF Path Allowlist includes it. When `DEPLOY_DOMAIN` is set, the deploy workflow's **Verify deployed version.json** step runs after `cf deploy` and fails the job unless the live file is served as `application/json` and its `sha` equals the first 12 characters of the deployed commit (retrying for about 105 seconds to ride out propagation).
- **One-time cache miss on initial `/_app/` rollout:** Moving hashed bundles from `/assets/` to `/_app/` causes a one-time cache miss on the deployment that introduces `/_app/`.
- **Stale-chunk 404 handling (`stale_asset_404`):** With `notFoundHandling: "none"`, any request for a missing `/_app/*` chunk (from a superseded deploy or a direct navigation) misses static assets and invokes the Worker. When `url.pathname.startsWith("/_app/")` and `env.ASSETS.fetch(request)` returns `404` (or `200 text/html`), the Worker logs `stale_asset_404` and returns `404 Not Found` (`text/plain; charset=utf-8`) with `Cache-Control: no-store` and `SECURITY_HEADERS` so neither the browser nor CDN caches HTML under an immutable chunk URL.
- **GitHub Pages `.nojekyll` requirement:** `public/.nojekyll` (copied to the root of the client build) disables Jekyll processing on GitHub Pages static-only deployments so the `_`-prefixed `_app/` directory is not dropped.
- **Post-deploy verification:**
  ```sh
  curl -sI https://<domain>/_app/<hashed-file> | grep -i cache-control
  # Expected: cache-control: public, max-age=31536000, immutable
  ```

## Local Development

Copy `.dev.vars.example` to `.dev.vars` and fill in your values. `pnpm dev` picks up `.dev.vars` automatically. Only secrets declared with `bindings.secret()` in `cloudflare.config.ts` reach the Worker, so declare a new secret there too. The dev server lists every declared secret without a value as "missing" at startup; that is harmless for features you are not using. `pnpm preview` runs the production build, which leaves out the optional secrets (Jira, Sentry and the `_NEXT` rotation keys).

### Session cookies in local dev

The `__Host-session` cookie uses the `__Host-` prefix, which browsers **silently reject over plain HTTP**. Chrome and Firefox make an exception for `http://localhost`, so test session cookies there with `pnpm dev`. Safari (WebKit) does not, so the cookie is never stored.

### Compatibility flags in local dev

The `global_fetch_strictly_public` compatibility flag (which blocks Worker subrequests to private/internal IPs) has **no effect** in local `pnpm dev` — workerd ignores it. No local dev workaround is needed for this flag.

The `nodejs_compat` compatibility flag is required by `@sentry/cloudflare` (for `AsyncLocalStorage`, `diagnostics_channel`, and `module`). It is declared in `cloudflare.config.ts` and is active in both production and local dev.

## Deploy Manually

```sh
pnpm run build
pnpm run deploy
```

`pnpm run deploy` runs `cf deploy --prebuilt`, which uploads the existing build in `.cloudflare/output/`. Add `--dry-run` to check it without uploading or signing in.

In CI (`.github/workflows/deploy.yml`), production deployments are triggered automatically by `.github/workflows/release.yml` (`workflow_call`) when a `github-tracker@x.y.z` release PR merges, or manually via `workflow_dispatch`. The workflow runs `pnpm exec cf deploy --prebuilt --tag "$DEPLOY_TAG" --message "$DEPLOY_MSG"` with values passed via `env:` (`DEPLOY_TAG` truncated to 25 characters of the checked-out commit — resolved with `git rev-parse HEAD` after checkout and also passed to the build as `BUILD_GIT_SHA` (read before `GITHUB_SHA`, which Actions does not allow overriding), checked against the built `version.json` before deploying, and used as the expected SHA of the post-deploy `version.json` check, so a manual re-deploy of an older tag is stamped with that tag's commit rather than the caller's; `DEPLOY_MSG` taken from the first line of the commit message with ASCII control characters stripped and truncated to 100 UTF-8 characters under `LC_ALL=C.UTF-8`, or `manual deploy <tag>` on `workflow_dispatch`).

### When a CI deploy aborts because of conflicts

In CI, `cf deploy` stops before uploading if the live Worker was last changed outside a deploy and would lose settings: after a dashboard change that conflicts with `cloudflare.config.ts`, or after any change made through the script API (setting a secret with `cf` may count as one). It also stops while traffic is split between versions. Secrets already set on the Worker are kept by every deploy.

1. Compare the Worker's settings in the dashboard with `cloudflare.config.ts` (the job log shows the difference for dashboard changes) and commit anything worth keeping.
2. Run the **Deploy** workflow manually with **force** enabled, which passes `--force` and overwrites the remaining differences. Pick the release tag as the ref to deploy that release rather than `main`.

## Releases

App (`github-tracker`) and MCP server (`github-tracker-mcp`) releases are automated with [release-please](https://github.com/googleapis/release-please) in manifest mode (`release-please-config.json` and `.release-please-manifest.json`) via `.github/workflows/release.yml`.

### One-time maintainer setup

1. **Create a dedicated GitHub App on `gordon-code`:**
   - Go to **Organization settings → Developer settings → GitHub Apps → New GitHub App** (with webhook disabled).
   - Set **Repository permissions**:
     - **Contents:** Read & write (creates release branches, tags, and GitHub Releases)
     - **Pull requests:** Read & write (opens/updates release PRs and applies `autorelease: pending` / `autorelease: tagged` labels; if label creation fails, also grant **Issues: Read & write**)
     - **Metadata:** Read-only (mandatory)
   - Install the App on `gordon-code/github-tracker` **only**.
   - Record the **Client ID** and generate a **Private key** (`.pem`).

2. **Create protected GitHub Actions environments:**
   - Go to **Settings → Environments** on `gordon-code/github-tracker`:
     - **`release` environment:** restrict **Deployment branches and tags** to branch `main` only. Add environment variable `RELEASE_APP_CLIENT_ID` (the App's Client ID) and environment secret `RELEASE_APP_PRIVATE_KEY` (the full `.pem` private key).
     - **`npm-publish` environment:** restrict **Deployment branches and tags** to branch `main` only, with an optional required reviewer gate.

3. **Rebind the npm OIDC trusted publisher (before merging the first MCP release PR):**
   - npm allows only one trusted publisher per package. On [npmjs.com](https://www.npmjs.com/) under **`github-tracker-mcp` → Settings → Trusted Publishers**, update the binding from `publish-mcp.yml` to:
     - **Owner:** `gordon-code`
     - **Repository:** `github-tracker`
     - **Workflow filename:** `release.yml`
     - **Environment name:** `npm-publish`

4. **Configure a repository tag protection ruleset:**
   - Go to **Settings → Rules → Rulesets → New ruleset → New tag ruleset**.
   - Target tag patterns `github-tracker@*` and `github-tracker-mcp@*`.
   - Enable **Restrict creations**, **Restrict updates**, and **Restrict deletions**, and add only the release GitHub App and repository admins to the **Bypass list** so manual tag pushes cannot impersonate a release.

### How releases work

1. **Conventional commits on `main` → Per-component Release PRs:** Every push to `main` triggers `.github/workflows/release.yml`, which mints a short-lived installation token via `actions/create-github-app-token` and runs `googleapis/release-please-action`. With `"separate-pull-requests": true` in `release-please-config.json`, `release-please` maintains separate release PRs for `github-tracker` and `github-tracker-mcp` so either package can be released independently. Using a GitHub App token (rather than `GITHUB_TOKEN`) ensures `pull_request` CI workflows run automatically on the proposed release PRs.
2. **Bootstrap SHA (`c63711d`):** `release-please-config.json` sets `"bootstrap-sha"` to `c63711d42eb125da7be9016a0d853a1cf8c6534d` so `release-please` only scans commits after that baseline when computing version bumps (`0.1.0` → `0.1.1`/`0.2.0` for `github-tracker`, `0.1.1` → `0.1.2`/`0.2.0` for `github-tracker-mcp`).
3. **Merging the Release PR:** When a release PR merges to `main`, `release-please` creates the git tag (`github-tracker@x.y.z` and/or `github-tracker-mcp@x.y.z`), writes `CHANGELOG.md` (and `mcp/CHANGELOG.md`), and publishes the GitHub Release:
   - When the root `github-tracker` package is released (`release_created == 'true'`), the downstream `deploy` job in `release.yml` invokes `.github/workflows/deploy.yml` (`workflow_call`) at the new `github-tracker@x.y.z` tag, running full verification (`typecheck`, `lint`, `test`, WAF smoke, `test:e2e`), `pnpm validate:deploy`, `pnpm run build`, and `cf deploy`.
   - When `mcp--release_created` is `'true'`, two jobs in `release.yml` release `github-tracker-mcp`. `build-mcp` checks out the new `github-tracker-mcp@x.y.z` tag, runs `typecheck`, `build`, and `test`, packs the tarball, and checks that the packed server starts, with read-only access and no publishing identity. `publish-mcp` then waits for approval on the `npm-publish` environment if a reviewer is required, downloads that tarball, checks its files, name, version, executable and `publishConfig`, and publishes its contents to npm with OIDC provenance (`id-token: write`, no `NPM_TOKEN`). It never checks out the repo or installs dependencies.
   - If `build-mcp` or `publish-mcp` fails, use **Re-run failed jobs**, which reuses the tarball if it was already packed. Do not re-run all jobs: `release-please` finds no new release the second time, so the MCP jobs are skipped and the run turns green without publishing. The same happens on any re-run if `release-please` itself failed after creating the tag. In that case, or if the workflow itself is at fault (a re-run uses the same workflow file), fix the cause on `main` and publish with the next patch release. The MCP release PR opens only after a `fix:`, `feat:` or `perf:` commit that touches `mcp/`.

## Migration from GitHub App

If you previously deployed with the GitHub App model (HttpOnly cookie refresh tokens), follow these steps:

1. **Update GitHub Actions variable**: change `VITE_GITHUB_CLIENT_ID` to your OAuth App's Client ID
2. **Update Cloudflare secrets**: re-run `pnpm exec cf workers secrets update --type secret_text` for `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` with OAuth App values
3. **Update `ALLOWED_ORIGIN`** if it changed (usually unchanged)
4. **Redeploy** the Worker: `pnpm run build && pnpm run deploy`
5. **Existing users** will be logged out on next page load (their refresh cookie is no longer valid; they will be prompted to log in again via the new OAuth App flow)
6. **Delete the old GitHub App** (optional): GitHub → Settings → Developer settings → GitHub Apps → your app → Advanced → Delete

The old `POST /api/oauth/refresh` and `POST /api/oauth/logout` endpoints no longer exist and return 404.

---

## WAF Security Rules

Configure these rules in the Cloudflare dashboard under **Security → WAF**.

### Custom Rules

#### Rule 1: Path Allowlist

**Rule name:** Path Allowlist (block unknown paths)
**Where:** Security → WAF → Custom Rules
**Action:** Block

**Previous expression (pre-`/_app/` rollout):**
```
not (http.request.uri.path eq "/" or http.request.uri.path eq "/index.html" or http.request.uri.path eq "/login" or http.request.uri.path eq "/oauth/callback" or http.request.uri.path eq "/onboarding" or http.request.uri.path eq "/dashboard" or http.request.uri.path eq "/settings" or http.request.uri.path eq "/privacy" or starts_with(http.request.uri.path, "/assets/") or starts_with(http.request.uri.path, "/api/"))
```

**Updated expression (allows `/_app/*` hashed chunks and static/metadata routes on `GET`/`HEAD`):**
```
not (
  (
    http.request.method in {"GET" "HEAD"} and (
      http.request.uri.path in {"/" "/app" "/landing" "/landing.html" "/login" "/oauth/callback" "/jira/callback" "/onboarding" "/dashboard" "/settings" "/privacy" "/index.html" "/version.json" "/robots.txt" "/sitemap.xml" "/manifest.webmanifest" "/favicon.ico"} or
      starts_with(http.request.uri.path, "/_app/") or
      starts_with(http.request.uri.path, "/assets/")
    )
  ) or
  starts_with(http.request.uri.path, "/api/")
)
```

**Notes:**
- Blocks vulnerability scanners and probes for unmapped paths (`/wp-admin`, `/.env`, `/.git/config`, arbitrary paths) at the edge before the Worker or static asset router runs.
- `scripts/waf-smoke-test.sh` (`pnpm test:waf`) validates this rule before every commit (`prek`) and deploy (`deploy.yml`).

#### Rule 2: Scanner User-Agents

**Rule name:** Scanner User-Agents (block empty and malicious User-Agents)
**Where:** Security → WAF → Custom Rules
**Expression:**
```
(http.user_agent eq "" or lower(http.user_agent) contains "sqlmap" or lower(http.user_agent) contains "nikto" or lower(http.user_agent) contains "nmap" or lower(http.user_agent) contains "masscan" or lower(http.user_agent) contains "zgrab")
```
**Action:** Block

**Notes:**
- Blocks automated vulnerability scanners (`sqlmap`, `nikto`, `nmap`, `masscan`, `zgrab`) and requests with an empty `User-Agent` header at the edge before the Worker runs.
- Validated by `scripts/waf-smoke-test.sh` (`pnpm test:waf`).

#### Rule 3: Origin Gate

**Rule name:** Block API requests without valid Origin
**Where:** Security → WAF → Custom Rules
**Expression:**
```
(starts_with(http.request.uri.path, "/api/")) and
not (any(http.request.headers["origin"][*] in {"https://YOUR-DOMAIN"})) and
not (http.request.uri.path eq "/api/csp-report") and
not (http.request.uri.path eq "/api/error-reporting")
```
**Action:** Block

**Exemptions:** `/api/csp-report` and `/api/error-reporting` are excluded because the Worker enforces its own strict origin check on both endpoints. See `hack/docs/security-runbook.md` for exemption rationale.

**Notes:**
- Rules 1–3 use **3 of the 5 free WAF custom rules** available on all plans.
- Blocks scanners, `curl` without `Origin`, and cross-site browser attacks before the Worker runs (never billed as a Worker request).

### Rate Limiting Rules

> **Note:** Cloudflare Free plan supports 1 unmanaged WAF rate limiting rule with a 10-second period (`60 requests per 10 seconds`) and a 10-second mitigation timeout (`Block for 10 seconds` on Free plan; `Block for 60 seconds` or longer on Pro and above). The Worker adds its own per-IP and per-session limits on proxy routes (see [Proxy rate limits and body sizes](#proxy-rate-limits-and-body-sizes)).

**Rule name:** Rate limit API proxy endpoints
**Where:** Security → WAF → Rate Limiting Rules
**Matching expression:**
```
(starts_with(http.request.uri.path, "/api/")) and
(http.request.method ne "OPTIONS")
```
**Rate:** 60 requests per 10 seconds per IP
**Action:** Block for 10 seconds (Free plan) / Block for 60 seconds (Pro+)

See `hack/docs/security-runbook.md` for implementation details.

---

## Workers Secrets

All secrets are set via the Cloudflare CLI (`cf`) and stored in the Cloudflare Worker runtime (never committed to source control).

### Generating keys

```bash
# Generate cryptographically strong keys (base64-encoded 32-byte random values):
openssl rand -base64 32  # Run once per key below
```

### Setting secrets

```bash
pnpm exec cf workers secrets update --type secret_text SESSION_KEY           # HKDF input key material for session cookies
pnpm exec cf workers secrets update --type secret_text SEAL_KEY              # HKDF input key material for sealed tokens
pnpm exec cf workers secrets update --type secret_text TURNSTILE_SECRET_KEY  # From Cloudflare Turnstile dashboard
```

- `SESSION_KEY`: HKDF input key material used to derive the HMAC-SHA256 key for signing `__Host-session` cookies. Generate with `openssl rand -base64 32`.
- `SENTRY_DSN` (Worker secret, set via `pnpm exec cf workers secrets update --type secret_text SENTRY_DSN`): used by both the Sentry tunnel endpoint for DSN validation and the `@sentry/cloudflare` SDK for direct worker-side error capture. Sentry DSNs are public keys — they authorize sending events, not reading them. Must match the `VITE_SENTRY_DSN` build-time env var; a mismatch causes tunnel requests to return 403.
- `SENTRY_SECURITY_TOKEN` (**optional**, set via `pnpm exec cf workers secrets update --type secret_text SENTRY_SECURITY_TOKEN`): only needed if you have configured "Allowed Domains" in your Sentry project's security settings. The Worker sends this token as the `X-Sentry-Token` HTTP header on outbound requests to Sentry's envelope and CSP report endpoints. Leave unset if Allowed Domains is not configured.
- `SEAL_KEY`: HKDF input key material used to derive the AES-256-GCM key for encrypting API tokens stored client-side as sealed blobs. Generate with `openssl rand -base64 32`.
- `TURNSTILE_SECRET_KEY`: From the Cloudflare Turnstile dashboard (Security → Turnstile → your widget → Secret key).
- `VITE_TURNSTILE_SITE_KEY`: **Build-time env var (public)** — goes in `.env`, not a Worker secret. From the same Turnstile dashboard (Site key).

### First deployment

Secrets cannot be set on a Worker that does not exist yet, and a deploy fails while a secret required by `cloudflare.config.ts` is missing. Upload them together with the first version, from your machine:

1. Sign in with `pnpm exec cf auth login`, and put your domain and your own KV namespace ID (see "Cloudflare KV Namespaces" above) in `cloudflare.config.ts`.
2. Outside the repository, create a file in `.env` or JSON format with `ALLOWED_ORIGIN`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `SESSION_KEY`, `SEAL_KEY`, and `TURNSTILE_SECRET_KEY`. Do **not** include `SESSION_KEY_NEXT` or `SEAL_KEY_NEXT` — these are only needed during key rotation.
3. Build with your `VITE_*` values set in `.env`, then deploy:
   ```bash
   pnpm run build
   pnpm exec cf deploy --prebuilt --secrets-file <path-to-file>
   ```
4. Delete the file. Later deploys, including from CI, keep the secrets.

### Key rotation

Session keys and seal keys have different rotation lifecycles because their tokens have different lifetimes.

**Session key** (`SESSION_KEY`) — sessions expire after 8 hours (`__Host-session` cookie `Max-Age`), so the transition window is short:

1. Generate a new key and set it as `SESSION_KEY_NEXT`:
   ```bash
   openssl rand -base64 32  # save this value
   pnpm exec cf workers secrets update --type secret_text SESSION_KEY_NEXT
   ```
2. The Worker signs new sessions with `SESSION_KEY_NEXT` and verifies with both keys.
3. After 8 hours (all old sessions expired), promote and clean up:
   ```bash
   pnpm exec cf workers secrets update --type secret_text SESSION_KEY  # paste the same value from step 1
   pnpm exec cf workers secrets delete SESSION_KEY_NEXT
   ```

**Seal key** (`SEAL_KEY`) — sealed tokens (e.g., Jira API tokens) are stored in the client's `localStorage` with no expiry. They persist until the user re-seals or clears storage:

1. Generate a new key and set it as `SEAL_KEY_NEXT`:
   ```bash
   openssl rand -base64 32  # save this value
   pnpm exec cf workers secrets update --type secret_text SEAL_KEY_NEXT
   ```
2. The Worker seals new tokens with `SEAL_KEY_NEXT` and unseals with both keys.
3. **Do not promote until all clients have re-sealed their tokens.** Promoting `SEAL_KEY` and deleting `SEAL_KEY_NEXT` makes tokens sealed with the old key permanently unreadable. If you cannot ensure all clients have re-sealed, keep `SEAL_KEY_NEXT` set indefinitely — the Worker handles both keys with no performance penalty.

**Why `_NEXT` instead of `_PREV`?** Cloudflare Worker secrets are write-only — you cannot read back a secret's value. A `_PREV` design requires knowing the current key value to copy it, which is impossible to retrieve. With `_NEXT`, you only need the value you just generated.
