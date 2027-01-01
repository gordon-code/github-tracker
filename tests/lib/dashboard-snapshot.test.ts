import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { openDB } from "idb";
import { makeIssue, makePullRequest, makeWorkflowRun } from "../helpers";
import type { DashboardSnapshotState } from "../../src/app/lib/dashboard-snapshot";

const idbHoisted = vi.hoisted(() => ({
  realOpenDB: null as unknown as typeof openDB,
}));
vi.mock("idb", async (importOriginal) => {
  const actual = await importOriginal<typeof import("idb")>();
  idbHoisted.realOpenDB = actual.openDB;
  return {
    ...actual,
    openDB: vi.fn((...args: Parameters<typeof actual.openDB>) => actual.openDB(...args)),
  };
});

const mockPushNotification = vi.fn();
vi.mock("../../src/app/lib/errors", () => ({
  pushNotification: (...args: unknown[]) => mockPushNotification(...args),
}));

const DB_NAME = "github-tracker-snapshot";
const STORE_NAME = "snapshot";
const RECORD_KEY = "current";

function makeSampleState(overrides?: Partial<DashboardSnapshotState>): DashboardSnapshotState {
  return {
    issues: [makeIssue({ id: 1, title: "Issue 1" })],
    pullRequests: [makePullRequest({ id: 10, title: "PR 10" })],
    workflowRuns: [makeWorkflowRun({ id: 100, name: "CI" })],
    lastRefreshedAt: new Date("2026-10-30T12:00:00.000Z"),
    ...overrides,
  };
}

// Intercepts `tx.store.put` on every readwrite transaction opened on `db`.
function spyReadwriteStorePut(
  db: Awaited<ReturnType<typeof idbHoisted.realOpenDB>>,
  impl: (origPut: (...args: unknown[]) => Promise<unknown>, ...args: unknown[]) => Promise<unknown>,
): void {
  const origTx = db.transaction.bind(db);
  vi.spyOn(db, "transaction").mockImplementation((...txArgs: Parameters<typeof origTx>) => {
    const tx = origTx(...txArgs);
    if (txArgs[1] === "readwrite" && "store" in tx && tx.store) {
      const store = tx.store as { put: (...putArgs: unknown[]) => Promise<unknown> };
      const origPut = store.put.bind(store);
      vi.spyOn(store, "put").mockImplementation((...putArgs: unknown[]) => impl(origPut, ...putArgs));
    }
    return tx;
  });
}

// Re-imports the module with a fresh DB connection whose snapshot-record `put` calls are counted
// (and, when `gate` is given, held after the IDB put finishes until `gate` resolves).
async function installPutCounter(gate?: Promise<void>): Promise<() => number> {
  vi.resetModules();
  const idb = await import("idb");
  let putCount = 0;
  vi.mocked(idb.openDB).mockImplementation(async (...args: Parameters<typeof idbHoisted.realOpenDB>) => {
    const db = await idbHoisted.realOpenDB(...args);
    spyReadwriteStorePut(db, async (origPut, ...putArgs) => {
      if (putArgs[1] === RECORD_KEY) {
        putCount++;
        const result = await origPut(...putArgs);
        if (gate) await gate;
        return result;
      }
      return origPut(...putArgs);
    });
    return db;
  });
  return () => putCount;
}

