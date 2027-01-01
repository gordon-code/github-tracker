import { Octokit } from "@octokit/core";
import { throttling } from "@octokit/plugin-throttling";
import { retry } from "@octokit/plugin-retry";
import { paginateRest } from "@octokit/plugin-paginate-rest";
import { isReadOnlyGraphqlQuery } from "../../src/shared/validation.js";

// ── Plugin-extended Octokit class ────────────────────────────────────────────

const GitHubOctokit = Octokit.plugin(throttling, retry, paginateRest);

type GitHubOctokitInstance = InstanceType<typeof GitHubOctokit>;

// ── Error and rate-limit policy ──────────────────────────────────────────────

const MAX_ERROR_MESSAGE_LENGTH = 500;

// Longer waits can outlast an AI client's tool timeout, so the limit is reported instead.
const MAX_RATE_LIMIT_WAIT_S = 10;

function shouldRetryRateLimit(retryAfter: number, retryCount: number): boolean {
  return retryCount < 1 && retryAfter <= MAX_RATE_LIMIT_WAIT_S;
}

/**
 * Makes an error message safe to show: fetch quotes the Authorization header when
 * the token contains a line break, and a gateway error carries a whole HTML page.
 */
function sanitizeErrorMessage(message: string, token: string): string {
  const redacted = token ? message.replaceAll(token, "[redacted]") : message;
  return redacted.length > MAX_ERROR_MESSAGE_LENGTH
    ? `${redacted.slice(0, MAX_ERROR_MESSAGE_LENGTH)}…`
    : redacted;
}

/**
 * An error response with an empty body has no message. Neither does a connection that every
 * address of a host refuses; the reason is then only in the code of the nested cause.
 */
function describeEmptyError(error: Error): string {
  const response = (error as { response?: { status: number } }).response;
  if (response) return `HTTP ${response.status} without an error message`;
  const code = (error.cause as { cause?: { code?: string } } | undefined)?.cause?.code;
  return code ? `Network error (${code})` : "Network error";
}

// ── Client factory ───────────────────────────────────────────────────────────

export function createOctokitClient(rawToken: string): GitHubOctokitInstance {
  // Redaction must search for exactly what is sent. @octokit/auth-token strips one such prefix,
  // so none may remain.
  const token = rawToken.trim().replace(/^(?:(?:token|bearer)\s+)+/i, "");
  const client = new GitHubOctokit({
    auth: token,
    userAgent: "github-tracker-mcp",
    throttle: {
      onRateLimit: (
        retryAfter: number,
        options: { method: string; url: string },
        _octokit: GitHubOctokitInstance,
        retryCount: number
      ) => {
        console.error(
          `[mcp] Rate limit hit for ${options.method} ${options.url}. Resets in ${retryAfter}s.`
        );
        return shouldRetryRateLimit(retryAfter, retryCount);
      },
      onSecondaryRateLimit: (
        retryAfter: number,
        options: { method: string; url: string },
        _octokit: GitHubOctokitInstance,
        retryCount: number
      ) => {
        console.error(
          `[mcp] Secondary rate limit for ${options.method} ${options.url}. Resets in ${retryAfter}s.`
        );
        return shouldRetryRateLimit(retryAfter, retryCount);
      },
    },
    retry: {
      retries: 2,
      // Include 429 to prevent double-handling with plugin-throttling
      doNotRetry: [400, 401, 403, 404, 410, 422, 429, 451],
    },
  });

  // Read-only guard: block any non-GET request except read-only POST /graphql queries.
  client.hook.before("request", (options) => {
    const method = (options.method ?? "GET").toUpperCase();
    if (method === "GET") return;
    if (method === "POST" && options.url === "/graphql" && isReadOnlyGraphqlQuery(options.query)) return;
    throw new Error(
      `[mcp] Write operation blocked: ${method} ${options.url}. This server is read-only.`
    );
  });

  // Registered last, so it runs after the throttling and retry plugins have read the original error.
  client.hook.error("request", (error) => {
    error.message = sanitizeErrorMessage(error.message || describeEmptyError(error), token);
    throw error;
  });

  return client;
}

// ── Singleton management ─────────────────────────────────────────────────────

let _instance: GitHubOctokitInstance | null = null;

/**
 * Returns an Octokit instance if GITHUB_TOKEN is set, otherwise null.
 */
export function getOptionalOctokitClient(): GitHubOctokitInstance | null {
  if (_instance) return _instance;
  const token = process.env.GITHUB_TOKEN?.trim();
  if (!token) return null;
  _instance = createOctokitClient(token);
  return _instance;
}

/**
 * Returns an Octokit instance or throws if GITHUB_TOKEN is not set.
 */
export function getOctokitClient(): GitHubOctokitInstance {
  const client = getOptionalOctokitClient();
  if (!client) {
    throw new Error(
      "[mcp] GITHUB_TOKEN environment variable is required but not set."
    );
  }
  return client;
}

// ── Token scope validation ───────────────────────────────────────────────────

const REQUIRED_SCOPES = ["repo", "read:org"];

/**
 * Validates the token at startup by calling GET /user and inspecting x-oauth-scopes.
 * Logs a warning to stderr if required scopes are missing.
 * Returns true if validation passed, false if token is invalid.
 */
export async function validateTokenScopes(): Promise<boolean> {
  const client = getOptionalOctokitClient();
  if (!client) {
    console.error("[mcp] No GITHUB_TOKEN set — operating in unauthenticated mode.");
    return false;
  }

  try {
    const response = await client.request("GET /user");
    const login = (response.data as { login?: string }).login ?? "unknown";
    const rawScopeHeader = (response.headers as Record<string, string | undefined>)["x-oauth-scopes"];

    if (rawScopeHeader === undefined) {
      // Fine-grained PAT — x-oauth-scopes header is not returned
      console.error(
        `[mcp] Token validated (fine-grained PAT). User: ${login}. ` +
          `Scope validation skipped — fine-grained PATs use repository/organization permissions instead of OAuth scopes.`
      );
    } else {
      const grantedScopes = rawScopeHeader
        .split(",")
        .map((s: string) => s.trim())
        .filter(Boolean);

      const missingScopes = REQUIRED_SCOPES.filter(
        (required) => !grantedScopes.includes(required)
      );

      if (missingScopes.length > 0) {
        console.error(
          `[mcp] Warning: token is missing required scopes: ${missingScopes.join(", ")}. ` +
            `Granted: ${grantedScopes.join(", ") || "(none)"}`
        );
      } else {
        console.error(
          `[mcp] Token validated. User: ${login}, Scopes: ${grantedScopes.join(", ")}`
        );
      }
    }

    return true;
  } catch (err) {
    console.error("[mcp] Token validation failed:", err instanceof Error ? err.message : String(err));
    return false;
  }
}
