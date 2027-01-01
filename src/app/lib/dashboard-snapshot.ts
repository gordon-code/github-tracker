import { openDB, type IDBPDatabase } from "idb";
import { pushNotification } from "./errors";
import type { Issue, PullRequest, WorkflowRun } from "../services/api";

const DB_NAME = "github-tracker-snapshot";
const DB_VERSION = 1;
const STORE_NAME = "snapshot";
const RECORD_KEY = "current";
const META_KEY = "meta";

export const MAX_SNAPSHOT_ITEMS = 5_000;
export const DEBOUNCE_MS = 5_000;

// Bump only for breaking item-schema changes (renames, type changes); records with a
// different version are discarded on load. Additive optional fields don't require a
// bump — missing fields deserialize as undefined.
const SNAPSHOT_VERSION = 1;

try {
  if (typeof localStorage !== "undefined") {
    localStorage.removeItem?.("github-tracker:dashboard");
  }
} catch {
  // Ignore storage errors in restricted environments
}

export interface RefreshScope {
  /** Repositories queried by this complete refresh (selectedRepos ∪ upstreamRepos). */
  repos: string[];
  /** Canonical fingerprint of userLogin, trackedUsers (login:type), and monitoredRepos. */
  searchKey: string;
  /** Wall-clock timestamp (ms) captured before the fetch started. */
  startedAt: number;
  /** Filtered-search pins verified closed by this refresh, shared with followers. */
  closedPinKeys?: string[];
}

export interface DashboardSnapshotState {
  issues: Issue[];
  pullRequests: PullRequest[];
  workflowRuns: WorkflowRun[];
  lastRefreshedAt: Date | null;
  /** Used for ordering even when a partial refresh has no clean scope. */
  refreshStartedAt?: number;
  /** The issues/PRs came from a truncated search, so open items may be missing. */
  resultsTruncated?: boolean;
  /** The refresh behind this data failed in part, so open items may be missing. */
  fetchHadErrors?: boolean;
  /** Scope and start time of the complete, error-free refresh behind this data; absent when partial or unknown. */
  cleanRefreshScope?: RefreshScope;
}

export interface DashboardSnapshot extends DashboardSnapshotState {
  _v: typeof SNAPSHOT_VERSION;
  login: string;
  savedAt: number;
}

interface SnapshotMeta {
  login: string;
  lastRefreshedAt: Date | null;
  refreshStartedAt?: number;
}

interface SnapshotDB {
  snapshot: {
    key: string;
    value: DashboardSnapshot | SnapshotMeta;
  };
}

let dbPromise: Promise<IDBPDatabase<SnapshotDB>> | null = null;
let _writeToken = 0;
let _sizeWarned = false;
// Set once an over-cap write has queued the stored-record delete; cleared by the
// next under-cap write so repeated over-cap writes don't queue redundant deletes.
let _discardQueued = false;
let _pendingTimer: ReturnType<typeof setTimeout> | null = null;
let _pendingMode: "immediate" | "debounced" | null = null;
let _pendingPayload: DashboardSnapshot | null = null;
let _pendingToken = 0;
let _pendingResolvers: Array<(committed: boolean) => void> = [];
let _inFlightMutation: Promise<void> | null = null;

function getDb(): Promise<IDBPDatabase<SnapshotDB>> {
  if (!dbPromise) {
    let currentPromise: Promise<IDBPDatabase<SnapshotDB>> | null = null;
    currentPromise = openDB<SnapshotDB>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      },
      blocking(_currentVersion, _blockedVersion, event) {
        const target = event?.target as IDBDatabase | null | undefined;
        target?.close?.();
        void currentPromise?.then((db) => db.close()).catch(() => {});
        if (dbPromise === currentPromise) {
          dbPromise = null;
        }
      },
      terminated() {
        if (dbPromise === currentPromise) {
          dbPromise = null;
        }
      },
    }).catch((err: unknown) => {
      if (dbPromise === currentPromise) {
        dbPromise = null;
      }
      throw err;
    });
    dbPromise = currentPromise;
  }
  return dbPromise;
}

function isValidKeyedArray(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        item !== null &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>).id === "number",
    )
  );
}

