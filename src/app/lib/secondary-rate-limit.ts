export const DEFAULT_SECONDARY_RATE_LIMIT_COOLDOWN_MS = 60_000;
const MAX_SECONDARY_RATE_LIMIT_COOLDOWN_MS = 5 * 60_000;

let _secondaryRateLimitUntilMs = 0;

/**
 * Returns true when an error represents a GitHub secondary (abuse) rate limit
 * (HTTP 429 or HTTP 403/GraphQL error whose message mentions "secondary rate").
 */
export function isSecondaryRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { status?: unknown; message?: unknown; response?: { status?: unknown } };
  if (e.status === 429 || e.response?.status === 429) return true;
  if (typeof e.message === "string" && /\bsecondary rate\b/i.test(e.message)) return true;
  return false;
}

/** Extracts numeric Retry-After seconds from an Octokit RequestError or GraphqlResponseError. */
export function extractRetryAfterSeconds(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as {
    response?: { headers?: Record<string, string> };
    headers?: Record<string, string>;
  };
  // RequestError stores headers on err.response.headers; GraphqlResponseError stores them on err.headers.
  const raw = e.response?.headers?.["retry-after"] ?? e.headers?.["retry-after"];
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** Activates or extends the shared secondary-rate-limit cooldown window. */
export function recordSecondaryRateLimit(retryAfterSec?: number): void {
  const rawMs =
    retryAfterSec != null && Number.isFinite(retryAfterSec) && retryAfterSec > 0
      ? retryAfterSec * 1000
      : DEFAULT_SECONDARY_RATE_LIMIT_COOLDOWN_MS;
  const delayMs = Math.min(rawMs, MAX_SECONDARY_RATE_LIMIT_COOLDOWN_MS);
  const until = Date.now() + delayMs;
  if (until > _secondaryRateLimitUntilMs) {
    _secondaryRateLimitUntilMs = until;
  }
}

export function isSecondaryRateLimited(): boolean {
  return Date.now() < _secondaryRateLimitUntilMs;
}

export function getSecondaryRateLimitRemainingMs(): number {
  return Math.max(0, _secondaryRateLimitUntilMs - Date.now());
}

export function resetSecondaryRateLimit(): void {
  _secondaryRateLimitUntilMs = 0;
}
