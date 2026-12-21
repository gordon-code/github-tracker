import { describe, it, expect, vi, afterEach } from "vitest";
import "fake-indexeddb/auto";

// ── Mocks ─────────────────────────────────────────────────────────────────────

// Mock auth with a real-looking token so the eager client creation succeeds.
vi.mock("../../src/app/stores/auth", () => ({
  token: () => "fake-token-for-rate-limit-tests",
  onAuthCleared: vi.fn(),
  handleRuntimeUnauthorized: vi.fn().mockResolvedValue("preserved"),
  clearAuthOutageSuspension: vi.fn(),
}));

// ── Imports after mocks ───────────────────────────────────────────────────────

import { fetchRateLimitDetails } from "../../src/app/services/github";

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeSuccessResponse(coreRemaining = 4800, graphqlRemaining = 4900) {
  const reset = Math.floor(Date.now() / 1000) + 3600;
  return new Response(
    JSON.stringify({
      resources: {
        core: { limit: 5000, remaining: coreRemaining, reset, used: 200 },
        graphql: { limit: 5000, remaining: graphqlRemaining, reset, used: 100 },
        search: { limit: 30, remaining: 30, reset, used: 0 },
      },
      rate: { limit: 5000, remaining: coreRemaining, reset, used: 200 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

// ── Tests ─────────────────────────────────────────────────────────────────────

// NOTE: fetchRateLimitDetails has module-level _lastFetchTime/_lastFetchResult cache.
// Tests run in sequence within a single module instance. Each test that needs a
// fresh (uncached) result must first call the function with a success response to
// populate the cache OR account for the shared state.
//
// LIMITATION: Testing fake-timer-dependent behavior (5s expiry) is not feasible
// with this module architecture + Octokit retry plugin (which uses real setTimeout
// even for throttle checks). Instead, we verify:
//   1. Success/failure behavior of the function itself
//   2. Object identity for cache hit (two calls in rapid succession return same ref)

describe("fetchRateLimitDetails — success response", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns core and graphql RateLimitInfo with correct shape on success", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(makeSuccessResponse(4800, 4900)));

    const result = await fetchRateLimitDetails();
    expect(result).not.toBeNull();
    expect(result!.core.limit).toBe(5000);
    expect(result!.core.remaining).toBe(4800);
    expect(result!.core.resetAt).toBeInstanceOf(Date);
    expect(result!.graphql.limit).toBe(5000);
    expect(result!.graphql.remaining).toBe(4900);
    expect(result!.graphql.resetAt).toBeInstanceOf(Date);
  });

  it("returns null when response body is missing the graphql key", async () => {
    // Use fresh module to bypass staleness cache
    vi.resetModules();
    vi.doMock("../../src/app/stores/auth", () => ({
      token: () => "fake-token-for-rate-limit-tests",
      onAuthCleared: vi.fn(),
      handleRuntimeUnauthorized: vi.fn().mockResolvedValue("preserved"),
      clearAuthOutageSuspension: vi.fn(),
    }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ resources: { core: { limit: 5000, remaining: 4800, reset: 99999, used: 0 } } }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    ));

    const { fetchRateLimitDetails: freshFetch } = await import("../../src/app/services/github");
    const result = await freshFetch();
    expect(result).toBeNull();
  });
});

describe("fetchRateLimitDetails — staleness cache", () => {
  it("returns the same data for two calls within 5 seconds (cache hit)", async () => {
    // Fresh module for hermetic test — no cross-test cache dependency
    vi.resetModules();
    vi.doMock("../../src/app/stores/auth", () => ({
      token: () => "fake-token-for-staleness-test",
      onAuthCleared: vi.fn(),
      handleRuntimeUnauthorized: vi.fn().mockResolvedValue("preserved"),
      clearAuthOutageSuspension: vi.fn(),
    }));
    const mockFetch = vi.fn().mockResolvedValue(makeSuccessResponse());
    vi.stubGlobal("fetch", mockFetch);

    const { fetchRateLimitDetails: freshFetch } = await import("../../src/app/services/github");

    const result1 = await freshFetch();
    expect(result1).not.toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Second call immediately — must not make a new network request
    const result2 = await freshFetch();
    expect(result2).not.toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(1); // no extra calls
    expect(result2!.core.remaining).toBe(result1!.core.remaining);

    vi.unstubAllGlobals();
  });
});

describe("fetchRateLimitDetails — in-flight de-duplication", () => {
  function deferredResponse() {
    let resolve!: (r: Response) => void;
    const promise = new Promise<Response>((res) => { resolve = res; });
    return { promise, resolve };
  }

  async function freshModule(tokenRef: { value: string | null }) {
    vi.resetModules();
    vi.doMock("../../src/app/stores/auth", () => ({
      token: () => tokenRef.value,
      onAuthCleared: vi.fn(),
      handleRuntimeUnauthorized: vi.fn().mockResolvedValue("preserved"),
      clearAuthOutageSuspension: vi.fn(),
    }));
    return import("../../src/app/services/github");
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("issues one GET /rate_limit for concurrent callers and returns the same data to each", async () => {
    const tokenRef = { value: "inflight-token-a" };
    const gate = deferredResponse();
    const mockFetch = vi.fn().mockReturnValue(gate.promise);
    vi.stubGlobal("fetch", mockFetch);
    const { fetchRateLimitDetails: freshFetch } = await freshModule(tokenRef);

    const first = freshFetch();
    const second = freshFetch();
    gate.resolve(makeSuccessResponse(4700, 4800));
    const [r1, r2] = await Promise.all([first, second]);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(r1!.core.remaining).toBe(4700);
    expect(r2!.core.remaining).toBe(4700);
    expect(r2).not.toBe(r1);
  });

  it("clears the in-flight slot after a failure so the next call issues a new request", async () => {
    const tokenRef = { value: "inflight-token-b" };
    const gate = deferredResponse();
    const mockFetch = vi.fn()
      .mockReturnValueOnce(gate.promise)
      .mockResolvedValueOnce(makeSuccessResponse(4600, 4700));
    vi.stubGlobal("fetch", mockFetch);
    const { fetchRateLimitDetails: freshFetch } = await freshModule(tokenRef);

    const first = freshFetch();
    const second = freshFetch();
    // 404 is not retried by the Octokit retry plugin, so the failure settles immediately.
    gate.resolve(new Response("{}", { status: 404, headers: { "content-type": "application/json" } }));
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1).toBeNull();
    expect(r2).toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const retry = await freshFetch();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(retry!.core.remaining).toBe(4600);
  });

  it("does not reuse an in-flight request or cached result across a token change", async () => {
    const tokenRef: { value: string | null } = { value: "inflight-token-c" };
    const gateA = deferredResponse();
    const mockFetch = vi.fn()
      .mockReturnValueOnce(gateA.promise)
      .mockResolvedValueOnce(makeSuccessResponse(1000, 1100));
    vi.stubGlobal("fetch", mockFetch);
    const { fetchRateLimitDetails: freshFetch, getCoreRateLimit } = await freshModule(tokenRef);

    const oldIdentity = freshFetch();
    tokenRef.value = "inflight-token-d";
    const newIdentity = await freshFetch();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(newIdentity!.core.remaining).toBe(1000);

    // The late response for the previous token must not overwrite the new identity's data.
    gateA.resolve(makeSuccessResponse(25, 35));
    await oldIdentity;
    expect(getCoreRateLimit()!.remaining).toBe(1000);

    // And the new identity's result stays cached (not displaced by the stale settle).
    const cached = await freshFetch();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(cached!.core.remaining).toBe(1000);
  });

  it("keeps the new identity's in-flight request when a stale request settles", async () => {
    const tokenRef: { value: string | null } = { value: "inflight-token-g" };
    const gateA = deferredResponse();
    const gateB = deferredResponse();
    const mockFetch = vi.fn()
      .mockReturnValueOnce(gateA.promise)
      .mockReturnValueOnce(gateB.promise);
    vi.stubGlobal("fetch", mockFetch);
    const { fetchRateLimitDetails: freshFetch } = await freshModule(tokenRef);

    const oldIdentity = freshFetch();
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));

    tokenRef.value = "inflight-token-h";
    const newIdentity = freshFetch();
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));

    // The previous token's request settles while the new one is still pending.
    gateA.resolve(makeSuccessResponse(25, 35));
    await oldIdentity;

    // A later caller under the new token joins its pending request instead of starting another.
    const joiner = freshFetch();
    gateB.resolve(makeSuccessResponse(1000, 1100));
    const [b, joined] = await Promise.all([newIdentity, joiner]);

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(b!.core.remaining).toBe(1000);
    expect(joined!.core.remaining).toBe(1000);
  });

  it("drops the cached result on sign-out so a different token refetches", async () => {
    const tokenRef: { value: string | null } = { value: "inflight-token-e" };
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(makeSuccessResponse(3000, 3100))
      .mockResolvedValueOnce(makeSuccessResponse(2000, 2100));
    vi.stubGlobal("fetch", mockFetch);
    const { fetchRateLimitDetails: freshFetch } = await freshModule(tokenRef);

    await freshFetch();
    tokenRef.value = null;
    expect(await freshFetch()).toBeNull();
    tokenRef.value = "inflight-token-f";
    const next = await freshFetch();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(next!.core.remaining).toBe(2000);
  });
});

describe("fetchRateLimitDetails — null client", () => {
  it("returns null when getClient() returns null", async () => {
    // Use vi.resetModules() for clean module state (clears staleness cache).
    // Mock auth to return null token so no eager client is created.
    vi.resetModules();
    vi.doMock("../../src/app/stores/auth", () => ({
      token: () => null,
      onAuthCleared: vi.fn(),
      handleRuntimeUnauthorized: vi.fn().mockResolvedValue("preserved"),
      clearAuthOutageSuspension: vi.fn(),
    }));

    const { fetchRateLimitDetails: freshFetch } = await import("../../src/app/services/github");
    const result = await freshFetch();
    expect(result).toBeNull();
  });
});
