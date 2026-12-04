import {
  isSecondaryRateLimited,
  type SecondaryRateLimitScope,
} from "../../src/app/lib/secondary-rate-limit";

/**
 * Builds an Octokit RequestError-shaped secondary rate limit error.
 * Pass `retryAfter = null` to omit the Retry-After header (exponential backoff path).
 */
export function makeSecondaryRateLimitError(
  status = 403,
  retryAfter: string | null = "60",
): Error & { status: number; response: { status: number; headers: Record<string, string> } } {
  const headers: Record<string, string> = retryAfter ? { "retry-after": retryAfter } : {};
  return Object.assign(new Error("You have exceeded a secondary rate limit"), {
    status,
    response: { status, headers },
  });
}

/** Lets sibling in-flight requests settle only after the cooldown is recorded. */
export async function waitUntilRateLimited(scope: SecondaryRateLimitScope): Promise<void> {
  for (let i = 0; i < 500 && !isSecondaryRateLimited(scope); i++) {
    await new Promise((r) => setTimeout(r, 1));
  }
}
