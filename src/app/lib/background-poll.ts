import { createSignal } from "solid-js";
import * as z from "zod/mini";

export const SYNC_CHANNEL_NAME = "github-tracker:sync";
export const LEADER_LOCK_NAME = "github-tracker:leader";
export const HEARTBEAT_INTERVAL_MS = 60_000;
export const MAX_MESSAGE_BYTES = 96 * 1024;
export const MAX_SEEN_IDS = 1_500;
export const MAX_MESSAGES_PER_SECOND = 10;

const WATCHDOG_RECHECK_MS = 30_000;
const RATE_WINDOW_MS = 1_000;

const NonEmptyStringSchema = z.string().check(z.minLength(1), z.maxLength(256));
const textEncoder = new TextEncoder();
const FiniteNumberSchema = z.number().check(z.refine((n) => Number.isFinite(n)));
const SeenIdListSchema = z.array(z.int()).check(z.maxLength(MAX_SEEN_IDS));

export const SyncMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("heartbeat"),
    login: NonEmptyStringSchema,
    at: FiniteNumberSchema,
  }),
  z.object({
    type: z.literal("seen"),
    login: NonEmptyStringSchema,
    issueIds: SeenIdListSchema,
    prIds: SeenIdListSchema,
    runIds: SeenIdListSchema,
  }),
  z.object({
    type: z.literal("refreshed"),
    login: NonEmptyStringSchema,
    at: FiniteNumberSchema,
  }),
  z.object({
    type: z.literal("cleared"),
    prevLogin: NonEmptyStringSchema,
  }),
]);

export type SyncMessage = z.infer<typeof SyncMessageSchema>;

export interface LeaderElectionOptions {
  onBecomeLeader?: () => void;
  onLoseLeader?: () => void;
  getHeartbeatTimeoutMs: () => number;
  getLogin: () => string | undefined;
  getLastKnownLogin?: () => string | undefined;
  isWatchdogEligible: () => boolean;
}

export interface BackgroundPollController {
  isLeader: () => boolean;
  startLeaderElection: (options: LeaderElectionOptions) => () => void;
  broadcast: (msg: SyncMessage) => void;
  onMessage: (handler: (msg: SyncMessage) => void) => () => void;
  _rebindChannelForTests: () => void;
  _resetForTests: () => void;
}

interface LockRequestState {
  granted: boolean;
  selfAbortedForSteal: boolean;
  releasedByOwner: boolean;
  release: (() => void) | null;
  abortController: AbortController | null;
}

function getLockManager(): LockManager | undefined {
  if (typeof navigator === "undefined") return undefined;
  return navigator.locks;
}

