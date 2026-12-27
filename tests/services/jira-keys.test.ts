import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { IJiraClient, JiraApiError, JiraRateLimitError } from "../../src/app/services/jira-client";
import { JIRA_SETTINGS_ACTION, type JiraIssue, type JiraBulkFetchResult } from "../../src/shared/jira-types";

const mockClearJiraAuth = vi.fn();
const mockPushNotification = vi.fn();

vi.mock("../../src/app/stores/auth", () => ({
  clearJiraAuth: (...args: unknown[]) => mockClearJiraAuth(...args),
}));

vi.mock("../../src/app/lib/errors", () => ({
  pushNotification: (...args: unknown[]) => mockPushNotification(...args),
}));

// ── Module under test (imported after mock setup) ─────────────────────────────
// We import after each reset so the module-level cache is fresh.

function makeIssue(key = "PROJ-1"): JiraIssue {
  return {
    id: "10001",
    key,
    self: `https://api.atlassian.com/ex/jira/cloud-id/rest/api/3/issue/${key}`,
    fields: {
      summary: `Summary for ${key}`,
      status: {
        id: "1",
        name: "In Progress",
        statusCategory: { id: 4, key: "indeterminate", name: "In Progress" },
      },
      priority: { id: "2", name: "High" },
      assignee: { accountId: "abc123", displayName: "Test User" },
      project: { id: "10000", key: "PROJ", name: "My Project" },
    },
  };
}

function makeBulkResult(issues: JiraIssue[], errorKeys: string[] = []): JiraBulkFetchResult {
  return {
    issues,
    errors: errorKeys.length > 0 ? [{ issueIdsOrKeys: errorKeys, status: 404 }] : [],
  };
}

function makeClient(overrides: Partial<IJiraClient> = {}): IJiraClient {
  return {
    getIssue: vi.fn().mockResolvedValue(null),
    bulkFetch: vi.fn().mockResolvedValue(makeBulkResult([])),
    searchJql: vi.fn().mockResolvedValue({ issues: [], total: 0, maxResults: 50, startAt: 0 }),
    getFields: vi.fn().mockResolvedValue([]),
    ...overrides,
  };
}

// ── lookupKeys ────────────────────────────────────────────────────────────────

