import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  DEFAULT_SECONDARY_RATE_LIMIT_COOLDOWN_MS,
  extractRetryAfterSeconds,
  getSecondaryRateLimitRemainingMs,
  isSecondaryRateLimited,
  isSecondaryRateLimitError,
  recordSecondaryRateLimit,
  resetSecondaryRateLimit,
} from "../../src/app/lib/secondary-rate-limit";

describe("secondary-rate-limit", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T12:00:00Z"));
    resetSecondaryRateLimit();
  });

  afterEach(() => {
    resetSecondaryRateLimit();
    vi.useRealTimers();
  });

  it("detects HTTP 429 and secondary-rate-limit error messages", () => {
    expect(isSecondaryRateLimitError({ status: 429, message: "Too Many Requests" })).toBe(true);
    expect(isSecondaryRateLimitError({ response: { status: 429 }, message: "limit" })).toBe(true);
    expect(
      isSecondaryRateLimitError(
        new Error("You have exceeded a secondary rate limit. Please wait a few minutes before you try again."),
      ),
    ).toBe(true);
    expect(isSecondaryRateLimitError(Object.assign(new Error("Bad Gateway"), { status: 502 }))).toBe(false);
    expect(isSecondaryRateLimitError(Object.assign(new Error("API rate limit exceeded"), { status: 403 }))).toBe(false);
    expect(isSecondaryRateLimitError(null)).toBe(false);
  });

  it("extracts numeric Retry-After seconds from response headers or GraphqlResponseError top-level headers", () => {
    expect(extractRetryAfterSeconds({ response: { headers: { "retry-after": "90" } } })).toBe(90);
    expect(extractRetryAfterSeconds({ headers: { "retry-after": "120" }, response: { data: null } })).toBe(120);
    expect(extractRetryAfterSeconds({ response: { headers: { "retry-after": "0" } } })).toBeUndefined();
    expect(extractRetryAfterSeconds({ response: { headers: { "retry-after": "invalid" } } })).toBeUndefined();
    expect(extractRetryAfterSeconds({})).toBeUndefined();
  });

  it("tracks cooldown window with default 60s, max 5m clamp, and monotonic extension", () => {
    expect(isSecondaryRateLimited()).toBe(false);
    expect(getSecondaryRateLimitRemainingMs()).toBe(0);

    recordSecondaryRateLimit();
    expect(isSecondaryRateLimited()).toBe(true);
    expect(getSecondaryRateLimitRemainingMs()).toBe(DEFAULT_SECONDARY_RATE_LIMIT_COOLDOWN_MS);

    // Shorter cooldown does not shrink an active longer window
    recordSecondaryRateLimit(10);
    expect(getSecondaryRateLimitRemainingMs()).toBe(DEFAULT_SECONDARY_RATE_LIMIT_COOLDOWN_MS);

    // Excessively long Retry-After is clamped to 5 minutes
    recordSecondaryRateLimit(3600);
    expect(getSecondaryRateLimitRemainingMs()).toBe(5 * 60_000);

    vi.advanceTimersByTime(5 * 60_000);
    expect(isSecondaryRateLimited()).toBe(false);
    expect(getSecondaryRateLimitRemainingMs()).toBe(0);
  });
});