describe("dashboard-snapshot", () => {
  beforeEach(async () => {
    vi.useRealTimers();
    mockPushNotification.mockClear();
    vi.mocked(openDB).mockImplementation((...args: Parameters<typeof openDB>) =>
      idbHoisted.realOpenDB(...args),
    );
    const mod = await import("../../src/app/lib/dashboard-snapshot");
    await mod.clearSnapshot();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.mocked(openDB).mockImplementation((...args: Parameters<typeof openDB>) =>
      idbHoisted.realOpenDB(...args),
    );
    const mod = await import("../../src/app/lib/dashboard-snapshot");
    await mod.clearSnapshot();
    vi.restoreAllMocks();
  });

  it("removes legacy localStorage key 'github-tracker:dashboard' on module import", async () => {
    localStorage.setItem("github-tracker:dashboard", '{"legacy":true}');
    vi.resetModules();
    await import("../../src/app/lib/dashboard-snapshot");
    expect(localStorage.getItem("github-tracker:dashboard")).toBeNull();
  });

  it("round-trips a snapshot through writeSnapshot (immediate) and loadSnapshot (case-insensitive login)", async () => {
    const { writeSnapshot, loadSnapshot } = await import("../../src/app/lib/dashboard-snapshot");
    const state = makeSampleState();

    void writeSnapshot(state, "Alice", "immediate");
    await vi.waitFor(async () => {
      expect(await loadSnapshot("alice")).not.toBeNull();
    });

    const loaded = await loadSnapshot("alice");
    expect(loaded).not.toBeNull();
    expect(loaded!._v).toBe(1);
    expect(loaded!.login).toBe("Alice");
    expect(loaded!.issues).toEqual(state.issues);
    expect(loaded!.pullRequests).toEqual(state.pullRequests);
    expect(loaded!.workflowRuns).toEqual(state.workflowRuns);
    expect(loaded!.lastRefreshedAt).toEqual(new Date("2026-10-30T12:00:00.000Z"));
  });

  it("round-trips the resultsTruncated flag", async () => {
    const { writeSnapshot, loadSnapshot } = await import("../../src/app/lib/dashboard-snapshot");
    await writeSnapshot(makeSampleState({ resultsTruncated: true }), "alice", "immediate");
    expect((await loadSnapshot("alice"))?.resultsTruncated).toBe(true);

    await writeSnapshot(makeSampleState(), "alice", "immediate");
    expect((await loadSnapshot("alice"))?.resultsTruncated).toBeFalsy();
  });

  it("round-trips fetchHadErrors and cleanRefreshScope, dropping cleanRefreshScope on partial snapshots", async () => {
    const { writeSnapshot, loadSnapshot } = await import("../../src/app/lib/dashboard-snapshot");
    const scope = { repos: ["org/repo"], searchKey: '["alice",[],[]]', startedAt: 1_700_000_000_000 };

    await writeSnapshot(
      makeSampleState({ cleanRefreshScope: scope }),
      "alice",
      "immediate",
    );
    const clean = await loadSnapshot("alice");
    expect(clean?.fetchHadErrors).toBeFalsy();
    expect(clean?.cleanRefreshScope).toEqual(scope);

    // Partial or truncated snapshots never expose cleanRefreshScope.
    await writeSnapshot(
      makeSampleState({ fetchHadErrors: true, cleanRefreshScope: scope }),
      "alice",
      "immediate",
    );
    const partial = await loadSnapshot("alice");
    expect(partial?.fetchHadErrors).toBe(true);
    expect(partial?.cleanRefreshScope).toBeUndefined();

    await writeSnapshot(
      makeSampleState({ resultsTruncated: true, cleanRefreshScope: scope }),
      "alice",
      "immediate",
    );
    const truncated = await loadSnapshot("alice");
    expect(truncated?.resultsTruncated).toBe(true);
    expect(truncated?.cleanRefreshScope).toBeUndefined();

    // Empty repos array round-trips as [] (distinct from undefined).
    await writeSnapshot(
      makeSampleState({ cleanRefreshScope: { repos: [], searchKey: '["alice",[],[]]', startedAt: 0 } }),
      "alice",
      "immediate",
    );
    expect((await loadSnapshot("alice"))?.cleanRefreshScope?.repos).toEqual([]);

    await writeSnapshot(makeSampleState(), "alice", "immediate");
    const plain = await loadSnapshot("alice");
    expect(plain?.fetchHadErrors).toBeFalsy();
    expect(plain?.cleanRefreshScope).toBeUndefined();
  });

  it.each([
    { label: "non-string repos", badScope: { repos: [123], searchKey: "bad", startedAt: 10 } },
    { label: "missing startedAt", badScope: { repos: ["org/repo"], searchKey: "ok" } },
    { label: "negative startedAt", badScope: { repos: ["org/repo"], searchKey: "ok", startedAt: -1 } },
    { label: "non-finite startedAt", badScope: { repos: ["org/repo"], searchKey: "ok", startedAt: Number.POSITIVE_INFINITY } },
  ])("drops corrupt cleanRefreshScope ($label) and non-boolean fetchHadErrors without discarding the snapshot", async ({ badScope }) => {
    const { loadSnapshot } = await import("../../src/app/lib/dashboard-snapshot");
    const db = await idbHoisted.realOpenDB(DB_NAME, 1);
    await db.put(
      STORE_NAME,
      {
        _v: 1,
        login: "alice",
        savedAt: Date.now(),
        issues: [makeIssue({ id: 1 })],
        pullRequests: [],
        workflowRuns: [],
        lastRefreshedAt: new Date("2026-10-30T12:00:00.000Z"),
        fetchHadErrors: "true",
        cleanRefreshScope: badScope,
      },
      RECORD_KEY,
    );
    const loaded = await loadSnapshot("alice");
    expect(loaded?.issues.map((i) => i.id)).toEqual([1]);
    expect(loaded?.fetchHadErrors).toBeUndefined();
    expect(loaded?.cleanRefreshScope).toBeUndefined();
  });

  it("saves the items and scope present when the write was queued, even if arrays mutate before flush", async () => {
    const { writeSnapshot, flushSnapshot, loadSnapshot } = await import("../../src/app/lib/dashboard-snapshot");
    const repos = ["org/repo"];
    const state = makeSampleState({
      cleanRefreshScope: { repos, searchKey: '["alice",[],[]]', startedAt: 1_700_000_000_000 },
    });
    void writeSnapshot(state, "alice", "debounced");
    // The dashboard store reconciles its arrays in place.
    state.issues.length = 0;
    state.pullRequests[0] = makePullRequest({ id: 11 });
    state.workflowRuns.push(makeWorkflowRun({ id: 101 }));
    repos.push("org/mutated-later");
    await flushSnapshot();

    const loaded = await loadSnapshot("alice");
    expect(loaded?.issues.map((i) => i.id)).toEqual([1]);
    expect(loaded?.pullRequests.map((p) => p.id)).toEqual([10]);
    expect(loaded?.workflowRuns.map((r) => r.id)).toEqual([100]);
    expect(loaded?.cleanRefreshScope?.repos).toEqual(["org/repo"]);
  });

  it("rejects a refresh that starts earlier but finishes later", async () => {
    const { writeSnapshot, loadSnapshot } = await import("../../src/app/lib/dashboard-snapshot");
    const snapshot = (startedAt: number, finishedAt: number) => makeSampleState({
      lastRefreshedAt: new Date(finishedAt),
      cleanRefreshScope: { repos: ["org/repo"], searchKey: '["alice",[],[]]', startedAt },
    });
    expect(await writeSnapshot(snapshot(20, 30), "alice", "immediate")).toBe(true);
    expect(await writeSnapshot(snapshot(10, 40), "alice", "immediate")).toBe(false);
    expect((await loadSnapshot("alice"))?.cleanRefreshScope?.startedAt).toBe(20);
  });

  it("rejects stale writes with older or null lastRefreshedAt for the same user, while allowing equal/newer or other-user writes", async () => {
    const { writeSnapshot, loadSnapshot } = await import("../../src/app/lib/dashboard-snapshot");
    const t1 = new Date("2026-10-30T12:00:00.000Z");
    const t2 = new Date("2026-10-30T12:05:00.000Z");

    await expect(
      writeSnapshot(makeSampleState({ issues: [makeIssue({ id: 2 })], lastRefreshedAt: t2 }), "Alice", "immediate"),
    ).resolves.toBe(true);

    // Older timestamp for same user (case-insensitive) is rejected.
    await expect(
      writeSnapshot(makeSampleState({ issues: [makeIssue({ id: 1 })], lastRefreshedAt: t1 }), "alice", "immediate"),
    ).resolves.toBe(false);
    expect((await loadSnapshot("alice"))?.issues.map((i) => i.id)).toEqual([2]);

    // Null lastRefreshedAt cannot overwrite a dated record for the same user.
    await expect(
      writeSnapshot(makeSampleState({ issues: [makeIssue({ id: 3 })], lastRefreshedAt: null }), "alice", "immediate"),
    ).resolves.toBe(false);
    expect((await loadSnapshot("alice"))?.issues.map((i) => i.id)).toEqual([2]);

    // Equal timestamp is accepted.
    await expect(
      writeSnapshot(makeSampleState({ issues: [makeIssue({ id: 4 })], lastRefreshedAt: t2 }), "alice", "immediate"),
    ).resolves.toBe(true);
    expect((await loadSnapshot("alice"))?.issues.map((i) => i.id)).toEqual([4]);

    // ISO-string lastRefreshedAt stored on disk (legacy record without companion meta) also blocks an older write.
    const db = await idbHoisted.realOpenDB(DB_NAME, 1);
    await db.delete(STORE_NAME, "meta");
    await db.put(
      STORE_NAME,
      {
        _v: 1,
        login: "alice",
        savedAt: t2.getTime(),
        issues: [makeIssue({ id: 5 })],
        pullRequests: [],
        workflowRuns: [],
        lastRefreshedAt: t2.toISOString(),
      },
      RECORD_KEY,
    );
    await expect(
      writeSnapshot(makeSampleState({ issues: [makeIssue({ id: 6 })], lastRefreshedAt: t1 }), "alice", "immediate"),
    ).resolves.toBe(false);
    expect((await loadSnapshot("alice"))?.issues.map((i) => i.id)).toEqual([5]);

    // A stored record with null lastRefreshedAt allows an incoming dated write.
    await db.delete(STORE_NAME, "meta");
    await db.put(
      STORE_NAME,
      {
        _v: 1,
        login: "alice",
        savedAt: t2.getTime(),
        issues: [makeIssue({ id: 8 })],
        pullRequests: [],
        workflowRuns: [],
        lastRefreshedAt: null,
      },
      RECORD_KEY,
    );
    await expect(
      writeSnapshot(makeSampleState({ issues: [makeIssue({ id: 9 })], lastRefreshedAt: t1 }), "alice", "immediate"),
    ).resolves.toBe(true);
    expect((await loadSnapshot("alice"))?.issues.map((i) => i.id)).toEqual([9]);

    // A different user's write is allowed even with an older timestamp.
    await expect(
      writeSnapshot(makeSampleState({ issues: [makeIssue({ id: 7 })], lastRefreshedAt: t1 }), "bob", "immediate"),
    ).resolves.toBe(true);
    expect((await loadSnapshot("bob"))?.issues.map((i) => i.id)).toEqual([7]);
  });

  it("returns null on login mismatch", async () => {
    const { writeSnapshot, loadSnapshot } = await import("../../src/app/lib/dashboard-snapshot");
    void writeSnapshot(makeSampleState(), "alice", "immediate");
    await vi.waitFor(async () => {
      expect(await loadSnapshot("alice")).not.toBeNull();
    });

    const loaded = await loadSnapshot("bob");
    expect(loaded).toBeNull();
  });

  it("returns null on version or shape mismatch", async () => {
    const { loadSnapshot } = await import("../../src/app/lib/dashboard-snapshot");
    const db = await idbHoisted.realOpenDB(DB_NAME, 1, {
      upgrade(d) {
        if (!d.objectStoreNames.contains(STORE_NAME)) {
          d.createObjectStore(STORE_NAME);
        }
      },
    });

    // Version mismatch
    await db.put(
      STORE_NAME,
      {
        _v: 2,
        login: "alice",
        savedAt: Date.now(),
        issues: [],
        pullRequests: [],
        workflowRuns: [],
        lastRefreshedAt: null,
      },
      RECORD_KEY,
    );
    expect(await loadSnapshot("alice")).toBeNull();

    // Non-array issues
    await db.put(
      STORE_NAME,
      {
        _v: 1,
        login: "alice",
        savedAt: Date.now(),
        issues: "not-an-array",
        pullRequests: [],
        workflowRuns: [],
        lastRefreshedAt: null,
      },
      RECORD_KEY,
    );
    expect(await loadSnapshot("alice")).toBeNull();

    // Invalid lastRefreshedAt type
    await db.put(
      STORE_NAME,
      {
        _v: 1,
        login: "alice",
        savedAt: Date.now(),
        issues: [],
        pullRequests: [],
        workflowRuns: [],
        lastRefreshedAt: 12345,
      },
      RECORD_KEY,
    );
    expect(await loadSnapshot("alice")).toBeNull();

    // Corrupt array element (null or missing numeric id)
    await db.put(
      STORE_NAME,
      {
        _v: 1,
        login: "alice",
        savedAt: Date.now(),
        issues: [null],
        pullRequests: [],
        workflowRuns: [],
        lastRefreshedAt: null,
      },
      RECORD_KEY,
    );
    expect(await loadSnapshot("alice")).toBeNull();

    db.close();
  });

  it("coalesces 5 debounced writes into 1 IDB put", async () => {
    const putCount = await installPutCounter();

    const { writeSnapshot, loadSnapshot, DEBOUNCE_MS } = await import(
      "../../src/app/lib/dashboard-snapshot"
    );

    vi.useFakeTimers({ shouldAdvanceTime: true });

    for (let i = 1; i <= 5; i++) {
      void writeSnapshot(
        makeSampleState({ issues: [makeIssue({ id: i, title: `Issue ${i}` })] }),
        "alice",
        "debounced",
      );
      await vi.advanceTimersByTimeAsync(1_000);
    }

    // 5 * 1000ms elapsed, last write still needs ~4000ms to fire
    expect(putCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    vi.useRealTimers();
    await vi.waitFor(() => {
      expect(putCount()).toBe(1);
    });

    const snap = await loadSnapshot("alice");
    expect(snap?.issues.map((i) => i.id)).toEqual([5]);
  });

  it("commits an immediate write on the next macrotask without waiting for the 5s debounce", async () => {
    const { writeSnapshot, loadSnapshot } = await import("../../src/app/lib/dashboard-snapshot");
    vi.useFakeTimers({ shouldAdvanceTime: true });

    void writeSnapshot(
      makeSampleState({ issues: [makeIssue({ id: 42, title: "Immediate" })] }),
      "alice",
      "immediate",
    );

    // Advance only past setTimeout(0), not 5000ms
    await vi.advanceTimersByTimeAsync(10);
    vi.useRealTimers();
    await vi.waitFor(async () => {
      expect(await loadSnapshot("alice")).not.toBeNull();
    });

    const snap = await loadSnapshot("alice");
    expect(snap).not.toBeNull();
    expect(snap!.issues[0]?.id).toBe(42);
  });

  it("keeps a pending immediate timer when a debounced write arrives before it fires, committing the latest payload once", async () => {
    const putCount = await installPutCounter();
    const { writeSnapshot, loadSnapshot } = await import("../../src/app/lib/dashboard-snapshot");
    vi.useFakeTimers({ shouldAdvanceTime: true });

    void writeSnapshot(
      makeSampleState({ issues: [makeIssue({ id: 1, title: "Immediate" })] }),
      "alice",
      "immediate",
    );
    void writeSnapshot(
      makeSampleState({ issues: [makeIssue({ id: 2, title: "Debounced" })] }),
      "alice",
      "debounced",
    );

    // The debounced call reuses the pending 0ms timer instead of rescheduling at DEBOUNCE_MS
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(10);
    vi.useRealTimers();
    await vi.waitFor(() => {
      expect(putCount()).toBe(1);
    });

    const snap = await loadSnapshot("alice");
    expect(snap?.issues.map((i) => i.id)).toEqual([2]);
  });

  it("replaces a pending debounced timer when an immediate write arrives, committing on the next macrotask once", async () => {
    const putCount = await installPutCounter();
    const { writeSnapshot, loadSnapshot } = await import("../../src/app/lib/dashboard-snapshot");
    vi.useFakeTimers({ shouldAdvanceTime: true });

    const debouncedPromise = writeSnapshot(
      makeSampleState({ issues: [makeIssue({ id: 1, title: "Debounced" })] }),
      "alice",
      "debounced",
    );
    const immediatePromise = writeSnapshot(
      makeSampleState({ issues: [makeIssue({ id: 2, title: "Immediate" })] }),
      "alice",
      "immediate",
    );

    // The DEBOUNCE_MS timer is cleared; only the 0ms timer remains
    expect(vi.getTimerCount()).toBe(1);

    // Advance only past setTimeout(0), not DEBOUNCE_MS
    await vi.advanceTimersByTimeAsync(10);
    vi.useRealTimers();
    await expect(debouncedPromise).resolves.toBe(false);
    await expect(immediatePromise).resolves.toBe(true);
    await vi.waitFor(() => {
      expect(putCount()).toBe(1);
    });

    const snap = await loadSnapshot("alice");
    expect(snap?.issues.map((i) => i.id)).toEqual([2]);
  });

  it("cancels a pending debounced write when clearSnapshot() runs before debounce elapses", async () => {
    const { writeSnapshot, clearSnapshot, loadSnapshot, DEBOUNCE_MS } = await import(
      "../../src/app/lib/dashboard-snapshot"
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });

    void writeSnapshot(makeSampleState(), "alice", "debounced");
    const clearPromise = clearSnapshot();
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 1_000);
    vi.useRealTimers();
    await clearPromise;

    expect(await loadSnapshot("alice")).toBeNull();
  });

  it("drops an in-flight flush awaiting getDb() when clearSnapshot() runs concurrently", async () => {
    vi.resetModules();
    const idb = await import("idb");

    let resolveOpenDb!: () => void;
    const openGate = new Promise<void>((resolve) => {
      resolveOpenDb = resolve;
    });
    let putCalls = 0;

    vi.mocked(idb.openDB).mockImplementation(async (...args: Parameters<typeof idbHoisted.realOpenDB>) => {
      await openGate;
      const db = await idbHoisted.realOpenDB(...args);
      spyReadwriteStorePut(db, (origPut, ...putArgs) => {
        putCalls++;
        return origPut(...putArgs);
      });
      return db;
    });

    const { writeSnapshot, flushSnapshot, clearSnapshot, loadSnapshot } = await import(
      "../../src/app/lib/dashboard-snapshot"
    );

    const writePromise = writeSnapshot(makeSampleState(), "alice", "debounced");
    const flushPromise = flushSnapshot();

    // While flushSnapshot is suspended awaiting getDb(), clearSnapshot runs synchronously
    const clearPromise = clearSnapshot();

    // Release getDb()
    resolveOpenDb();
    await Promise.all([flushPromise, clearPromise]);

    await expect(writePromise).resolves.toBe(false);
    expect(putCalls).toBe(0);
    expect(await loadSnapshot("alice")).toBeNull();
  });

  it("skips writing and logs console.warn once when total items exceed MAX_SNAPSHOT_ITEMS (5000)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { writeSnapshot, loadSnapshot, MAX_SNAPSHOT_ITEMS } = await import(
      "../../src/app/lib/dashboard-snapshot"
    );

    const oversizedIssues = Array.from({ length: MAX_SNAPSHOT_ITEMS + 1 }, (_, i) =>
      makeIssue({ id: i + 1 }),
    );

    void writeSnapshot(makeSampleState({ issues: oversizedIssues }), "alice", "immediate");
    void writeSnapshot(makeSampleState({ issues: oversizedIssues }), "alice", "immediate");

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("exceeds 5000 items"));
    expect(await loadSnapshot("alice")).toBeNull();
  });

  it("queues one stored-snapshot delete per over-cap streak, re-arming after an under-cap write", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.resetModules();
    const idb = await import("idb");
    let deleteCount = 0;
    vi.mocked(idb.openDB).mockImplementation(async (...args: Parameters<typeof idbHoisted.realOpenDB>) => {
      const db = await idbHoisted.realOpenDB(...args);
      const origTx = db.transaction.bind(db);
      vi.spyOn(db, "transaction").mockImplementation((...txArgs: Parameters<typeof origTx>) => {
        const tx = origTx(...txArgs);
        if (txArgs[1] === "readwrite" && "store" in tx && tx.store) {
          const store = tx.store as { delete: (...deleteArgs: unknown[]) => Promise<unknown> };
          const origDelete = store.delete.bind(store);
          vi.spyOn(store, "delete").mockImplementation((...deleteArgs: unknown[]) => {
            if (deleteArgs[0] === RECORD_KEY) deleteCount++;
            return origDelete(...deleteArgs);
          });
        }
        return tx;
      });
      return db;
    });
    const { writeSnapshot, flushSnapshot, MAX_SNAPSHOT_ITEMS } = await import(
      "../../src/app/lib/dashboard-snapshot"
    );
    const oversized = makeSampleState({
      issues: Array.from({ length: MAX_SNAPSHOT_ITEMS + 1 }, (_, i) => makeIssue({ id: i + 1 })),
    });

    void writeSnapshot(oversized, "alice", "immediate");
    void writeSnapshot(oversized, "alice", "immediate");
    void writeSnapshot(oversized, "alice", "debounced");
    await flushSnapshot();
    expect(deleteCount).toBe(1);

    void writeSnapshot(makeSampleState(), "alice", "immediate");
    await flushSnapshot();
    void writeSnapshot(oversized, "alice", "immediate");
    await flushSnapshot();
    expect(deleteCount).toBe(2);
  });

  it("orders the over-cap discard after an under-cap put that is already in flight", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let releasePut!: () => void;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const putCount = await installPutCounter(putGate);
    const { writeSnapshot, flushSnapshot, loadSnapshot, MAX_SNAPSHOT_ITEMS } = await import(
      "../../src/app/lib/dashboard-snapshot"
    );

    void writeSnapshot(makeSampleState(), "alice", "debounced");
    const inFlight = flushSnapshot();
    await vi.waitFor(() => expect(putCount()).toBe(1));

    const oversizedIssues = Array.from({ length: MAX_SNAPSHOT_ITEMS + 1 }, (_, i) =>
      makeIssue({ id: i + 1 }),
    );
    void writeSnapshot(makeSampleState({ issues: oversizedIssues }), "alice", "immediate");

    releasePut();
    await inFlight;
    await flushSnapshot();

    expect(await loadSnapshot("alice")).toBeNull();
  });

  it("discards the stored snapshot and any pending under-cap write when a later write exceeds MAX_SNAPSHOT_ITEMS", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { writeSnapshot, flushSnapshot, loadSnapshot, MAX_SNAPSHOT_ITEMS, DEBOUNCE_MS } =
      await import("../../src/app/lib/dashboard-snapshot");

    void writeSnapshot(makeSampleState(), "alice", "immediate");
    await flushSnapshot();
    expect(await loadSnapshot("alice")).not.toBeNull();

    const oversizedIssues = Array.from({ length: MAX_SNAPSHOT_ITEMS + 1 }, (_, i) =>
      makeIssue({ id: i + 1 }),
    );

    vi.useFakeTimers({ shouldAdvanceTime: true });
    void writeSnapshot(
      makeSampleState({ issues: [makeIssue({ id: 2, title: "Pending" })] }),
      "alice",
      "debounced",
    );
    void writeSnapshot(makeSampleState({ issues: oversizedIssues }), "alice", "immediate");

    // The pending debounced timer is cancelled and no new timer is scheduled
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 1_000);
    vi.useRealTimers();
    await flushSnapshot();

    expect(await loadSnapshot("alice")).toBeNull();
  });

  it("flushes a pending debounced snapshot when document visibilitychange transitions to hidden (and ignores visible)", async () => {
    const { writeSnapshot, loadSnapshot } = await import("../../src/app/lib/dashboard-snapshot");

    void writeSnapshot(
      makeSampleState({ issues: [makeIssue({ id: 99, title: "Hidden flush" })] }),
      "alice",
      "debounced",
    );

    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(await loadSnapshot("alice")).toBeNull();

    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));

    await vi.waitFor(async () => {
      const snap = await loadSnapshot("alice");
      expect(snap).not.toBeNull();
      expect(snap!.issues[0]?.id).toBe(99);
    });
  });

  it("pushes a single warning notification and does not throw on IDB quota error", async () => {
    vi.resetModules();
    const idb = await import("idb");
    vi.spyOn(console, "warn").mockImplementation(() => {});

    vi.mocked(idb.openDB).mockImplementation(async (...args: Parameters<typeof idbHoisted.realOpenDB>) => {
      const db = await idbHoisted.realOpenDB(...args);
      spyReadwriteStorePut(db, () =>
        Promise.reject(new DOMException("QuotaExceededError", "QuotaExceededError")),
      );
      return db;
    });

    const { writeSnapshot, flushSnapshot } = await import("../../src/app/lib/dashboard-snapshot");
    void writeSnapshot(makeSampleState(), "alice", "immediate");

    await expect(flushSnapshot()).resolves.toBeUndefined();
    expect(mockPushNotification).toHaveBeenCalledTimes(1);
    expect(mockPushNotification).toHaveBeenCalledWith(
      "snapshot:write",
      expect.stringContaining("storage may be full"),
      "warning",
    );
  });

  it("returns Promise<boolean> resolving true only after IDB put commits and false when dropped or failed", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { writeSnapshot, clearSnapshot, flushSnapshot, MAX_SNAPSHOT_ITEMS } = await import(
      "../../src/app/lib/dashboard-snapshot"
    );

    // Missing login -> false
    await expect(writeSnapshot(makeSampleState(), "", "immediate")).resolves.toBe(false);

    // Committed immediate write -> true
    await expect(writeSnapshot(makeSampleState(), "alice", "immediate")).resolves.toBe(true);

    // Over MAX_SNAPSHOT_ITEMS -> false
    const oversized = makeSampleState({
      issues: Array.from({ length: MAX_SNAPSHOT_ITEMS + 1 }, (_, i) => makeIssue({ id: i + 1 })),
    });
    await expect(writeSnapshot(oversized, "alice", "immediate")).resolves.toBe(false);
    await flushSnapshot();

    // Coalesced debounced writes -> first resolves false, second resolves true
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const first = writeSnapshot(
      makeSampleState({ issues: [makeIssue({ id: 1 })] }),
      "alice",
      "debounced",
    );
    const second = writeSnapshot(
      makeSampleState({ issues: [makeIssue({ id: 2 })] }),
      "alice",
      "debounced",
    );
    await expect(first).resolves.toBe(false);
    vi.useRealTimers();
    await flushSnapshot();
    await expect(second).resolves.toBe(true);

    // Cancelled by clearSnapshot -> false
    const cancelled = writeSnapshot(makeSampleState(), "alice", "debounced");
    await clearSnapshot();
    await expect(cancelled).resolves.toBe(false);

    // IDB put error -> false
    vi.resetModules();
    const idb = await import("idb");
    vi.mocked(idb.openDB).mockImplementation(async (...args: Parameters<typeof idbHoisted.realOpenDB>) => {
      const db = await idbHoisted.realOpenDB(...args);
      spyReadwriteStorePut(db, () =>
        Promise.reject(new DOMException("QuotaExceededError", "QuotaExceededError")),
      );
      return db;
    });
    const freshMod = await import("../../src/app/lib/dashboard-snapshot");
    await expect(freshMod.writeSnapshot(makeSampleState(), "alice", "immediate")).resolves.toBe(false);
    warnSpy.mockRestore();
  });

  it("DOM-001 / STRUCT-C05: coalesced debounced onto pending immediate resolves both to true; debounced superseding debounced resolves first to false", async () => {
    const putCount = await installPutCounter();
    const { writeSnapshot, loadSnapshot, DEBOUNCE_MS } = await import(
      "../../src/app/lib/dashboard-snapshot"
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });

    // debounced coalescing onto an already-pending immediate resolves BOTH to true
    const immediatePromise = writeSnapshot(
      makeSampleState({ issues: [makeIssue({ id: 10, title: "Immediate" })] }),
      "alice",
      "immediate",
    );
    const coalescedDebouncedPromise = writeSnapshot(
      makeSampleState({ issues: [makeIssue({ id: 11, title: "Debounced coalesced" })] }),
      "alice",
      "debounced",
    );

    await vi.advanceTimersByTimeAsync(10);
    await expect(immediatePromise).resolves.toBe(true);
    await expect(coalescedDebouncedPromise).resolves.toBe(true);
    expect(putCount()).toBe(1);
    expect((await loadSnapshot("alice"))?.issues.map((i) => i.id)).toEqual([11]);

    // debounced superseding debounced still resolves the first to false and second to true
    const debouncedFirst = writeSnapshot(
      makeSampleState({ issues: [makeIssue({ id: 20, title: "First debounced" })] }),
      "alice",
      "debounced",
    );
    const debouncedSecond = writeSnapshot(
      makeSampleState({ issues: [makeIssue({ id: 21, title: "Second debounced" })] }),
      "alice",
      "debounced",
    );

    await expect(debouncedFirst).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);
    await expect(debouncedSecond).resolves.toBe(true);
    expect(putCount()).toBe(2);
    expect((await loadSnapshot("alice"))?.issues.map((i) => i.id)).toEqual([21]);
  });

  it("STRUCT-C02: clearSnapshotIfLogin deletes matching login (case-insensitively) and preserves a different user's snapshot", async () => {
    const { writeSnapshot, loadSnapshot, clearSnapshotIfLogin } = await import(
      "../../src/app/lib/dashboard-snapshot"
    );

    await expect(writeSnapshot(makeSampleState(), "Bob", "immediate")).resolves.toBe(true);
    expect(await loadSnapshot("bob")).not.toBeNull();

    // Non-matching login preserves Bob's snapshot in IndexedDB
    await clearSnapshotIfLogin("alice");
    expect(await loadSnapshot("bob")).not.toBeNull();

    // Empty login preserves Bob's snapshot
    await clearSnapshotIfLogin("");
    expect(await loadSnapshot("bob")).not.toBeNull();

    // Case-insensitive match deletes Bob's snapshot
    await clearSnapshotIfLogin("bOb");
    expect(await loadSnapshot("bob")).toBeNull();
  });
});
