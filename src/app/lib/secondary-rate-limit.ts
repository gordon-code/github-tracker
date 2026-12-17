/**
 * GitHub secondary (abuse) rate-limit cooldowns, tracked separately for the
 * GraphQL and REST APIs so a GraphQL search limit doesn't stall cheap REST
 * polling (and vice versa).
 */
export type SecondaryRateLimitScope = "graphql" | "rest";

export const DEFAULT_SECONDARY_RATE_LIMIT_COOLDOWN_MS = 60_000;
/** Ceiling for exponential backoff when GitHub sends no Retry-After header. */
export const MAX_BACKOFF_COOLDOWN_MS = 15 * 60_000;

interface ScopeState {
  untilMs: number;
  /** Consecutive cooldown episodes without an intervening successful request. */
  streak: number;
  /** Monotonic count of recorded hits; never reset (callers compare snapshots). */
  trips: number;
}

const _scopes: Record<SecondaryRateLimitScope, ScopeState> = {
  graphql: { untilMs: 0, streak: 0, trips: 0 },
  rest: { untilMs: 0, streak: 0, trips: 0 },
};

type CooldownChangeListener = (scope: SecondaryRateLimitScope, untilMs: number) => void;
const _cooldownListeners = new Set<CooldownChangeListener>();

/** Subscribes to cooldown activations and extensions for either scope. */
export function onSecondaryRateLimitChange(listener: CooldownChangeListener): () => void {
  _cooldownListeners.add(listener);
  return () => {
    _cooldownListeners.delete(listener);
  };
}

/**
 * sessionStorage key holding each scope's cooldown end and backoff streak, so a
 * page reload in the same tab still honors GitHub's wait.
 */
export const SECONDARY_RATE_LIMIT_STORAGE_KEY = "github-tracker:secondary-rate-limit";

/** Fingerprint (32-bit FNV-1a) of the token the persisted cooldown belongs to. */
let _owner: string | null = null;

function fingerprint(token: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16);
}

