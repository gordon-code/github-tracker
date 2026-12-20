import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createBackgroundPollController,
  HEARTBEAT_INTERVAL_MS,
  MAX_MESSAGE_BYTES,
  MAX_MESSAGES_PER_SECOND,
  MAX_SEEN_IDS,
  LEADER_LOCK_NAME,
  SYNC_CHANNEL_NAME,
  SyncMessageSchema,
  broadcast,
  isLeader,
  onMessage,
  startLeaderElection,
  _resetBackgroundPollForTests,
  type BackgroundPollController,
  type SyncMessage,
} from "../../src/app/lib/background-poll";
import {
  getOpenBroadcastChannelCount,
  InMemoryBroadcastChannel,
} from "../setup";
import { FakeLockManager } from "../helpers/fake-locks";

function installFakeLocks(locks: LockManager | null | undefined): void {
  Object.defineProperty(navigator, "locks", {
    value: locks,
    configurable: true,
    writable: true,
  });
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

function send(ch: BroadcastChannel, data: unknown): void {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin
  ch.postMessage(data);
}

function dispatchPageEvent(type: "pagehide" | "pageshow", persisted: boolean): void {
  const event = new Event(type) as PageTransitionEvent;
  Object.defineProperty(event, "persisted", { value: persisted, configurable: true });
  window.dispatchEvent(event);
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("InMemoryBroadcastChannel (tests/setup.ts)", () => {
  it("delivers cloned messages asynchronously to other open channels with the same name", async () => {
    const a = new BroadcastChannel("test-channel");
    const b = new BroadcastChannel("test-channel");
    const c = new BroadcastChannel("other-channel");

    const receivedA = vi.fn();
    const receivedB = vi.fn();
    const receivedC = vi.fn();
    a.addEventListener("message", receivedA);
    b.addEventListener("message", receivedB);
    c.addEventListener("message", receivedC);

    const payload = { ids: [1, 2] };
    send(a, payload);
    payload.ids.push(3);

    // Async delivery — not yet received synchronously
    expect(receivedB).not.toHaveBeenCalled();

    await flushMicrotasks();

    expect(receivedA).not.toHaveBeenCalled();
    expect(receivedC).not.toHaveBeenCalled();
    expect(receivedB).toHaveBeenCalledTimes(1);
    expect((receivedB.mock.calls[0][0] as MessageEvent).data).toEqual({ ids: [1, 2] });

    a.close();
    b.close();
    c.close();
  });

  it("throws InvalidStateError on postMessage after close and skips closed receivers", async () => {
    const a = new BroadcastChannel("close-channel");
    const b = new BroadcastChannel("close-channel");
    const receivedB = vi.fn();
    b.onmessage = receivedB;

    send(a, { ok: true });
    b.close();
    await flushMicrotasks();
    expect(receivedB).not.toHaveBeenCalled();

    a.close();
    expect(() => send(a, { fail: true })).toThrow(/closed/i);
    expect(BroadcastChannel).toBe(InMemoryBroadcastChannel);
  });
});

describe("background-poll", () => {
  let fakeLocks: FakeLockManager;
  const originalLocksDescriptor = Object.getOwnPropertyDescriptor(navigator, "locks");
  const controllers: BackgroundPollController[] = [];

  function makeTab(): BackgroundPollController {
    const c = createBackgroundPollController();
    controllers.push(c);
    return c;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    fakeLocks = new FakeLockManager();
    installFakeLocks(fakeLocks);
    _resetBackgroundPollForTests();
  });

  afterEach(() => {
    for (const c of controllers.splice(0)) {
      c._resetForTests();
    }
    _resetBackgroundPollForTests();
    if (originalLocksDescriptor) {
      Object.defineProperty(navigator, "locks", originalLocksDescriptor);
    } else {
      Object.defineProperty(navigator, "locks", {
        value: undefined,
        configurable: true,
        writable: true,
      });
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("elects the first tab as leader and queues the second tab", async () => {
    const tab1 = makeTab();
    const tab2 = makeTab();
    const became1 = vi.fn();
    const became2 = vi.fn();

    const stop1 = tab1.startLeaderElection({
      onBecomeLeader: became1,
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });
    const stop2 = tab2.startLeaderElection({
      onBecomeLeader: became2,
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });

    await flushMicrotasks();

    expect(tab1.isLeader()).toBe(true);
    expect(tab2.isLeader()).toBe(false);
    expect(became1).toHaveBeenCalledTimes(1);
    expect(became2).not.toHaveBeenCalled();
    expect(fakeLocks.getActiveCount(LEADER_LOCK_NAME)).toBe(1);
    expect(fakeLocks.getQueueLength(LEADER_LOCK_NAME)).toBe(1);

    stop1();
    stop2();
  });

  it("releases the lock and skips heartbeat loop when stop() is called synchronously inside onBecomeLeader", async () => {
    // Hold the lock initially so startLeaderElection returns stop1 before tab1 is granted.
    let releaseInitial!: () => void;
    void fakeLocks
      .request(LEADER_LOCK_NAME, { mode: "exclusive" }, () => new Promise<void>((r) => { releaseInitial = r; }))
      .catch(() => {});

    const tab1 = makeTab();
    const tab2 = makeTab();
    const became2 = vi.fn();
    const heartbeats: SyncMessage[] = [];
    const listener = new BroadcastChannel(SYNC_CHANNEL_NAME);
    listener.addEventListener("message", (ev: MessageEvent<SyncMessage>) => {
      if (ev.data.type === "heartbeat") heartbeats.push(ev.data);
    });

    let stop1!: () => void;
    stop1 = tab1.startLeaderElection({
      onBecomeLeader: () => {
        stop1();
      },
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "tab1-user",
      isWatchdogEligible: () => true,
    });
    const stop2 = tab2.startLeaderElection({
      onBecomeLeader: became2,
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "tab2-user",
      isWatchdogEligible: () => true,
    });

    await flushMicrotasks();
    expect(fakeLocks.getQueueLength(LEADER_LOCK_NAME)).toBe(2);

    // Releasing the initial lock promotes tab1, whose onBecomeLeader synchronously calls stop1().
    releaseInitial();
    await flushMicrotasks();

    // tab1 released immediately without deadlocking; tab2 acquired the lock
    expect(tab1.isLeader()).toBe(false);
    expect(tab2.isLeader()).toBe(true);
    expect(became2).toHaveBeenCalledTimes(1);
    expect(fakeLocks.getActiveCount(LEADER_LOCK_NAME)).toBe(1);
    expect(fakeLocks.getQueueLength(LEADER_LOCK_NAME)).toBe(0);

    // No heartbeat from tab1 leaked immediately or across multiple intervals
    await vi.advanceTimersByTimeAsync(2 * HEARTBEAT_INTERVAL_MS);
    await flushMicrotasks();
    expect(heartbeats.filter((m) => m.type === "heartbeat" && m.login === "tab1-user")).toHaveLength(0);
    expect(heartbeats.filter((m) => m.type === "heartbeat" && m.login === "tab2-user").length).toBeGreaterThanOrEqual(1);

    listener.close();
    stop2();
  });

  it("promotes the second tab when the leader calls stop()", async () => {
    const tab1 = makeTab();
    const tab2 = makeTab();
    const became2 = vi.fn();

    const stop1 = tab1.startLeaderElection({
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });
    const stop2 = tab2.startLeaderElection({
      onBecomeLeader: became2,
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });

    await flushMicrotasks();
    expect(tab1.isLeader()).toBe(true);
    expect(tab2.isLeader()).toBe(false);

    stop1();
    await flushMicrotasks();

    expect(tab1.isLeader()).toBe(false);
    expect(tab2.isLeader()).toBe(true);
    expect(became2).toHaveBeenCalledTimes(1);
    expect(fakeLocks.getQueueLength(LEADER_LOCK_NAME)).toBe(0);

    stop2();
  });

  it("aborts a queued request on stop() before grant and does not re-queue", async () => {
    const tab1 = makeTab();
    const tab2 = makeTab();
    const lost2 = vi.fn();

    const stop1 = tab1.startLeaderElection({
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });
    const stop2 = tab2.startLeaderElection({
      onLoseLeader: lost2,
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });

    await flushMicrotasks();
    expect(fakeLocks.getQueueLength(LEADER_LOCK_NAME)).toBe(1);

    const callsBeforeStop = fakeLocks.calls.length;
    stop2();
    await flushMicrotasks();

    expect(fakeLocks.getQueueLength(LEADER_LOCK_NAME)).toBe(0);
    expect(fakeLocks.calls.length).toBe(callsBeforeStop);
    expect(lost2).not.toHaveBeenCalled();

    stop1();
  });

  it("does not treat self-abort before steal as leadership loss or re-queue", async () => {
    const silentTab = makeTab();
    const followerTab = makeTab();
    const followerLost = vi.fn();
    const followerBecame = vi.fn();
    const silentLost = vi.fn();

    const stopSilent = silentTab.startLeaderElection({
      onLoseLeader: silentLost,
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => undefined,
      isWatchdogEligible: () => true,
    });
    const stopFollower = followerTab.startLeaderElection({
      onBecomeLeader: followerBecame,
      onLoseLeader: followerLost,
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });

    await flushMicrotasks();
    expect(silentTab.isLeader()).toBe(true);
    expect(followerTab.isLeader()).toBe(false);

    await vi.advanceTimersByTimeAsync(3 * HEARTBEAT_INTERVAL_MS);
    await flushMicrotasks();

    const stealCall = fakeLocks.calls.find((c) => c.options.steal === true);
    expect(stealCall).toBeDefined();
    expect("signal" in stealCall!.options).toBe(false);
    expect("ifAvailable" in stealCall!.options).toBe(false);

    expect(followerTab.isLeader()).toBe(true);
    expect(followerBecame).toHaveBeenCalledTimes(1);
    expect(followerLost).not.toHaveBeenCalled();

    expect(silentTab.isLeader()).toBe(false);
    expect(silentLost).toHaveBeenCalledTimes(1);

    // Exactly one active lock (follower) and one queued request (silentTab re-queued)
    expect(fakeLocks.getActiveCount(LEADER_LOCK_NAME)).toBe(1);
    expect(fakeLocks.getQueueLength(LEADER_LOCK_NAME)).toBe(1);

    stopSilent();
    stopFollower();
    await flushMicrotasks();
    expect(fakeLocks.getActiveCount(LEADER_LOCK_NAME)).toBe(0);
    expect(fakeLocks.getQueueLength(LEADER_LOCK_NAME)).toBe(0);
  });

  it("ignores foreign-login heartbeats when tracking the watchdog timeout", async () => {
    const silentTab = makeTab();
    const followerTab = makeTab();
    const external = new BroadcastChannel(SYNC_CHANNEL_NAME);

    const stopSilent = silentTab.startLeaderElection({
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => undefined,
      isWatchdogEligible: () => true,
    });
    const stopFollower = followerTab.startLeaderElection({
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });

    await flushMicrotasks();

    // Send foreign-login heartbeats every minute
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
      send(external, { type: "heartbeat", login: "bob", at: Date.now() });
      await flushMicrotasks();
    }

    // Because Bob's heartbeats were ignored, Alice's follower stole leadership
    expect(followerTab.isLeader()).toBe(true);
    expect(silentTab.isLeader()).toBe(false);

    external.close();
    stopSilent();
    stopFollower();
  });

  it("keeps the stealing tab holding exactly one lock with no leftover queued request", async () => {
    // Hold the lock directly with a hung holder promise so we can inspect follower queue length alone
    let releaseHung!: () => void;
    void fakeLocks
      .request(LEADER_LOCK_NAME, { mode: "exclusive" }, () => new Promise<void>((r) => { releaseHung = r; }))
      .catch(() => {});

    const follower = makeTab();
    const stopFollower = follower.startLeaderElection({
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });

    await flushMicrotasks();
    expect(fakeLocks.getQueueLength(LEADER_LOCK_NAME)).toBe(1);

    await vi.advanceTimersByTimeAsync(3 * HEARTBEAT_INTERVAL_MS);
    await flushMicrotasks();

    expect(follower.isLeader()).toBe(true);
    expect(fakeLocks.getActiveCount(LEADER_LOCK_NAME)).toBe(1);
    expect(fakeLocks.getQueueLength(LEADER_LOCK_NAME)).toBe(0);

    releaseHung();
    stopFollower();
  });

  it("prevents steal when an ineligible leader keeps sending heartbeats", async () => {
    const leader = makeTab();
    const follower = makeTab();

    const stopLeader = leader.startLeaderElection({
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => false,
    });
    const stopFollower = follower.startLeaderElection({
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });

    await flushMicrotasks();
    expect(leader.isLeader()).toBe(true);

    // Advance 10 heartbeat intervals — leader keeps sending heartbeats every 60s
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
      await flushMicrotasks();
    }

    expect(leader.isLeader()).toBe(true);
    expect(follower.isLeader()).toBe(false);
    expect(fakeLocks.calls.some((c) => c.options.steal === true)).toBe(false);

    stopLeader();
    stopFollower();
  });

  it("does not steal when the follower is not watchdog-eligible", async () => {
    const silentLeader = makeTab();
    const follower = makeTab();

    const stopLeader = silentLeader.startLeaderElection({
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => undefined,
      isWatchdogEligible: () => false,
    });
    const stopFollower = follower.startLeaderElection({
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => false,
    });

    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(10 * HEARTBEAT_INTERVAL_MS);
    await flushMicrotasks();

    expect(silentLeader.isLeader()).toBe(true);
    expect(follower.isLeader()).toBe(false);
    expect(fakeLocks.calls.some((c) => c.options.steal === true)).toBe(false);

    stopLeader();
    stopFollower();
  });

  it("releases lock on bfcache pagehide (persisted: true) and idempotently re-requests on pageshow", async () => {
    const tab = makeTab();
    const became = vi.fn();
    const lost = vi.fn();

    const stop = tab.startLeaderElection({
      onBecomeLeader: became,
      onLoseLeader: lost,
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });

    await flushMicrotasks();
    expect(tab.isLeader()).toBe(true);
    expect(became).toHaveBeenCalledTimes(1);

    // Non-persisted pagehide is ignored
    dispatchPageEvent("pagehide", false);
    await flushMicrotasks();
    expect(tab.isLeader()).toBe(true);

    // Persisted pageshow while lock is already live is a no-op
    const callsBefore = fakeLocks.calls.length;
    dispatchPageEvent("pageshow", true);
    await flushMicrotasks();
    expect(fakeLocks.calls.length).toBe(callsBefore);

    // Persisted pagehide releases lock and notifies onLoseLeader
    dispatchPageEvent("pagehide", true);
    await flushMicrotasks();
    expect(tab.isLeader()).toBe(false);
    expect(lost).toHaveBeenCalledTimes(1);
    expect(fakeLocks.getActiveCount(LEADER_LOCK_NAME)).toBe(0);

    // Persisted pageshow re-requests lock
    dispatchPageEvent("pageshow", true);
    await flushMicrotasks();
    expect(tab.isLeader()).toBe(true);
    expect(became).toHaveBeenCalledTimes(2);
    expect(fakeLocks.getActiveCount(LEADER_LOCK_NAME)).toBe(1);

    stop();
  });

  it("falls back to leader mode and logs once when navigator.locks is unavailable", () => {
    installFakeLocks(undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const became1 = vi.fn();
    const stop1 = startLeaderElection({
      onBecomeLeader: became1,
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });
    expect(isLeader()).toBe(true);
    expect(became1).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    stop1();
    expect(isLeader()).toBe(false);

    const stop2 = startLeaderElection({
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });
    expect(isLeader()).toBe(true);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    stop2();
  });

  it("drops invalid schema messages, oversized (>96 KB) messages, and foreign-login messages", async () => {
    const received: SyncMessage[] = [];
    const unsubscribe = onMessage((msg) => received.push(msg));
    const stop = startLeaderElection({
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "Alice",
      isWatchdogEligible: () => true,
    });
    await flushMicrotasks();

    const sender = new BroadcastChannel(SYNC_CHANNEL_NAME);

    // Invalid schema
    send(sender, { type: "unknown", login: "alice" });
    send(sender, { type: "heartbeat", login: "", at: Date.now() });
    send(sender, { type: "heartbeat", login: "alice", at: Number.NaN });
    send(sender, null);

    // Oversized (> 96 KB)
    const oversizedLogin = "a".repeat(MAX_MESSAGE_BYTES);
    send(sender, { type: "heartbeat", login: oversizedLogin, at: Date.now() });

    // Foreign login
    send(sender, { type: "refreshed", login: "bob", at: Date.now() });

    // Valid case-insensitive match
    send(sender, { type: "refreshed", login: "alice", at: 1234 });

    await flushMicrotasks();

    expect(received).toEqual([{ type: "refreshed", login: "alice", at: 1234 }]);

    sender.close();
    unsubscribe();
    stop();
  });

  it("accepts a 1,500-ID seen message and rejects a 1,501-ID seen message", async () => {
    const exactlyMax = Array.from({ length: MAX_SEEN_IDS }, (_, i) => i + 1);
    const overMax = Array.from({ length: MAX_SEEN_IDS + 1 }, (_, i) => i + 1);

    expect(
      SyncMessageSchema.safeParse({
        type: "seen",
        login: "alice",
        issueIds: exactlyMax,
        prIds: [],
        runIds: [],
      }).success,
    ).toBe(true);

    expect(
      SyncMessageSchema.safeParse({
        type: "seen",
        login: "alice",
        issueIds: overMax,
        prIds: [],
        runIds: [],
      }).success,
    ).toBe(false);

    const received: SyncMessage[] = [];
    const unsubscribe = onMessage((msg) => received.push(msg));
    const stop = startLeaderElection({
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });
    await flushMicrotasks();

    const sender = new BroadcastChannel(SYNC_CHANNEL_NAME);
    send(sender, {
      type: "seen",
      login: "alice",
      issueIds: overMax,
      prIds: [],
      runIds: [],
    });
    send(sender, {
      type: "seen",
      login: "alice",
      issueIds: exactlyMax,
      prIds: [1],
      runIds: [2],
    });
    await flushMicrotasks();

    expect(received).toHaveLength(1);
    expect(received[0]?.type).toBe("seen");

    sender.close();
    unsubscribe();
    stop();
  });

  it("rate-limits incoming messages to 10/second and recovers in the next second", async () => {
    const received: SyncMessage[] = [];
    const unsubscribe = onMessage((msg) => received.push(msg));
    const stop = startLeaderElection({
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });
    await flushMicrotasks();

    const sender = new BroadcastChannel(SYNC_CHANNEL_NAME);
    for (let i = 0; i < MAX_MESSAGES_PER_SECOND + 5; i++) {
      send(sender, { type: "refreshed", login: "alice", at: i });
    }
    await flushMicrotasks();

    expect(received).toHaveLength(MAX_MESSAGES_PER_SECOND);

    await vi.advanceTimersByTimeAsync(1_000);
    send(sender, { type: "refreshed", login: "alice", at: 999 });
    await flushMicrotasks();

    expect(received).toHaveLength(MAX_MESSAGES_PER_SECOND + 1);
    expect(received[MAX_MESSAGES_PER_SECOND]).toEqual({
      type: "refreshed",
      login: "alice",
      at: 999,
    });

    sender.close();
    unsubscribe();
    stop();
  });

  it("honors cleared by prevLogin using getLogin() or getLastKnownLogin(), dropping mismatches", async () => {
    let login: string | undefined = "Alice";
    let lastKnownLogin: string | undefined = "Alice";
    const received: SyncMessage[] = [];
    const unsubscribe = onMessage((msg) => received.push(msg));
    const stop = startLeaderElection({
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => login,
      getLastKnownLogin: () => lastKnownLogin,
      isWatchdogEligible: () => true,
    });
    await flushMicrotasks();

    const sender = new BroadcastChannel(SYNC_CHANNEL_NAME);

    // Match via current login
    send(sender, { type: "cleared", prevLogin: "alice" });
    await flushMicrotasks();
    expect(received).toHaveLength(1);

    // Current login cleared, match via getLastKnownLogin()
    login = undefined;
    send(sender, { type: "cleared", prevLogin: "ALICE" });
    await flushMicrotasks();
    expect(received).toHaveLength(2);

    // Foreign prevLogin dropped
    send(sender, { type: "cleared", prevLogin: "bob" });
    await flushMicrotasks();
    expect(received).toHaveLength(2);

    // Neither login nor lastKnownLogin available — dropped
    lastKnownLogin = undefined;
    send(sender, { type: "cleared", prevLogin: "alice" });
    await flushMicrotasks();
    expect(received).toHaveLength(2);

    sender.close();
    unsubscribe();
    stop();
  });

  it("keeps BroadcastChannel alive across stop() so handlers still receive and cleared can be sent", async () => {
    const received: SyncMessage[] = [];
    const unsubscribe = onMessage((msg) => received.push(msg));
    const stop = startLeaderElection({
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      getLastKnownLogin: () => "alice",
      isWatchdogEligible: () => true,
    });
    await flushMicrotasks();

    const channelsBeforeStop = getOpenBroadcastChannelCount(SYNC_CHANNEL_NAME);
    expect(channelsBeforeStop).toBe(1);

    stop();
    await flushMicrotasks();

    // Channel stays open after stop()
    expect(getOpenBroadcastChannelCount(SYNC_CHANNEL_NAME)).toBe(1);

    const peer = new BroadcastChannel(SYNC_CHANNEL_NAME);
    const peerReceived: unknown[] = [];
    peer.onmessage = (ev) => peerReceived.push(ev.data);

    // Module-scope handler still receives messages after stop()
    send(peer, { type: "seen", login: "alice", issueIds: [7], prIds: [], runIds: [] });
    // broadcast({ type: "cleared" }) still works after stop()
    broadcast({ type: "cleared", prevLogin: "alice" });
    await flushMicrotasks();

    expect(received).toEqual([
      { type: "seen", login: "alice", issueIds: [7], prIds: [], runIds: [] },
    ]);
    expect(peerReceived).toEqual([{ type: "cleared", prevLogin: "alice" }]);

    peer.close();
    unsubscribe();
  });

  it("SEC-003: drops multi-byte UTF-8 payloads under 96K UTF-16 code units but >96 KB UTF-8 bytes, and logins >256 chars", async () => {
    const longLogin = "a".repeat(257);
    const maxLogin = "a".repeat(256);

    expect(
      SyncMessageSchema.safeParse({ type: "heartbeat", login: maxLogin, at: 1 }).success,
    ).toBe(true);
    expect(
      SyncMessageSchema.safeParse({ type: "heartbeat", login: longLogin, at: 1 }).success,
    ).toBe(false);
    expect(
      SyncMessageSchema.safeParse({ type: "refreshed", login: longLogin, at: 1 }).success,
    ).toBe(false);
    expect(
      SyncMessageSchema.safeParse({ type: "cleared", prevLogin: longLogin }).success,
    ).toBe(false);

    // Extra field with 3-byte UTF-8 chars ("€"): < 96K UTF-16 code units, > 96 KB UTF-8 bytes.
    // Because SyncMessageSchema strips unknown keys, only the UTF-8 byte-length guard drops this.
    const multibytePayload = {
      type: "refreshed",
      login: "alice",
      at: 42,
      pad: "€".repeat(40_000),
    };
    const serialized = JSON.stringify(multibytePayload);
    expect(serialized.length).toBeLessThan(MAX_MESSAGE_BYTES);
    expect(new TextEncoder().encode(serialized).byteLength).toBeGreaterThan(MAX_MESSAGE_BYTES);

    const received: SyncMessage[] = [];
    const unsubscribe = onMessage((msg) => received.push(msg));
    let login = "alice";
    const stop = startLeaderElection({
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => login,
      isWatchdogEligible: () => true,
    });
    await flushMicrotasks();

    const sender = new BroadcastChannel(SYNC_CHANNEL_NAME);
    send(sender, multibytePayload);
    send(sender, { type: "refreshed", login: "alice", at: 99 });
    await flushMicrotasks();

    // Even with an exact login match, login > 256 chars is dropped by the schema
    login = longLogin;
    send(sender, { type: "refreshed", login: longLogin, at: 100 });
    await flushMicrotasks();

    expect(received).toEqual([{ type: "refreshed", login: "alice", at: 99 }]);

    sender.close();
    unsubscribe();
    stop();
  });

  it("STRUCT-C01: concurrent steal keeps loser queued with an active watchdog that fails over when winner freezes", async () => {
    const tabA = makeTab();
    const tabB = makeTab();
    const tabC = makeTab();
    const timeoutMs = 3 * HEARTBEAT_INTERVAL_MS;

    // Wrap fakeLocks so the first steal (B) wins immediately, while the concurrent steal (C)
    // stays queued behind B to simulate a scheduling race where B wins and then freezes.
    let stealCount = 0;
    let releaseQueuedCSteal!: () => void;
    const origRequest = fakeLocks.request.bind(fakeLocks);
    vi.spyOn(fakeLocks, "request").mockImplementation(
      (
        name: string,
        optionsOrCallback: LockOptions | LockGrantedCallback<unknown>,
        maybeCallback?: LockGrantedCallback<unknown>,
      ) => {
        const opts = typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
        const cb = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback!;
        if (opts.steal) {
          stealCount++;
          if (stealCount === 2) {
            return new Promise<unknown>((resolve) => {
              releaseQueuedCSteal = () => resolve(cb({ name, mode: "exclusive" }));
            });
          }
        }
        return origRequest(name, opts, cb);
      },
    );

    const stopA = tabA.startLeaderElection({
      getHeartbeatTimeoutMs: () => timeoutMs,
      getLogin: () => undefined, // frozen leader (no heartbeats)
      isWatchdogEligible: () => false,
    });
    const stopB = tabB.startLeaderElection({
      getHeartbeatTimeoutMs: () => timeoutMs,
      getLogin: () => undefined, // wins first steal, then also freezes
      isWatchdogEligible: () => true,
    });
    const stopC = tabC.startLeaderElection({
      getHeartbeatTimeoutMs: () => timeoutMs,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });

    await flushMicrotasks();
    expect(tabA.isLeader()).toBe(true);
    expect(tabB.isLeader()).toBe(false);
    expect(tabC.isLeader()).toBe(false);

    // First timeout: B steals from A and wins; C's concurrent steal stays queued
    await vi.advanceTimersByTimeAsync(timeoutMs);
    await flushMicrotasks();

    expect(stealCount).toBe(2);
    expect(tabA.isLeader()).toBe(false);
    expect(tabB.isLeader()).toBe(true);
    expect(tabC.isLeader()).toBe(false);

    // Winner B sends no heartbeats -> C's active watchdog fires and steals from frozen B
    await vi.advanceTimersByTimeAsync(timeoutMs);
    await flushMicrotasks();

    expect(stealCount).toBe(3);
    expect(tabB.isLeader()).toBe(false);
    expect(tabC.isLeader()).toBe(true);

    // Resolving the stale queued steal promise later does not disrupt C's leadership
    releaseQueuedCSteal();
    await flushMicrotasks();
    expect(tabC.isLeader()).toBe(true);

    stopA();
    stopB();
    stopC();
  });

  it("STRUCT-C01: ungranted non-abort lock error logs warning and recovers via watchdog", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const origRequest = fakeLocks.request.bind(fakeLocks);
    let failFirst = true;
    vi.spyOn(fakeLocks, "request").mockImplementation(
      (
        name: string,
        optionsOrCallback: LockOptions | LockGrantedCallback<unknown>,
        maybeCallback?: LockGrantedCallback<unknown>,
      ) => {
        if (failFirst) {
          failFirst = false;
          return Promise.reject(new DOMException("Lock denied", "SecurityError"));
        }
        const opts = typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
        const cb = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback!;
        return origRequest(name, opts, cb);
      },
    );

    const tab = makeTab();
    const timeoutMs = 3 * HEARTBEAT_INTERVAL_MS;
    const stop = tab.startLeaderElection({
      getHeartbeatTimeoutMs: () => timeoutMs,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });

    await flushMicrotasks();
    expect(tab.isLeader()).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(
      "[background-poll] Lock request failed:",
      expect.any(DOMException),
    );

    // Watchdog fires after timeoutMs and acquires leadership instead of stranding the tab
    await vi.advanceTimersByTimeAsync(timeoutMs);
    await flushMicrotasks();
    expect(tab.isLeader()).toBe(true);

    stop();
  });

  it("STRUCT-C06 / QA-005: synchronous stop() inside onBecomeLeader without navigator.locks does not leak a heartbeat interval", async () => {
    installFakeLocks(null);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    const heartbeats: SyncMessage[] = [];
    const listener = new BroadcastChannel(SYNC_CHANNEL_NAME);
    listener.addEventListener("message", (ev: MessageEvent<SyncMessage>) => {
      if (ev.data.type === "heartbeat") heartbeats.push(ev.data);
    });

    const tab = makeTab();
    let stop2!: () => void;
    tab.startLeaderElection({
      onBecomeLeader: () => {
        stop2 = tab.startLeaderElection({
          getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
          getLogin: () => "tab2-user",
          isWatchdogEligible: () => true,
        });
        stop2();
      },
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "tab1-user",
      isWatchdogEligible: () => true,
    });

    expect(tab.isLeader()).toBe(false);
    // Only the inner election started a heartbeat loop (and stop2() cleared it);
    // the outer election never started one because activeStop !== stop.
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);

    await flushMicrotasks();
    expect(heartbeats.filter((m) => m.type === "heartbeat" && m.login === "tab1-user")).toHaveLength(0);
    const countAfterStop = heartbeats.length;

    await vi.advanceTimersByTimeAsync(3 * HEARTBEAT_INTERVAL_MS);
    await flushMicrotasks();

    expect(heartbeats).toHaveLength(countAfterStop);

    listener.close();
  });

  it("STRUCT-C06 / QA-005: re-entrant startLeaderElection inside onBecomeLeader does not leak pagehide/pageshow listeners", () => {
    installFakeLocks(null);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");

    const lost1 = vi.fn();
    const lost2 = vi.fn();
    let stop2!: () => void;

    const tab = makeTab();
    tab.startLeaderElection({
      onLoseLeader: lost1,
      onBecomeLeader: () => {
        stop2 = tab.startLeaderElection({
          onLoseLeader: lost2,
          getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
          getLogin: () => "alice",
          isWatchdogEligible: () => true,
        });
      },
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });

    stop2();

    const addedPageHide = addSpy.mock.calls.filter(([type]) => type === "pagehide").length;
    const removedPageHide = removeSpy.mock.calls.filter(([type]) => type === "pagehide").length;
    const addedPageShow = addSpy.mock.calls.filter(([type]) => type === "pageshow").length;
    const removedPageShow = removeSpy.mock.calls.filter(([type]) => type === "pageshow").length;

    expect(addedPageHide).toBe(2);
    expect(removedPageHide).toBe(2);
    expect(addedPageShow).toBe(2);
    expect(removedPageShow).toBe(2);

    dispatchPageEvent("pagehide", true);
    expect(lost1).not.toHaveBeenCalled();
    expect(lost2).not.toHaveBeenCalled();
  });

  it("schedules zero watchdog timers while ineligible and arms/disarms on recheckWatchdog()", async () => {
    const silentLeader = makeTab();
    const follower = makeTab();
    let eligible = false;
    const timeoutMs = 3 * HEARTBEAT_INTERVAL_MS;

    const stopLeader = silentLeader.startLeaderElection({
      getHeartbeatTimeoutMs: () => timeoutMs,
      getLogin: () => undefined,
      isWatchdogEligible: () => false,
    });
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const stopFollower = follower.startLeaderElection({
      getHeartbeatTimeoutMs: () => timeoutMs,
      getLogin: () => "alice",
      isWatchdogEligible: () => eligible,
    });

    await flushMicrotasks();
    expect(silentLeader.isLeader()).toBe(true);
    expect(follower.isLeader()).toBe(false);
    expect(setTimeoutSpy).not.toHaveBeenCalled();

    // Advancing time while ineligible never wakes a watchdog timer or steals
    await vi.advanceTimersByTimeAsync(10 * HEARTBEAT_INTERVAL_MS);
    await flushMicrotasks();
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(follower.isLeader()).toBe(false);
    expect(fakeLocks.calls.some((c) => c.options.steal === true)).toBe(false);

    // Flipping eligibility to true and calling recheckWatchdog() arms the watchdog
    eligible = true;
    follower.recheckWatchdog();
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);

    // Flipping back to false and calling recheckWatchdog() disarms it without stealing
    eligible = false;
    follower.recheckWatchdog();
    await vi.advanceTimersByTimeAsync(timeoutMs * 2);
    await flushMicrotasks();
    expect(follower.isLeader()).toBe(false);
    expect(fakeLocks.calls.some((c) => c.options.steal === true)).toBe(false);

    // Re-arming and letting timeoutMs elapse steals leadership
    eligible = true;
    follower.recheckWatchdog();
    await vi.advanceTimersByTimeAsync(timeoutMs);
    await flushMicrotasks();
    expect(follower.isLeader()).toBe(true);
    expect(silentLeader.isLeader()).toBe(false);

    stopLeader();
    stopFollower();
  });

  it("logs a warning when an onMessage listener throws while still delivering to other listeners", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const tab = makeTab();
    const stop = tab.startLeaderElection({
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });
    const received: SyncMessage[] = [];
    const error = new Error("listener boom");
    const unsub1 = tab.onMessage(() => {
      throw error;
    });
    const unsub2 = tab.onMessage((msg) => {
      received.push(msg);
    });

    const sender = new BroadcastChannel(SYNC_CHANNEL_NAME);
    send(sender, { type: "refreshed", login: "alice", at: 123 });
    await flushMicrotasks();

    expect(warnSpy).toHaveBeenCalledWith("[background-poll] Sync message handler failed:", error);
    expect(received).toEqual([{ type: "refreshed", login: "alice", at: 123 }]);

    sender.close();
    unsub1();
    unsub2();
    stop();
  });

  it("immediately re-queues requestNormalLock() without warning when an ungranted lock request is externally aborted", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const origRequest = fakeLocks.request.bind(fakeLocks);
    let abortFirst = true;
    vi.spyOn(fakeLocks, "request").mockImplementation(
      (
        name: string,
        optionsOrCallback: LockOptions | LockGrantedCallback<unknown>,
        maybeCallback?: LockGrantedCallback<unknown>,
      ) => {
        if (abortFirst) {
          abortFirst = false;
          return Promise.reject(new DOMException("External abort", "AbortError"));
        }
        const opts = typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
        const cb = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback!;
        return origRequest(name, opts, cb);
      },
    );

    const tab = makeTab();
    const stop = tab.startLeaderElection({
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });

    await flushMicrotasks();

    expect(warnSpy).not.toHaveBeenCalled();
    expect(fakeLocks.request).toHaveBeenCalledTimes(2);
    expect(tab.isLeader()).toBe(true);

    stop();
  });

  it("releases and restores leadership and heartbeats across bfcache pagehide/pageshow when navigator.locks is null", async () => {
    installFakeLocks(null);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const heartbeats: SyncMessage[] = [];
    const listener = new BroadcastChannel(SYNC_CHANNEL_NAME);
    listener.addEventListener("message", (ev: MessageEvent<SyncMessage>) => {
      if (ev.data.type === "heartbeat") heartbeats.push(ev.data);
    });

    const tab = makeTab();
    const became = vi.fn();
    const lost = vi.fn();
    const stop = tab.startLeaderElection({
      onBecomeLeader: became,
      onLoseLeader: lost,
      getHeartbeatTimeoutMs: () => 3 * HEARTBEAT_INTERVAL_MS,
      getLogin: () => "alice",
      isWatchdogEligible: () => true,
    });

    await flushMicrotasks();
    expect(tab.isLeader()).toBe(true);
    expect(became).toHaveBeenCalledTimes(1);
    const countBeforeHide = heartbeats.length;
    expect(countBeforeHide).toBe(1);

    dispatchPageEvent("pagehide", true);
    await flushMicrotasks();
    expect(tab.isLeader()).toBe(false);
    expect(lost).toHaveBeenCalledTimes(1);

    // No heartbeats while in bfcache
    await vi.advanceTimersByTimeAsync(2 * HEARTBEAT_INTERVAL_MS);
    await flushMicrotasks();
    expect(heartbeats).toHaveLength(countBeforeHide);

    dispatchPageEvent("pageshow", true);
    await flushMicrotasks();
    expect(tab.isLeader()).toBe(true);
    expect(became).toHaveBeenCalledTimes(2);
    expect(heartbeats).toHaveLength(countBeforeHide + 1);

    // Heartbeat interval resumes cleanly after pageshow
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    await flushMicrotasks();
    expect(heartbeats).toHaveLength(countBeforeHide + 2);

    listener.close();
    stop();
  });
});
