import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  DEFAULT_SECONDARY_RATE_LIMIT_COOLDOWN_MS,
  extractRetryAfterSeconds,
  getSecondaryRateLimitRemainingMs,
  getSecondaryRateLimitTripCount,
  isSecondaryRateLimited,
  isSecondaryRateLimitError,
  MAX_BACKOFF_COOLDOWN_MS,
  noteRequestSucceeded,
  onSecondaryRateLimitChange,
  recordSecondaryRateLimit,
  resetSecondaryRateLimit,
  SECONDARY_RATE_LIMIT_STORAGE_KEY,
  setSecondaryRateLimitOwner,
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

  it("does not treat primary-quota exhaustion (x-ratelimit-remaining: 0) as a secondary limit", () => {
    expect(
      isSecondaryRateLimitError({ status: 429, message: "API rate limit exceeded", response: { headers: { "x-ratelimit-remaining": "0" } } }),
    ).toBe(false);
    expect(
      isSecondaryRateLimitError({ status: 429, message: "Too Many Requests", response: { headers: { "x-ratelimit-remaining": "4210" } } }),
    ).toBe(true);
    expect(
      isSecondaryRateLimitError({
        status: 403,
        message: "You have exceeded a secondary rate limit",
        response: { headers: { "x-ratelimit-remaining": "0" } },
      }),
    ).toBe(true);
  });

  it("tracks cooldown window with default 60s and monotonic extension", () => {
    expect(isSecondaryRateLimited("graphql")).toBe(false);
    expect(getSecondaryRateLimitRemainingMs("graphql")).toBe(0);

    recordSecondaryRateLimit("graphql");
    expect(isSecondaryRateLimited("graphql")).toBe(true);
    expect(getSecondaryRateLimitRemainingMs("graphql")).toBe(DEFAULT_SECONDARY_RATE_LIMIT_COOLDOWN_MS);

    // Shorter cooldown does not shrink an active longer window
    recordSecondaryRateLimit("graphql", 10);
    expect(getSecondaryRateLimitRemainingMs("graphql")).toBe(DEFAULT_SECONDARY_RATE_LIMIT_COOLDOWN_MS);

    vi.advanceTimersByTime(DEFAULT_SECONDARY_RATE_LIMIT_COOLDOWN_MS);
    expect(isSecondaryRateLimited("graphql")).toBe(false);
    expect(getSecondaryRateLimitRemainingMs("graphql")).toBe(0);
  });

  it("honors a long server Retry-After without capping it", () => {
    recordSecondaryRateLimit("rest", 1800);
    expect(getSecondaryRateLimitRemainingMs("rest")).toBe(1800 * 1000);
    recordSecondaryRateLimit("rest", 2 * 3600);
    expect(getSecondaryRateLimitRemainingMs("rest")).toBe(2 * 3600 * 1000);
  });

  it("keeps GraphQL and REST cooldowns independent", () => {
    recordSecondaryRateLimit("graphql");
    expect(isSecondaryRateLimited("graphql")).toBe(true);
    expect(isSecondaryRateLimited("rest")).toBe(false);
  });

  it("backs off exponentially across consecutive episodes without a Retry-After and caps at 15 minutes", () => {
    const expected = [60_000, 120_000, 240_000, 480_000, MAX_BACKOFF_COOLDOWN_MS, MAX_BACKOFF_COOLDOWN_MS];
    for (const ms of expected) {
      recordSecondaryRateLimit("graphql");
      expect(getSecondaryRateLimitRemainingMs("graphql")).toBe(ms);
      vi.advanceTimersByTime(ms);
    }
  });

  it("does not escalate backoff for concurrent hits inside an active cooldown", () => {
    recordSecondaryRateLimit("graphql");
    recordSecondaryRateLimit("graphql");
    recordSecondaryRateLimit("graphql");
    expect(getSecondaryRateLimitRemainingMs("graphql")).toBe(DEFAULT_SECONDARY_RATE_LIMIT_COOLDOWN_MS);
  });

  it("resets the backoff streak after a successful request outside a cooldown", () => {
    recordSecondaryRateLimit("graphql");
    // Success during the cooldown doesn't reset the streak
    noteRequestSucceeded("graphql");
    vi.advanceTimersByTime(DEFAULT_SECONDARY_RATE_LIMIT_COOLDOWN_MS);
    noteRequestSucceeded("graphql");
    recordSecondaryRateLimit("graphql");
    expect(getSecondaryRateLimitRemainingMs("graphql")).toBe(DEFAULT_SECONDARY_RATE_LIMIT_COOLDOWN_MS);
  });

  describe("sessionStorage persistence", () => {
    async function reloadModule() {
      vi.resetModules();
      return import("../../src/app/lib/secondary-rate-limit");
    }

    it("restores an active cooldown and backoff streak after a page reload", async () => {
      recordSecondaryRateLimit("graphql");
      vi.advanceTimersByTime(DEFAULT_SECONDARY_RATE_LIMIT_COOLDOWN_MS);
      recordSecondaryRateLimit("graphql"); // second episode: 120s
      recordSecondaryRateLimit("rest", 30);

      const reloaded = await reloadModule();
      expect(reloaded.getSecondaryRateLimitRemainingMs("graphql")).toBe(120_000);
      expect(reloaded.getSecondaryRateLimitRemainingMs("rest")).toBe(30_000);

      // The restored streak keeps escalating: the next episode waits 240s.
      vi.advanceTimersByTime(120_000);
      reloaded.recordSecondaryRateLimit("graphql");
      expect(reloaded.getSecondaryRateLimitRemainingMs("graphql")).toBe(240_000);
      reloaded.resetSecondaryRateLimit();
    });

    it("clears the persisted state on reset", async () => {
      recordSecondaryRateLimit("graphql", 60);
      expect(sessionStorage.getItem(SECONDARY_RATE_LIMIT_STORAGE_KEY)).not.toBeNull();
      resetSecondaryRateLimit();
      expect(sessionStorage.getItem(SECONDARY_RATE_LIMIT_STORAGE_KEY)).toBeNull();

      const reloaded = await reloadModule();
      expect(reloaded.isSecondaryRateLimited("graphql")).toBe(false);
    });

    it("keeps a restored cooldown for the same token and discards it for a different one", async () => {
      setSecondaryRateLimitOwner("ghp_user_a");
      recordSecondaryRateLimit("graphql", 120);

      const sameUser = await reloadModule();
      sameUser.setSecondaryRateLimitOwner("ghp_user_a");
      expect(sameUser.isSecondaryRateLimited("graphql")).toBe(true);

      const otherUser = await reloadModule();
      otherUser.setSecondaryRateLimitOwner("ghp_user_b");
      expect(otherUser.isSecondaryRateLimited("graphql")).toBe(false);
      expect(sessionStorage.getItem(SECONDARY_RATE_LIMIT_STORAGE_KEY)).toBeNull();
      // The token itself is never stored.
      sameUser.recordSecondaryRateLimit("rest", 30);
      expect(sessionStorage.getItem(SECONDARY_RATE_LIMIT_STORAGE_KEY)).not.toContain("ghp_");
      sameUser.resetSecondaryRateLimit();
    });

    it("ignores malformed persisted state", async () => {
      sessionStorage.setItem(SECONDARY_RATE_LIMIT_STORAGE_KEY, "{not json");
      expect((await reloadModule()).isSecondaryRateLimited("graphql")).toBe(false);

      sessionStorage.setItem(
        SECONDARY_RATE_LIMIT_STORAGE_KEY,
        JSON.stringify({ graphql: { untilMs: "soon", streak: 1 }, rest: { untilMs: Date.now() + 5_000, streak: -1 } }),
      );
      const reloaded = await reloadModule();
      expect(reloaded.isSecondaryRateLimited("graphql")).toBe(false);
      expect(reloaded.isSecondaryRateLimited("rest")).toBe(false);
      sessionStorage.removeItem(SECONDARY_RATE_LIMIT_STORAGE_KEY);
    });
  });

  it("counts recorded hits per scope across resets, and reset clears every cooldown", () => {
    const graphqlBefore = getSecondaryRateLimitTripCount("graphql");
    const restBefore = getSecondaryRateLimitTripCount("rest");
    recordSecondaryRateLimit("graphql");
    recordSecondaryRateLimit("graphql");
    recordSecondaryRateLimit("rest");
    resetSecondaryRateLimit();
    expect(getSecondaryRateLimitTripCount("graphql")).toBe(graphqlBefore + 2);
    expect(getSecondaryRateLimitTripCount("rest")).toBe(restBefore + 1);
    expect(isSecondaryRateLimited("graphql")).toBe(false);
    expect(isSecondaryRateLimited("rest")).toBe(false);
  });

  it("notifies listeners when a cooldown activates or extends and stops after unsubscribing", () => {
    const events: Array<[string, number]> = [];
    const unsubscribe = onSecondaryRateLimitChange((scope, untilMs) => {
      events.push([scope, untilMs]);
    });

    const start = Date.now();
    recordSecondaryRateLimit("graphql", 30);
    recordSecondaryRateLimit("graphql", 10); // shorter than existing 30s — does not extend
    recordSecondaryRateLimit("graphql", 90); // extends deadline
    recordSecondaryRateLimit("rest", 45);
    unsubscribe();
    recordSecondaryRateLimit("rest", 120);

    expect(events).toEqual([
      ["graphql", start + 30_000],
      ["graphql", start + 90_000],
      ["rest", start + 45_000],
    ]);
  });
});