function persist(): void {
  try {
    const active = Object.values(_scopes).some((s) => s.untilMs > Date.now() || s.streak > 0);
    if (!active) {
      sessionStorage.removeItem(SECONDARY_RATE_LIMIT_STORAGE_KEY);
      return;
    }
    const snapshot = {
      owner: _owner,
      graphql: { untilMs: _scopes.graphql.untilMs, streak: _scopes.graphql.streak },
      rest: { untilMs: _scopes.rest.untilMs, streak: _scopes.rest.streak },
    };
    sessionStorage.setItem(SECONDARY_RATE_LIMIT_STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // Storage unavailable (private mode, quota) — cooldowns stay in memory only.
  }
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Restores persisted cooldowns; malformed or unreadable entries are ignored. */
export function restoreSecondaryRateLimit(): void {
  try {
    const raw = sessionStorage.getItem(SECONDARY_RATE_LIMIT_STORAGE_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return;
    const owner = (parsed as Record<string, unknown>).owner;
    _owner = typeof owner === "string" ? owner : null;
    for (const scope of ["graphql", "rest"] as const) {
      const entry = (parsed as Record<string, unknown>)[scope];
      if (!entry || typeof entry !== "object") continue;
      const { untilMs, streak } = entry as { untilMs?: unknown; streak?: unknown };
      if (isNonNegativeFinite(untilMs) && isNonNegativeFinite(streak) && Number.isInteger(streak)) {
        _scopes[scope].untilMs = untilMs;
        _scopes[scope].streak = streak;
      }
    }
  } catch {
    // Unreadable or corrupt storage — start without a cooldown.
  }
}

restoreSecondaryRateLimit();

/**
 * Binds cooldowns to the active token. A cooldown restored from sessionStorage for
 * a different token (another tab signed in as someone else) is discarded.
 */
export function setSecondaryRateLimitOwner(token: string): void {
  const next = fingerprint(token);
  if (_owner !== null && _owner !== next) resetSecondaryRateLimit();
  _owner = next;
  persist();
}

type HeaderBag = Record<string, string | number | undefined>;

function readHeader(err: object, name: string): string | undefined {
  const e = err as { response?: { headers?: HeaderBag }; headers?: HeaderBag };
  // RequestError stores headers on err.response.headers; GraphqlResponseError stores them on err.headers.
  const raw = e.response?.headers?.[name] ?? e.headers?.[name];
  return raw === undefined ? undefined : String(raw);
}

/** Returns true when a message describes a GitHub secondary rate limit. */
export function isSecondaryRateLimitMessage(message: string): boolean {
  return /\bsecondary rate\b/i.test(message);
}

/**
 * Returns true when an error represents a GitHub secondary (abuse) rate limit:
 * a message mentioning "secondary rate", or HTTP 429 that isn't primary-quota
 * exhaustion (`x-ratelimit-remaining: 0`).
 */
export function isSecondaryRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { status?: unknown; message?: unknown; response?: { status?: unknown } };
  if (typeof e.message === "string" && isSecondaryRateLimitMessage(e.message)) return true;
  if (e.status === 429 || e.response?.status === 429) {
    return readHeader(err, "x-ratelimit-remaining") !== "0";
  }
  return false;
}

/** Extracts numeric Retry-After seconds from an Octokit RequestError or GraphqlResponseError. */
export function extractRetryAfterSeconds(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const raw = readHeader(err, "retry-after");
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Activates or extends the cooldown for `scope`. A server Retry-After is honored
 * as sent; without one, each new cooldown episode doubles from 60s up to
 * MAX_BACKOFF_COOLDOWN_MS. Hits that land while the scope is already cooling
 * (concurrent in-flight requests) don't escalate the backoff.
 */
export function recordSecondaryRateLimit(scope: SecondaryRateLimitScope, retryAfterSec?: number): void {
  const state = _scopes[scope];
  const now = Date.now();
  if (now >= state.untilMs) state.streak++;
  state.trips++;
  const delayMs =
    retryAfterSec != null && Number.isFinite(retryAfterSec) && retryAfterSec > 0
      ? retryAfterSec * 1000
      : Math.min(DEFAULT_SECONDARY_RATE_LIMIT_COOLDOWN_MS * 2 ** (state.streak - 1), MAX_BACKOFF_COOLDOWN_MS);
  const prevUntil = state.untilMs;
  state.untilMs = Math.max(state.untilMs, now + delayMs);
  persist();
  if (state.untilMs > prevUntil) {
    for (const listener of _cooldownListeners) {
      try {
        listener(scope, state.untilMs);
      } catch {
        /* never break callers */
      }
    }
  }
}

/** Clears the backoff streak for `scope` once a request succeeds outside a cooldown. */
export function noteRequestSucceeded(scope: SecondaryRateLimitScope): void {
  const state = _scopes[scope];
  if (state.streak !== 0 && Date.now() >= state.untilMs) {
    state.streak = 0;
    persist();
  }
}

export function isSecondaryRateLimited(scope: SecondaryRateLimitScope): boolean {
  return Date.now() < _scopes[scope].untilMs;
}

export function getSecondaryRateLimitRemainingMs(scope: SecondaryRateLimitScope): number {
  return Math.max(0, _scopes[scope].untilMs - Date.now());
}

/**
 * Monotonic count of recorded secondary-rate-limit hits for `scope` (detects
 * fetch cycles interrupted by a cooldown). Not cleared by resetSecondaryRateLimit.
 */
export function getSecondaryRateLimitTripCount(scope: SecondaryRateLimitScope): number {
  return _scopes[scope].trips;
}

/** Clears every scope's cooldown and backoff streak (identity or token change only). */
export function resetSecondaryRateLimit(): void {
  for (const state of Object.values(_scopes)) {
    state.untilMs = 0;
    state.streak = 0;
  }
  _owner = null;
  persist();
}