export function createBackgroundPollController(): BackgroundPollController {
  const [isLeader, setIsLeader] = createSignal(false);

  // Channel has controller/module lifetime — opened lazily and never closed by stop()
  // so module-scope handlers survive route unmount/remount and cleared can still be sent.
  let channel: BroadcastChannel | null = null;
  const handlers = new Set<(msg: SyncMessage) => void>();
  const recentMessageTimestamps: number[] = [];

  // Login getters persist across stop() so module-scope onMessage handlers keep
  // enforcing identity filtering while unmounted (e.g. on Settings).
  let activeGetLogin: (() => string | undefined) | null = null;
  let activeGetLastKnownLogin: (() => string | undefined) | null = null;

  let activeOptions: LeaderElectionOptions | null = null;
  let activeStop: (() => void) | null = null;
  let loggedNoLocks = false;

  // Per-election state updated inside startLeaderElection
  let electionStopped = true;
  let inBfcache = false;
  let activeRequest: LockRequestState | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let lastHeartbeatAt = 0;
  let eligibleSince: number | null = null;

  function clearHeartbeatTimer(): void {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function clearWatchdogTimer(): void {
    if (watchdogTimer !== null) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
  }

  function sendHeartbeat(): void {
    const login = activeOptions?.getLogin();
    if (!login) return;
    broadcast({ type: "heartbeat", login, at: Date.now() });
  }

  function startHeartbeatLoop(): void {
    clearHeartbeatTimer();
    if (electionStopped || inBfcache || !isLeader()) return;
    sendHeartbeat();
    heartbeatTimer = setInterval(() => {
      if (electionStopped || inBfcache || !isLeader()) {
        clearHeartbeatTimer();
        return;
      }
      sendHeartbeat();
    }, HEARTBEAT_INTERVAL_MS);
  }

  function matchesIdentity(msg: SyncMessage): boolean {
    const currentLogin = activeGetLogin?.();
    if (msg.type === "cleared") {
      const matchLogin = currentLogin || activeGetLastKnownLogin?.();
      if (!matchLogin) return false;
      return msg.prevLogin.toLowerCase() === matchLogin.toLowerCase();
    }
    if (!currentLogin) return false;
    return msg.login.toLowerCase() === currentLogin.toLowerCase();
  }

  function handleRawMessage(event: MessageEvent): void {
    const now = Date.now();
    while (recentMessageTimestamps.length > 0) {
      const oldest = recentMessageTimestamps[0];
      if (oldest === undefined || now - oldest < RATE_WINDOW_MS) break;
      recentMessageTimestamps.shift();
    }
    if (recentMessageTimestamps.length >= MAX_MESSAGES_PER_SECOND) {
      return;
    }
    recentMessageTimestamps.push(now);

    let serialized: string;
    try {
      serialized = JSON.stringify(event.data);
    } catch {
      return;
    }
    if (
      typeof serialized !== "string" ||
      serialized.length > MAX_MESSAGE_BYTES ||
      textEncoder.encode(serialized).byteLength > MAX_MESSAGE_BYTES
    ) {
      return;
    }

    const parsed = SyncMessageSchema.safeParse(event.data);
    if (!parsed.success) {
      return;
    }

    const msg = parsed.data;
    if (!matchesIdentity(msg)) {
      return;
    }

    if (msg.type === "heartbeat" && !isLeader()) {
      lastHeartbeatAt = now;
    }

    for (const handler of Array.from(handlers)) {
      try {
        handler(msg);
      } catch (err) {
        console.warn("[background-poll] Sync message handler failed:", err);
      }
    }
  }

  function ensureChannel(): BroadcastChannel | null {
    if (channel) return channel;
    if (typeof BroadcastChannel === "undefined") return null;
    try {
      const ch = new BroadcastChannel(SYNC_CHANNEL_NAME);
      ch.addEventListener("message", handleRawMessage);
      channel = ch;
      return ch;
    } catch {
      return null;
    }
  }

  function broadcast(msg: SyncMessage): void {
    const ch = ensureChannel();
    if (!ch) return;
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin
      ch.postMessage(msg);
    } catch {
      // Ignore postMessage failures (e.g. structured-clone errors or closed channel)
    }
  }

  function onMessage(handler: (msg: SyncMessage) => void): () => void {
    ensureChannel();
    handlers.add(handler);
    return () => {
      handlers.delete(handler);
    };
  }

  function resolveHolder(req: LockRequestState): void {
    const resolve = req.release;
    req.release = null;
    resolve?.();
  }

  function releaseRequest(req: LockRequestState | null): void {
    if (!req) return;
    req.releasedByOwner = true;
    if (req.granted) {
      resolveHolder(req);
    } else if (req.abortController) {
      req.abortController.abort();
    }
  }

  function runHolder(req: LockRequestState): Promise<void> {
    if (electionStopped || inBfcache || activeRequest !== req) {
      return Promise.resolve();
    }
    const opts = activeOptions;
    if (!opts) return Promise.resolve();

    const holderPromise = new Promise<void>((resolve) => {
      req.release = resolve;
    });
    req.granted = true;
    clearWatchdogTimer();
    setIsLeader(true);
    if (!electionStopped && !inBfcache && !req.releasedByOwner && activeRequest === req) {
      opts.onBecomeLeader?.();
    }
    if (electionStopped || inBfcache || req.releasedByOwner || activeRequest !== req) {
      resolveHolder(req);
      return holderPromise;
    }
    startHeartbeatLoop();

    return holderPromise;
  }

  function handleRequestRejection(req: LockRequestState, err: unknown): void {
    // Self-aborted before issuing a steal: never treat as leadership loss or re-queue.
    if (req.selfAbortedForSteal) return;
    // Caller stop() or bfcache pagehide: never treat as loss or re-queue.
    if (req.releasedByOwner || electionStopped || inBfcache) return;

    if (req.granted) {
      // Per Web Locks spec, steal rejects the incumbent's request() promise with AbortError.
      if (activeRequest === req) {
        activeRequest = null;
      }
      resolveHolder(req);
      clearHeartbeatTimer();
      setIsLeader(false);
      const opts = activeOptions;
      opts?.onLoseLeader?.();
      if (!electionStopped && !inBfcache && opts) {
        lastHeartbeatAt = Date.now();
        eligibleSince = opts.isWatchdogEligible() ? Date.now() : null;
        requestNormalLock();
        scheduleWatchdog();
      }
      return;
    }

    const isAbort =
      (err instanceof DOMException && err.name === "AbortError") ||
      (typeof err === "object" && err !== null && (err as { name?: unknown }).name === "AbortError");
    if (!isAbort) {
      console.warn("[background-poll] Lock request failed:", err);
    }
    if (activeRequest === req) {
      activeRequest = null;
      if (isAbort) {
        requestNormalLock();
      }
      scheduleWatchdog();
    }
  }

  function requestNormalLock(): void {
    const locks = getLockManager();
    if (!locks || electionStopped || inBfcache) return;

    const ac = new AbortController();
    const req: LockRequestState = {
      granted: false,
      selfAbortedForSteal: false,
      releasedByOwner: false,
      release: null,
      abortController: ac,
    };
    activeRequest = req;

    try {
      const promise = locks.request(
        LEADER_LOCK_NAME,
        { mode: "exclusive", signal: ac.signal },
        () => runHolder(req),
      );
      void promise.catch((err: unknown) => {
        handleRequestRejection(req, err);
      });
    } catch (err) {
      handleRequestRejection(req, err);
    }
  }

  function triggerSteal(): void {
    const locks = getLockManager();
    if (!locks || electionStopped || inBfcache || isLeader()) return;

    clearWatchdogTimer();

    // Abort the queued signal-bearing request first so only one lock request remains.
    if (activeRequest && !activeRequest.granted) {
      const prev = activeRequest;
      prev.selfAbortedForSteal = true;
      activeRequest = null;
      prev.abortController?.abort();
    }

    const stealReq: LockRequestState = {
      granted: false,
      selfAbortedForSteal: false,
      releasedByOwner: false,
      release: null,
      abortController: null,
    };
    activeRequest = stealReq;

    try {
      // Web Locks spec forbids combining steal: true with signal or ifAvailable.
      const promise = locks.request(
        LEADER_LOCK_NAME,
        { mode: "exclusive", steal: true },
        () => runHolder(stealReq),
      );
      void promise.catch((err: unknown) => {
        handleRequestRejection(stealReq, err);
      });
    } catch (err) {
      handleRequestRejection(stealReq, err);
    }
    if (!electionStopped && !inBfcache && !isLeader() && activeRequest === stealReq) {
      lastHeartbeatAt = Date.now();
      scheduleWatchdog();
    }
  }

  function scheduleWatchdog(): void {
    clearWatchdogTimer();
    if (electionStopped || inBfcache || isLeader()) return;
    const opts = activeOptions;
    if (!opts) return;

    const timeoutMs = Math.max(0, opts.getHeartbeatTimeoutMs());
    if (!opts.isWatchdogEligible()) {
      eligibleSince = null;
      const delay = Math.min(WATCHDOG_RECHECK_MS, Math.max(1, timeoutMs));
      watchdogTimer = setTimeout(() => {
        watchdogTimer = null;
        scheduleWatchdog();
      }, delay);
      return;
    }

    const now = Date.now();
    if (eligibleSince === null) {
      eligibleSince = now;
    }
    const anchor = Math.max(lastHeartbeatAt, eligibleSince);
    const remaining = timeoutMs - (now - anchor);
    if (remaining <= 0) {
      triggerSteal();
      return;
    }

    const delay = Math.max(1, remaining);
    watchdogTimer = setTimeout(() => {
      watchdogTimer = null;
      scheduleWatchdog();
    }, delay);
  }

  function startLeaderElection(options: LeaderElectionOptions): () => void {
    if (activeStop) {
      activeStop();
    }

    activeGetLogin = options.getLogin;
    activeGetLastKnownLogin = options.getLastKnownLogin ?? null;
    activeOptions = options;
    electionStopped = false;
    inBfcache = false;
    lastHeartbeatAt = Date.now();
    eligibleSince = options.isWatchdogEligible() ? Date.now() : null;

    ensureChannel();

    const locks = getLockManager();
    const hasLocks = Boolean(locks);

    const onPageHide = (event: PageTransitionEvent): void => {
      if (!event.persisted || electionStopped) return;
      inBfcache = true;
      clearHeartbeatTimer();
      clearWatchdogTimer();
      const wasLeader = isLeader();
      const req = activeRequest;
      activeRequest = null;
      releaseRequest(req);
      if (wasLeader) {
        setIsLeader(false);
        options.onLoseLeader?.();
      }
    };

    const onPageShow = (event: PageTransitionEvent): void => {
      if (!event.persisted || electionStopped) return;
      inBfcache = false;
      if (!hasLocks) {
        if (!isLeader()) {
          setIsLeader(true);
          options.onBecomeLeader?.();
          startHeartbeatLoop();
        }
        return;
      }
      if (activeRequest !== null) return;
      lastHeartbeatAt = Date.now();
      eligibleSince = options.isWatchdogEligible() ? Date.now() : null;
      requestNormalLock();
      scheduleWatchdog();
    };

    let cleaned = false;
    const stop = (): void => {
      if (cleaned) return;
      cleaned = true;
      electionStopped = true;
      if (activeStop === stop) {
        activeStop = null;
      }
      if (activeOptions === options) {
        activeOptions = null;
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("pagehide", onPageHide);
        window.removeEventListener("pageshow", onPageShow);
      }
      clearHeartbeatTimer();
      clearWatchdogTimer();
      const req = activeRequest;
      activeRequest = null;
      releaseRequest(req);
      setIsLeader(false);
    };
    activeStop = stop;

    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", onPageHide);
      window.addEventListener("pageshow", onPageShow);
    }

    if (!hasLocks) {
      if (!loggedNoLocks) {
        loggedNoLocks = true;
        console.warn(
          "[background-poll] Web Locks API unavailable; running as leader without cross-tab election",
        );
      }
      setIsLeader(true);
      options.onBecomeLeader?.();
      if (activeStop === stop) {
        startHeartbeatLoop();
      }
    } else {
      requestNormalLock();
      if (activeStop === stop) {
        scheduleWatchdog();
      }
    }

    return stop;
  }

  function _rebindChannelForTests(): void {
    channel = null;
    if (handlers.size > 0) {
      ensureChannel();
    }
  }

  function _resetForTests(): void {
    if (activeStop) {
      activeStop();
    }
    clearHeartbeatTimer();
    clearWatchdogTimer();
    if (channel) {
      channel.removeEventListener("message", handleRawMessage);
      channel.close();
      channel = null;
    }
    handlers.clear();
    recentMessageTimestamps.length = 0;
    activeGetLogin = null;
    activeGetLastKnownLogin = null;
    activeOptions = null;
    activeRequest = null;
    electionStopped = true;
    inBfcache = false;
    lastHeartbeatAt = 0;
    eligibleSince = null;
    loggedNoLocks = false;
    setIsLeader(false);
  }

  return {
    isLeader,
    startLeaderElection,
    broadcast,
    onMessage,
    _rebindChannelForTests,
    _resetForTests,
  };
}

const defaultController = createBackgroundPollController();

export const isLeader = defaultController.isLeader;
export const startLeaderElection = defaultController.startLeaderElection;
export const broadcast = defaultController.broadcast;
export const onMessage = defaultController.onMessage;

export function _rebindBackgroundPollChannelForTests(): void {
  defaultController._rebindChannelForTests();
}

export function _resetBackgroundPollForTests(): void {
  defaultController._resetForTests();
}
