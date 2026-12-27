import { OAUTH_CALLBACK_PATH_RE } from "../../shared/oauth-callback";

export const OAUTH_STATE_KEY = "github-tracker:oauth-state";
export const OAUTH_RETURN_TO_KEY = "github-tracker:oauth-return-to";
export const OAUTH_VERIFIER_KEY = "github-tracker:oauth-code-verifier";
export const JIRA_OAUTH_STATE_KEY = "github-tracker:jira-oauth-state";

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");
}

export function generateOAuthState(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
}

let capturedCallbackParams: URLSearchParams | null = null;

/**
 * Moves an OAuth callback's query into memory and drops it from the URL. The entry module calls
 * this before rendering, so nothing the app requests can carry the code. Then loosens the page's
 * referrer policy, which is only that strict because of the query.
 */
export function captureOAuthCallbackParams(): void {
  const { pathname, search } = window.location;
  if (!OAUTH_CALLBACK_PATH_RE.test(pathname)) return;
  capturedCallbackParams = new URLSearchParams(search);
  window.history.replaceState(window.history.state, "", pathname);
  // The document arrives with `no-referrer`. With the query gone, send the bare origin again:
  // Turnstile may use it to check the site's hostname, and CSP reports need a non-null Origin.
  const meta = document.createElement("meta");
  meta.name = "referrer";
  meta.content = "strict-origin";
  document.head.appendChild(meta);
}

/** Returns the callback's query params once, capturing them first if the entry module has not. */
export function takeOAuthCallbackParams(): URLSearchParams {
  if (!capturedCallbackParams) captureOAuthCallbackParams();
  const params = capturedCallbackParams ?? new URLSearchParams();
  capturedCallbackParams = null;
  return params;
}

const RETURN_TO_BASE = "https://return-to.invalid";

export function sanitizeReturnTo(returnTo: string | null): string {
  if (
    !returnTo ||
    !returnTo.startsWith("/") ||
    returnTo.startsWith("//") ||
    returnTo.startsWith("/\\")
  ) {
    return "/app";
  }
  try {
    const parsed = new URL(returnTo, RETURN_TO_BASE);
    if (
      parsed.origin !== RETURN_TO_BASE ||
      parsed.pathname === "/" ||
      !parsed.pathname.startsWith("/") ||
      parsed.pathname.startsWith("//")
    ) {
      return "/app";
    }
    return parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return "/app";
  }
}

export async function buildAuthorizeUrl(options?: { returnTo?: string }): Promise<string> {
  const clientId = import.meta.env.VITE_GITHUB_CLIENT_ID as string;
  const state = generateOAuthState();
  // PKCE: the code can only be exchanged together with this verifier, which stays in this tab.
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  sessionStorage.setItem(OAUTH_STATE_KEY, state);
  sessionStorage.setItem(OAUTH_VERIFIER_KEY, verifier);
  if (options?.returnTo) {
    sessionStorage.setItem(OAUTH_RETURN_TO_KEY, options.returnTo);
  } else {
    // Clear any stale returnTo from a previous re-auth attempt
    sessionStorage.removeItem(OAUTH_RETURN_TO_KEY);
  }
  const redirectUri = `${window.location.origin}/oauth/callback`;
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    // repo: read issues/PRs; read:org: list orgs
    scope: "repo read:org",
    state,
    code_challenge: toBase64Url(new Uint8Array(digest)),
    code_challenge_method: "S256",
    prompt: "select_account",
  });
  return `https://github.com/login/oauth/authorize?${params.toString()}`;
}

const VALID_CLIENT_ID_RE = /^[A-Za-z0-9_-]+$/;

export function buildJiraAuthorizeUrl(): string {
  const clientId = import.meta.env.VITE_JIRA_CLIENT_ID as string | undefined;
  if (!clientId || !VALID_CLIENT_ID_RE.test(clientId)) {
    throw new Error("Invalid or missing VITE_JIRA_CLIENT_ID");
  }
  const state = generateOAuthState();
  sessionStorage.setItem(JIRA_OAUTH_STATE_KEY, state);
  const params = new URLSearchParams({
    audience: "api.atlassian.com",
    client_id: clientId,
    scope: "read:jira-work read:jira-user offline_access",
    redirect_uri: `${window.location.origin}/jira/callback`,
    state,
    response_type: "code",
    prompt: "consent",
  });
  return `https://auth.atlassian.com/authorize?${params.toString()}`;
}

/**
 * Links to the per-app authorization page where users can see org access
 * status and request access for orgs with OAuth restrictions enabled.
 */
export function buildOrgAccessUrl(): string {
  const clientId = import.meta.env.VITE_GITHUB_CLIENT_ID as string;
  if (!clientId || !VALID_CLIENT_ID_RE.test(clientId)) {
    throw new Error("Invalid VITE_GITHUB_CLIENT_ID");
  }
  return `https://github.com/settings/connections/applications/${clientId}`;
}