function parseRefreshScope(value: unknown): RefreshScope | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (
    !Array.isArray(raw.repos) ||
    !raw.repos.every((item) => typeof item === "string") ||
    typeof raw.searchKey !== "string" ||
    typeof raw.startedAt !== "number" ||
    !Number.isFinite(raw.startedAt) ||
    raw.startedAt < 0
  ) {
    return undefined;
  }
  const keys = raw.closedPinKeys;
  return {
    repos: [...raw.repos], searchKey: raw.searchKey, startedAt: raw.startedAt,
    ...(Array.isArray(keys) && keys.every((key) => typeof key === "string") ? { closedPinKeys: [...keys] } : {}),
  };
}

function parseStart(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function pickCompletenessFlags(
  source: { refreshStartedAt?: unknown; resultsTruncated?: unknown; fetchHadErrors?: unknown; cleanRefreshScope?: unknown },
): Pick<DashboardSnapshotState, "refreshStartedAt" | "resultsTruncated" | "fetchHadErrors" | "cleanRefreshScope"> {
  const resultsTruncated = source.resultsTruncated === true;
  const fetchHadErrors = source.fetchHadErrors === true;
  const cleanRefreshScope = !resultsTruncated && !fetchHadErrors ? parseRefreshScope(source.cleanRefreshScope) : undefined;
  return {
    refreshStartedAt: cleanRefreshScope?.startedAt ?? parseStart(source.refreshStartedAt),
    ...(resultsTruncated ? { resultsTruncated: true } : {}),
    ...(fetchHadErrors ? { fetchHadErrors: true } : {}),
    ...(cleanRefreshScope ? { cleanRefreshScope } : {}),
  };
}

function parseTimestampMs(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof value === "string") {
    const ms = new Date(value).getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

function isStoredSnapshotNewer(
  existing: Record<string, unknown> | DashboardSnapshot | undefined,
  payload: DashboardSnapshot,
): boolean {
  if (!existing || typeof existing.login !== "string") return false;
  if (existing.login.toLowerCase() !== payload.login.toLowerCase()) return false;
  const existingStart = parseStart(existing.refreshStartedAt) ?? parseRefreshScope(existing.cleanRefreshScope)?.startedAt;
  if (existingStart !== undefined && payload.refreshStartedAt !== undefined) {
    return existingStart > payload.refreshStartedAt;
  }
  const existingMs = parseTimestampMs(existing.lastRefreshedAt);
  if (existingMs === null) return false;
  const incomingMs = parseTimestampMs(payload.lastRefreshedAt);
  if (incomingMs === null) return true;
  return existingMs > incomingMs;
}

function buildSnapshotPayload(state: DashboardSnapshotState, login: string): DashboardSnapshot {
  return {
    _v: SNAPSHOT_VERSION,
    login,
    savedAt: Date.now(),
    // Copied: the caller's arrays are live and can change before the write flushes,
    // which would pair newer items with the completeness flags captured below.
    issues: [...state.issues],
    pullRequests: [...state.pullRequests],
    workflowRuns: [...state.workflowRuns],
    lastRefreshedAt: state.lastRefreshedAt,
    ...pickCompletenessFlags(state),
  };
}

export async function loadSnapshot(login: string): Promise<DashboardSnapshot | null> {
  if (typeof indexedDB === "undefined" || !login) {
    return null;
  }
  try {
    const db = await getDb();
    const raw = (await db.get(STORE_NAME, RECORD_KEY)) as unknown;
    if (!raw || typeof raw !== "object") {
      return null;
    }
    const record = raw as Record<string, unknown>;
    if (record._v !== SNAPSHOT_VERSION) {
      return null;
    }
    if (
      typeof record.login !== "string" ||
      record.login.toLowerCase() !== login.toLowerCase()
    ) {
      return null;
    }
    if (record.savedAt !== undefined && typeof record.savedAt !== "number") {
      return null;
    }
    if (
      !isValidKeyedArray(record.issues) ||
      !isValidKeyedArray(record.pullRequests) ||
      !isValidKeyedArray(record.workflowRuns)
    ) {
      return null;
    }
    let lastRefreshedAt: Date | null = null;
    if (record.lastRefreshedAt !== null) {
      const ms = parseTimestampMs(record.lastRefreshedAt);
      if (ms === null) return null;
      lastRefreshedAt = record.lastRefreshedAt instanceof Date ? record.lastRefreshedAt : new Date(ms);
    }

    return {
      _v: SNAPSHOT_VERSION,
      login: record.login,
      savedAt: typeof record.savedAt === "number" ? record.savedAt : 0,
      issues: record.issues as Issue[],
      pullRequests: record.pullRequests as PullRequest[],
      workflowRuns: record.workflowRuns as WorkflowRun[],
      lastRefreshedAt,
      ...pickCompletenessFlags(record),
    };
  } catch (err) {
    console.warn("[dashboard-snapshot] Failed to load dashboard snapshot:", err);
    return null;
  }
}

async function performWrite(payload: DashboardSnapshot, token: number): Promise<boolean> {
  if (token !== _writeToken) return false;
  try {
    const db = await getDb();
    if (token !== _writeToken) return false;
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.done.catch(() => {});
    const meta = (await tx.store.get(META_KEY)) as Record<string, unknown> | undefined;
    const existing = meta ?? ((await tx.store.get(RECORD_KEY)) as Record<string, unknown> | undefined);
    if (token !== _writeToken || isStoredSnapshotNewer(existing, payload)) {
      await tx.done;
      return false;
    }
    await tx.store.put(payload, RECORD_KEY);
    await tx.store.put({
      login: payload.login, lastRefreshedAt: payload.lastRefreshedAt, refreshStartedAt: payload.refreshStartedAt,
    }, META_KEY);
    await tx.done;
    return token === _writeToken;
  } catch (err) {
    console.warn("[dashboard-snapshot] Failed to write dashboard snapshot:", err);
    pushNotification(
      "snapshot:write",
      "Dashboard snapshot write failed — storage may be full",
      "warning",
    );
    return false;
  }
}

async function deleteSnapshotRecords(db: IDBPDatabase<SnapshotDB>): Promise<void> {
  const tx = db.transaction(STORE_NAME, "readwrite");
  tx.done.catch(() => {});
  await tx.store.delete(RECORD_KEY);
  await tx.store.delete(META_KEY);
  await tx.done;
}

async function performDelete(token: number): Promise<void> {
  if (token !== _writeToken) return;
  try {
    const db = await getDb();
    if (token !== _writeToken) return;
    await deleteSnapshotRecords(db);
  } catch (err) {
    console.warn("[dashboard-snapshot] Failed to discard dashboard snapshot:", err);
  }
}

// Serializes IDB mutations so each runs after the previously queued one settles.
function enqueueMutation(task: () => Promise<void>): Promise<void> {
  const previousMutation = _inFlightMutation;
  const mutationPromise = (async () => {
    if (previousMutation) {
      await previousMutation;
    }
    await task();
  })().finally(() => {
    if (_inFlightMutation === mutationPromise) {
      _inFlightMutation = null;
    }
  });
  _inFlightMutation = mutationPromise;
  return mutationPromise;
}

function resolvePendingFalse(): void {
  const resolvers = _pendingResolvers;
  _pendingResolvers = [];
  for (const resolve of resolvers) {
    resolve(false);
  }
}

function cancelPendingWrite(): void {
  if (_pendingTimer !== null) {
    clearTimeout(_pendingTimer);
    _pendingTimer = null;
  }
  _pendingMode = null;
  _pendingPayload = null;
  resolvePendingFalse();
}

function flushPending(): Promise<void> {
  if (_pendingTimer !== null) {
    clearTimeout(_pendingTimer);
    _pendingTimer = null;
  }
  _pendingMode = null;
  const payload = _pendingPayload;
  const token = _pendingToken;
  const resolvers = _pendingResolvers;
  _pendingPayload = null;
  _pendingResolvers = [];
  if (!payload || token !== _writeToken) {
    for (const resolve of resolvers) {
      resolve(false);
    }
    return _inFlightMutation ?? Promise.resolve();
  }
  return enqueueMutation(async () => {
    let committed = false;
    try {
      committed = await performWrite(payload, token);
    } finally {
      for (const resolve of resolvers) {
        resolve(committed);
      }
    }
  });
}

export function writeSnapshot(
  state: DashboardSnapshotState,
  login: string,
  mode: "immediate" | "debounced",
): Promise<boolean> {
  if (typeof indexedDB === "undefined" || !login) {
    return Promise.resolve(false);
  }
  const totalItems =
    state.issues.length + state.pullRequests.length + state.workflowRuns.length;
  if (totalItems > MAX_SNAPSHOT_ITEMS) {
    if (!_sizeWarned) {
      _sizeWarned = true;
      console.warn(
        `[dashboard-snapshot] Snapshot exceeds ${MAX_SNAPSHOT_ITEMS} items (${totalItems}); skipping write and discarding stored snapshot`,
      );
    }
    // Drop any queued under-cap payload and remove the stored record so a reload
    // never restores data older than the current dashboard.
    cancelPendingWrite();
    if (!_discardQueued) {
      _discardQueued = true;
      const deleteToken = _writeToken;
      void enqueueMutation(() => performDelete(deleteToken));
    }
    return Promise.resolve(false);
  }

  const payload = buildSnapshotPayload(state, login);
  if (_pendingPayload && isStoredSnapshotNewer(_pendingPayload, payload)) return Promise.resolve(false);

  _discardQueued = false;
  const coalesceOntoImmediate =
    mode === "debounced" && _pendingMode === "immediate" && _pendingTimer !== null;
  if (!coalesceOntoImmediate) {
    resolvePendingFalse();
  }
  const capturedToken = _writeToken;
  const commitPromise = new Promise<boolean>((resolve) => {
    _pendingResolvers.push(resolve);
  });
  _pendingPayload = payload;
  _pendingToken = capturedToken;

  if (coalesceOntoImmediate) {
    return commitPromise;
  }
  if (_pendingTimer !== null) {
    clearTimeout(_pendingTimer);
  }
  _pendingMode = mode;
  _pendingTimer = setTimeout(() => {
    _pendingTimer = null;
    _pendingMode = null;
    void flushPending();
  }, mode === "immediate" ? 0 : DEBOUNCE_MS);

  return commitPromise;
}

export function flushSnapshot(): Promise<void> {
  return flushPending();
}

/**
 * Clears any pending or persisted dashboard snapshot.
 * Invariant: only called from the auth.ts paths that also increment identityEpoch
 * (clearAuth, expireToken, clearIdentityData, and the cross-tab identity-switch reload).
 */
export function clearSnapshot(): Promise<void> {
  cancelPendingWrite();
  _writeToken++;
  _sizeWarned = false;
  _discardQueued = false;

  if (typeof indexedDB === "undefined") {
    return Promise.resolve();
  }

  return enqueueMutation(async () => {
    try {
      const db = await getDb();
      await deleteSnapshotRecords(db);
    } catch (err) {
      console.warn("[dashboard-snapshot] Failed to clear dashboard snapshot:", err);
    }
  });
}

/**
 * Login-scoped snapshot clear for passive cross-tab `cleared` broadcasts so a
 * delayed message can never delete a newly signed-in user's snapshot.
 */
export function clearSnapshotIfLogin(login: string): Promise<void> {
  cancelPendingWrite();
  _writeToken++;
  _discardQueued = false;

  if (typeof indexedDB === "undefined" || !login) {
    return Promise.resolve();
  }

  const targetLower = login.toLowerCase();
  return enqueueMutation(async () => {
    try {
      const db = await getDb();
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.done.catch(() => {});
      const meta = (await tx.store.get(META_KEY)) as unknown;
      const raw = meta ?? ((await tx.store.get(RECORD_KEY)) as unknown);
      if (
        raw &&
        typeof raw === "object" &&
        typeof (raw as Record<string, unknown>).login === "string" &&
        ((raw as Record<string, unknown>).login as string).toLowerCase() === targetLower
      ) {
        await tx.store.delete(RECORD_KEY);
        await tx.store.delete(META_KEY);
      }
      await tx.done;
    } catch (err) {
      console.warn("[dashboard-snapshot] Failed to clear dashboard snapshot:", err);
    }
  });
}

if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      void flushSnapshot();
    }
  });
}