describe("lookupKeys", () => {
  let lookupKeys: (typeof import("../../src/app/services/jira-keys"))["lookupKeys"];
  let clearJiraKeyCache: (typeof import("../../src/app/services/jira-keys"))["clearJiraKeyCache"];
  let FreshJiraApiError: typeof JiraApiError;
  let FreshJiraRateLimitError: typeof JiraRateLimitError;

  beforeEach(async () => {
    vi.resetModules();
    mockClearJiraAuth.mockClear();
    mockPushNotification.mockClear();
    const clientMod = await import("../../src/app/services/jira-client");
    FreshJiraApiError = clientMod.JiraApiError;
    FreshJiraRateLimitError = clientMod.JiraRateLimitError;
    const mod = await import("../../src/app/services/jira-keys");
    lookupKeys = mod.lookupKeys;
    clearJiraKeyCache = mod.clearJiraKeyCache;
    clearJiraKeyCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns empty map when called with empty keys array", async () => {
    const client = makeClient();
    const result = await lookupKeys([], client);
    expect(result.size).toBe(0);
    expect(client.bulkFetch).not.toHaveBeenCalled();
  });

  it("calls bulkFetch for uncached keys", async () => {
    const issue = makeIssue("PROJ-1");
    const client = makeClient({
      bulkFetch: vi.fn().mockResolvedValue(makeBulkResult([issue])),
    });

    const result = await lookupKeys(["PROJ-1"], client);

    expect(client.bulkFetch).toHaveBeenCalledWith(["PROJ-1"]);
    expect(result.get("PROJ-1")).toEqual(issue);
  });

  it("returns cached result on second call without re-fetching", async () => {
    const issue = makeIssue("PROJ-2");
    const client = makeClient({
      bulkFetch: vi.fn().mockResolvedValue(makeBulkResult([issue])),
    });

    await lookupKeys(["PROJ-2"], client);
    const result = await lookupKeys(["PROJ-2"], client);

    // bulkFetch called once only — second call hits cache
    expect(client.bulkFetch).toHaveBeenCalledTimes(1);
    expect(result.get("PROJ-2")).toEqual(issue);
  });

  it("caches null for keys returned in errors array", async () => {
    const client = makeClient({
      bulkFetch: vi.fn().mockResolvedValue(makeBulkResult([], ["PROJ-99"])),
    });

    const result = await lookupKeys(["PROJ-99"], client);

    expect(result.get("PROJ-99")).toBeNull();
  });

  it("caches null for keys not in result or errors (unknown key)", async () => {
    const client = makeClient({
      bulkFetch: vi.fn().mockResolvedValue(makeBulkResult([])),
    });

    const result = await lookupKeys(["UNKN-1"], client);

    expect(result.get("UNKN-1")).toBeNull();
  });

  it("caches null for all keys in batch on non-401 JiraApiError", async () => {
    const client = makeClient({
      bulkFetch: vi.fn().mockRejectedValue(new FreshJiraApiError(403, null, "Forbidden")),
    });

    const result = await lookupKeys(["PROJ-1", "PROJ-2"], client);

    expect(result.get("PROJ-1")).toBeNull();
    expect(result.get("PROJ-2")).toBeNull();
    expect(mockClearJiraAuth).not.toHaveBeenCalled();
  });

  it("calls clearJiraAuth, pushes notification with JIRA_SETTINGS_ACTION, returns empty Map, and does not cache null on JiraApiError(401)", async () => {
    const expiredClient = makeClient({
      bulkFetch: vi.fn().mockRejectedValue(new FreshJiraApiError(401, null, "Unauthorized")),
    });

    const result = await lookupKeys(["PROJ-1", "PROJ-2"], expiredClient);

    expect(mockClearJiraAuth).toHaveBeenCalledTimes(1);
    expect(mockPushNotification).toHaveBeenCalledWith(
      "jira",
      "Jira session expired — please reconnect in Settings",
      "warning",
      false,
      JIRA_SETTINGS_ACTION
    );
    expect(result.size).toBe(0);

    // Keys were NOT cached as null — a subsequent call with a working client fetches them fresh
    const issue1 = makeIssue("PROJ-1");
    const workingClient = makeClient({
      bulkFetch: vi.fn().mockResolvedValue(makeBulkResult([issue1])),
    });
    const retryResult = await lookupKeys(["PROJ-1"], workingClient);
    expect(workingClient.bulkFetch).toHaveBeenCalledWith(["PROJ-1"]);
    expect(retryResult.get("PROJ-1")).toEqual(issue1);
  });

  it("returns empty Map without calling getIssue when bulkFetch rejects with 'Jira auth cleared during token refresh'", async () => {
    const client = makeClient({
      bulkFetch: vi.fn().mockRejectedValue(new Error("Jira auth cleared during token refresh")),
      getIssue: vi.fn(),
    });

    const result = await lookupKeys(["PROJ-1", "PROJ-2"], client);

    expect(result.size).toBe(0);
    expect(client.getIssue).not.toHaveBeenCalled();
  });

  it("falls back to getIssue per-key on CORS/network error (non-JiraApiError)", async () => {
    const issue = makeIssue("PROJ-5");
    const client = makeClient({
      bulkFetch: vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
      getIssue: vi.fn().mockResolvedValue(issue),
    });

    const result = await lookupKeys(["PROJ-5"], client);

    expect(client.getIssue).toHaveBeenCalledWith("PROJ-5");
    expect(result.get("PROJ-5")).toEqual(issue);
  });

  it("does not fan out or cache keys when the bulk lookup is rate limited", async () => {
    const issue1 = makeIssue("PROJ-1");
    await lookupKeys(["PROJ-1"], makeClient({ bulkFetch: vi.fn().mockResolvedValue(makeBulkResult([issue1])) }));
    const limited = makeClient({ bulkFetch: vi.fn().mockRejectedValue(new FreshJiraRateLimitError(60)) });

    const onIncomplete = vi.fn();
    const result = await lookupKeys(["PROJ-1", "PROJ-2", "PROJ-3"], limited, onIncomplete);

    expect(limited.getIssue).not.toHaveBeenCalled();
    expect(onIncomplete).toHaveBeenCalledOnce();
    // null keeps a plain badge on screen until the keys are looked up again
    expect(result).toEqual(new Map([["PROJ-1", issue1], ["PROJ-2", null], ["PROJ-3", null]]));

    const recovered = makeClient({ bulkFetch: vi.fn().mockResolvedValue(makeBulkResult([makeIssue("PROJ-2")])) });
    const notCalled = vi.fn();
    await lookupKeys(["PROJ-1", "PROJ-2", "PROJ-3"], recovered, notCalled);
    expect(recovered.bulkFetch).toHaveBeenCalledWith(["PROJ-2", "PROJ-3"]);
    expect(notCalled).not.toHaveBeenCalled();
  });

  it("retries keys later when Jira is down", async () => {
    const down = makeClient({ bulkFetch: vi.fn().mockRejectedValue(new FreshJiraApiError(502, null, "Bad gateway")) });
    const onIncomplete = vi.fn();
    const result = await lookupKeys(["PROJ-1"], down, onIncomplete);

    expect(result.get("PROJ-1")).toBeNull();
    expect(onIncomplete).toHaveBeenCalledOnce();
    expect(down.getIssue).not.toHaveBeenCalled();

    await lookupKeys(["PROJ-1"], down);
    expect(down.bulkFetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["rate limited", () => new FreshJiraRateLimitError(60)],
    ["answered with a server error", () => new FreshJiraApiError(502, null, "Bad gateway")],
    ["cut off by a network error", () => new TypeError("Failed to fetch")],
  ])("stops the per-key fallback after the first group that is %s", async (_label, makeError) => {
    const keys = Array.from({ length: 150 }, (_, i) => `PROJ-${i + 1}`);
    const answered = new Set(keys.slice(0, 15));
    const client = makeClient({
      bulkFetch: vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
      getIssue: vi.fn((key: string) => (answered.has(key) ? Promise.resolve(makeIssue(key)) : Promise.reject(makeError()))),
    });
    const onIncomplete = vi.fn();

    const result = await lookupKeys(keys, client, onIncomplete);

    expect(client.bulkFetch).toHaveBeenCalledTimes(1);
    expect(client.getIssue).toHaveBeenCalledTimes(20);
    expect(onIncomplete).toHaveBeenCalledOnce();
    expect([...result].filter(([, issue]) => issue).map(([key]) => key)).toEqual([...answered]);

    const recovered = makeClient({ bulkFetch: vi.fn((batch: string[]) => Promise.resolve(makeBulkResult(batch.map(makeIssue)))) });
    await lookupKeys(keys, recovered);
    expect(vi.mocked(recovered.bulkFetch).mock.calls.flatMap(([batch]) => batch)).toEqual(keys.slice(15));
  });

  it("caches null for a key the per-key fallback is denied", async () => {
    const client = makeClient({
      bulkFetch: vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
      getIssue: vi.fn().mockRejectedValue(new FreshJiraApiError(403, null, "Forbidden")),
    });
    const onIncomplete = vi.fn();
    await lookupKeys(["PROJ-1"], client, onIncomplete);
    await lookupKeys(["PROJ-1"], client, onIncomplete);

    expect(client.bulkFetch).toHaveBeenCalledTimes(1);
    expect(onIncomplete).not.toHaveBeenCalled();
  });

  it("discards a lookup that finishes after the cache was cleared", async () => {
    let respond!: (result: JiraBulkFetchResult) => void;
    const bulkFetch = vi.fn(() => new Promise<JiraBulkFetchResult>((resolve) => { respond = resolve; }));
    const pending = lookupKeys(Array.from({ length: 101 }, (_, i) => `PROJ-${i + 1}`), makeClient({ bulkFetch }));
    clearJiraKeyCache();
    respond(makeBulkResult([makeIssue("PROJ-1")]));

    expect((await pending).size).toBe(0);
    expect(bulkFetch).toHaveBeenCalledTimes(1);

    const next = makeClient({ bulkFetch: vi.fn().mockResolvedValue(makeBulkResult([makeIssue("PROJ-1")])) });
    await lookupKeys(["PROJ-1"], next);
    expect(next.bulkFetch).toHaveBeenCalledOnce();
  });

  it("looks up more than 100 keys in batches and stops at the first rate limit", async () => {
    const keys = Array.from({ length: 250 }, (_, i) => `PROJ-${i + 1}`);
    const bulkFetch = vi.fn()
      .mockImplementationOnce((batch: string[]) => Promise.resolve(makeBulkResult(batch.map(makeIssue))))
      .mockRejectedValueOnce(new FreshJiraRateLimitError(60));

    const result = await lookupKeys(keys, makeClient({ bulkFetch }));

    expect(bulkFetch.mock.calls).toEqual([[keys.slice(0, 100)], [keys.slice(100, 200)]]);
    expect([...result].filter(([, issue]) => issue).map(([key]) => key)).toEqual(keys.slice(0, 100));
  });

  it("returns nothing when the connection is lost between batches", async () => {
    const keys = Array.from({ length: 101 }, (_, i) => `PROJ-${i + 1}`);
    const bulkFetch = vi.fn()
      .mockImplementationOnce((batch: string[]) => Promise.resolve(makeBulkResult(batch.map(makeIssue))))
      .mockRejectedValueOnce(new FreshJiraApiError(401, null, "Unauthorized"));

    const result = await lookupKeys(keys, makeClient({ bulkFetch }));

    expect(result.size).toBe(0);
    expect(mockClearJiraAuth).toHaveBeenCalledTimes(1);
    expect(mockPushNotification).toHaveBeenCalledTimes(1);
  });

  it("returns every issue of a lookup larger than the cache", async () => {
    const keys = Array.from({ length: 600 }, (_, i) => `PROJ-${i + 1}`);
    const bulkFetch = vi.fn((batch: string[]) => Promise.resolve(makeBulkResult(batch.map(makeIssue))));

    const result = await lookupKeys(keys, makeClient({ bulkFetch }));

    expect([...result.keys()]).toEqual(keys);
    expect([...result.values()].every(Boolean)).toBe(true);
  });

  it("keeps results of other batches when one batch is rejected", async () => {
    const keys = Array.from({ length: 101 }, (_, i) => `PROJ-${i + 1}`);
    const bulkFetch = vi.fn()
      .mockRejectedValueOnce(new FreshJiraApiError(400, null, "Bad request"))
      .mockResolvedValueOnce(makeBulkResult([makeIssue("PROJ-101")]));

    const result = await lookupKeys(keys, makeClient({ bulkFetch }));

    expect(result.get("PROJ-1")).toBeNull();
    expect(result.get("PROJ-101")).toEqual(makeIssue("PROJ-101"));
  });

  it("only fetches uncached keys (mix of cached and uncached)", async () => {
    const issue1 = makeIssue("PROJ-1");
    const issue2 = makeIssue("PROJ-2");
    const client = makeClient({
      bulkFetch: vi.fn()
        .mockResolvedValueOnce(makeBulkResult([issue1]))
        .mockResolvedValueOnce(makeBulkResult([issue2])),
    });

    await lookupKeys(["PROJ-1"], client);
    const result = await lookupKeys(["PROJ-1", "PROJ-2"], client);

    // Only PROJ-2 fetched in second call
    expect(vi.mocked(client.bulkFetch).mock.calls[1]).toEqual([["PROJ-2"]]);
    expect(result.get("PROJ-1")).toEqual(issue1);
    expect(result.get("PROJ-2")).toEqual(issue2);
  });
});

// ── clearJiraKeyCache ─────────────────────────────────────────────────────────

describe("clearJiraKeyCache", () => {
  let lookupKeys: (typeof import("../../src/app/services/jira-keys"))["lookupKeys"];
  let clearJiraKeyCache: (typeof import("../../src/app/services/jira-keys"))["clearJiraKeyCache"];

  beforeEach(async () => {
    vi.resetModules();
    mockClearJiraAuth.mockClear();
    mockPushNotification.mockClear();
    const mod = await import("../../src/app/services/jira-keys");
    lookupKeys = mod.lookupKeys;
    clearJiraKeyCache = mod.clearJiraKeyCache;
    clearJiraKeyCache();
  });

  it("evicts all cached entries so next call fetches again", async () => {
    const issue = makeIssue("PROJ-1");
    const client = makeClient({
      bulkFetch: vi.fn().mockResolvedValue(makeBulkResult([issue])),
    });

    await lookupKeys(["PROJ-1"], client);
    clearJiraKeyCache();
    await lookupKeys(["PROJ-1"], client);

    expect(client.bulkFetch).toHaveBeenCalledTimes(2);
  });
});

// ── detectAndLookupJiraKeys ───────────────────────────────────────────────────

describe("detectAndLookupJiraKeys", () => {
  let detectAndLookupJiraKeys: (typeof import("../../src/app/services/jira-keys"))["detectAndLookupJiraKeys"];
  let clearJiraKeyCache: (typeof import("../../src/app/services/jira-keys"))["clearJiraKeyCache"];

  beforeEach(async () => {
    vi.resetModules();
    const mod = await import("../../src/app/services/jira-keys");
    detectAndLookupJiraKeys = mod.detectAndLookupJiraKeys;
    clearJiraKeyCache = mod.clearJiraKeyCache;
    clearJiraKeyCache();
  });

  it("extracts Jira keys from issue titles", async () => {
    const issue = makeIssue("PROJ-123");
    const client = makeClient({
      bulkFetch: vi.fn().mockResolvedValue(makeBulkResult([issue])),
    });

    await detectAndLookupJiraKeys(
      [{ title: "Fix PROJ-123: null pointer exception" }],
      client
    );

    expect(client.bulkFetch).toHaveBeenCalledWith(["PROJ-123"]);
  });

  it("extracts Jira keys from PR headRef (branch names)", async () => {
    const issue = makeIssue("FEAT-42");
    const client = makeClient({
      bulkFetch: vi.fn().mockResolvedValue(makeBulkResult([issue])),
    });

    await detectAndLookupJiraKeys(
      [{ title: "Update README", headRef: "feat/FEAT-42-add-widget" }],
      client
    );

    const calls = vi.mocked(client.bulkFetch).mock.calls;
    expect(calls.some((c) => (c[0]).includes("FEAT-42"))).toBe(true);
  });

  it("deduplicates keys found in multiple items", async () => {
    const client = makeClient({
      bulkFetch: vi.fn().mockResolvedValue(makeBulkResult([])),
    });

    await detectAndLookupJiraKeys(
      [
        { title: "Fix PROJ-1" },
        { title: "Also fixes PROJ-1" },
      ],
      client
    );

    // Should only call bulkFetch once with PROJ-1 (not duplicated)
    const keys = vi.mocked(client.bulkFetch).mock.calls[0]?.[0];
    expect(keys.filter((k) => k === "PROJ-1")).toHaveLength(1);
  });

  it("returns empty map when no Jira keys are found in titles", async () => {
    const client = makeClient({
      bulkFetch: vi.fn().mockResolvedValue(makeBulkResult([])),
    });

    const result = await detectAndLookupJiraKeys(
      [{ title: "No jira key here" }, { title: "Just a plain PR" }],
      client
    );

    expect(client.bulkFetch).not.toHaveBeenCalled();
    expect(result.size).toBe(0);
  });
});

// ── Cache cap at 500 ──────────────────────────────────────────────────────────

describe("cache cap at 500", () => {
  let lookupKeys: (typeof import("../../src/app/services/jira-keys"))["lookupKeys"];
  let clearJiraKeyCache: (typeof import("../../src/app/services/jira-keys"))["clearJiraKeyCache"];

  beforeEach(async () => {
    vi.resetModules();
    mockClearJiraAuth.mockClear();
    mockPushNotification.mockClear();
    const mod = await import("../../src/app/services/jira-keys");
    lookupKeys = mod.lookupKeys;
    clearJiraKeyCache = mod.clearJiraKeyCache;
    clearJiraKeyCache();
  });

  it("evicts oldest entry when cache reaches cap (500)", async () => {
    // Fill cache with exactly 500 unique keys (KEY-A-1 ... KEY-A-500)
    const keys500 = Array.from({ length: 500 }, (_, i) => `KEY-A-${i + 1}`);
    const client = makeClient({
      bulkFetch: vi.fn().mockImplementation((ks: string[]) =>
        Promise.resolve(makeBulkResult(ks.map(makeIssue)))
      ),
    });

    // Batch-fill all 500 keys at once — cache is now exactly at cap
    await lookupKeys(keys500, client);

    // Adding a 501st unique key triggers eviction of KEY-A-1 (oldest)
    vi.mocked(client.bulkFetch).mockClear();
    await lookupKeys(["KEY-A-501"], client);

    // Now KEY-A-1 should have been evicted — requesting it again calls bulkFetch
    vi.mocked(client.bulkFetch).mockClear();
    await lookupKeys(["KEY-A-1"], client);

    // KEY-A-1 was evicted, so bulkFetch called again
    expect(client.bulkFetch).toHaveBeenCalledWith(["KEY-A-1"]);
  }, 10000);
});
