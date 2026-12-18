import { pushError, pushNotification } from "./errors";
import { getSecondaryRateLimitRemainingMs, isSecondaryRateLimitMessage } from "./secondary-rate-limit";
import type { ApiError } from "../services/api";

/** Summary shown when a secondary rate limit skipped part of a refresh. */
export function rateLimitSkippedMessage(remainingMs: number): string {
  const wait = remainingMs > 0 ? `in ${Math.ceil(remainingMs / 1000)}s` : "after the pause ends";
  return `GitHub secondary rate limit — some data was skipped this refresh and will load ${wait}`;
}

/**
 * Surfaces per-repo API errors in the notification drawer. One secondary-rate-limit
 * trip is reported by every skipped search chunk, tracked user, and fetch, so all
 * of them collapse into a single "rate-limit" warning that keeps the time remaining.
 */
export function pushApiErrors(errors: readonly ApiError[]): void {
  let sawRateLimit = false;
  for (const err of errors) {
    if (err.secondaryRateLimit || isSecondaryRateLimitMessage(err.message)) {
      sawRateLimit = true;
      continue;
    }
    pushError(err.repo, err.message, err.retryable);
  }
  if (sawRateLimit) {
    const remainingMs = Math.max(
      getSecondaryRateLimitRemainingMs("graphql"),
      getSecondaryRateLimitRemainingMs("rest"),
    );
    pushNotification("rate-limit", rateLimitSkippedMessage(remainingMs), "warning", true);
  }
}
