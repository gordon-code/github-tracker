import { afterEach, beforeEach, vi } from "vitest";

// In-process BroadcastChannel fake so unit tests never touch Node's real
// BroadcastChannel (which can leak handles across tests and deliver across
// workers). Re-installed in beforeEach because tests/fetch-guard.ts and other
// test files call vi.unstubAllGlobals() in afterEach.
const broadcastChannelRegistry = new Map<string, Set<InMemoryBroadcastChannel>>();
const activeTestChannels = new Set<InMemoryBroadcastChannel>();
let inTest = false;

type MessageListenerEntry = {
  listener: EventListenerOrEventListenerObject;
  once: boolean;
};

export class InMemoryBroadcastChannel {
  readonly name: string;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onmessageerror: ((ev: MessageEvent) => void) | null = null;
  private closed = false;
  private listeners = new Map<EventListenerOrEventListenerObject, MessageListenerEntry>();

  constructor(name: string) {
    this.name = name;
    let peers = broadcastChannelRegistry.get(this.name);
    if (!peers) {
      peers = new Set();
      broadcastChannelRegistry.set(this.name, peers);
    }
    peers.add(this);
    if (inTest) {
      activeTestChannels.add(this);
    }
  }

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    if (type !== "message" || !listener || this.closed) return;
    if (this.listeners.has(listener)) return;
    const once = typeof options === "object" && options !== null ? Boolean(options.once) : false;
    this.listeners.set(listener, { listener, once });
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
  ): void {
    if (type !== "message" || !listener) return;
    this.listeners.delete(listener);
  }

  dispatchEvent(event: Event): boolean {
    if (this.closed || event.type !== "message") return true;
    this.deliver(event as MessageEvent);
    return !event.defaultPrevented;
  }

  postMessage(data: unknown): void {
    if (this.closed) {
      throw new DOMException(
        "Failed to execute 'postMessage' on 'BroadcastChannel': Channel is closed",
        "InvalidStateError",
      );
    }
    const cloned = structuredClone(data);
    const peers = broadcastChannelRegistry.get(this.name);
    if (!peers) return;
    const targets = [...peers].filter((peer) => peer !== this && !peer.closed);
    if (targets.length === 0) return;

    // Native microtask (not queueMicrotask) so fake timers never stall delivery
    // while still matching BroadcastChannel's async delivery semantics.
    void (async () => {
      await Promise.resolve();
      for (const target of targets) {
        if (target.closed) continue;
        target.deliver(new MessageEvent("message", { data: structuredClone(cloned) }));
      }
    })();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.listeners.clear();
    activeTestChannels.delete(this);
    const peers = broadcastChannelRegistry.get(this.name);
    if (peers) {
      peers.delete(this);
      if (peers.size === 0) {
        broadcastChannelRegistry.delete(this.name);
      }
    }
  }

  private deliver(event: MessageEvent): void {
    if (this.closed) return;
    this.onmessage?.(event);
    for (const entry of Array.from(this.listeners.values())) {
      if (entry.once) {
        this.listeners.delete(entry.listener);
      }
      if (typeof entry.listener === "function") {
        entry.listener.call(this, event);
      } else {
        entry.listener.handleEvent(event);
      }
    }
  }
}

function resetTestBroadcastChannels(): void {
  for (const channel of Array.from(activeTestChannels)) {
    channel.close();
  }
  activeTestChannels.clear();
}

export function getOpenBroadcastChannelCount(name?: string): number {
  if (name !== undefined) {
    return broadcastChannelRegistry.get(name)?.size ?? 0;
  }
  let total = 0;
  for (const peers of broadcastChannelRegistry.values()) {
    total += peers.size;
  }
  return total;
}

vi.stubGlobal("BroadcastChannel", InMemoryBroadcastChannel);

beforeEach(() => {
  resetTestBroadcastChannels();
  inTest = true;
  vi.stubGlobal("BroadcastChannel", InMemoryBroadcastChannel);
});

// Global test setup: ensure localStorage is available before module imports.
// auth.ts reads localStorage at module scope (to initialize the token signal from
// persisted value). happy-dom establishes window globals lazily, so this shim
// ensures localStorage exists even during early module initialization.
if (typeof localStorage === "undefined") {
  const store: Record<string, string> = {};
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (key: string) => store[key] ?? null,
      setItem: (key: string, value: string) => { store[key] = value; },
      removeItem: (key: string) => { delete store[key]; },
      clear: () => { Object.keys(store).forEach((k) => delete store[k]); },
    },
    writable: true,
    configurable: true,
  });
}

// happy-dom never matches the ":hover" pseudo-class, so Element.matches(":hover") is always
// false there. Tooltip's mount-time hover-intent timer confirms the pointer is still over the
// trigger via matches(":hover"), so this shim models pointer state from dispatched pointer
// events: a document-level capture listener records the element that received
// pointerenter/pointerover and forgets it on pointerleave/pointerout of that element (or an
// ancestor of it). Tooltip activation swaps its placeholder span for a new trigger and MOVES
// the placeholder's children into it, so the detached placeholder's child nodes are
// remembered too: an element counts as hovered when it contains (or is) the hovered node, or
// contains any child that was inside the hovered node when it was entered. Every other
// selector passes through to the original matches(). State resets after each test.
let hoveredNode: Node | null = null;
let hoveredChildren: Node[] = [];
// null = derive from pointer events; boolean = test-forced result for ":hover" on every element.
let simulatedHoverOverride: boolean | null = null;

/**
 * Force `Element.matches(":hover")` to a fixed result regardless of dispatched pointer
 * events, e.g. `setSimulatedHover(false)` to model a pointer that left the element without
 * the browser sending a pointerleave to it. Pass `null` to return to event-derived state.
 * Reset automatically after each test.
 */
export function setSimulatedHover(value: boolean | null): void {
  simulatedHoverOverride = value;
}

function isHoveredElement(el: Node): boolean {
  if (!hoveredNode) return false;
  if (el.contains(hoveredNode)) return true;
  return hoveredChildren.some((child) => el.contains(child));
}

function resetSimulatedHover(): void {
  hoveredNode = null;
  hoveredChildren = [];
  simulatedHoverOverride = null;
}

if (typeof Element !== "undefined" && typeof document !== "undefined") {
  const originalMatches = Element.prototype.matches;
  Element.prototype.matches = function matches(this: Element, selector: string): boolean {
    if (typeof selector === "string" && selector.trim() === ":hover") {
      return simulatedHoverOverride ?? isHoveredElement(this);
    }
    return originalMatches.call(this, selector);
  } as typeof Element.prototype.matches;

  const enter = (event: Event) => {
    const target = event.target;
    if (!(target instanceof Node)) return;
    // userEvent.hover() sends pointerover to the deepest target, then pointerenter to the target
    // and each ancestor. An ancestor's enter must not displace the deeper node already recorded.
    if (hoveredNode && hoveredNode !== target && target.contains(hoveredNode)) return;
    hoveredNode = target;
    hoveredChildren = Array.from(target.childNodes);
  };
  const leave = (event: Event) => {
    const target = event.target;
    if (target instanceof Node && isHoveredElement(target)) {
      hoveredNode = null;
      hoveredChildren = [];
    }
  };
  document.addEventListener("pointerenter", enter, true);
  document.addEventListener("pointerover", enter, true);
  document.addEventListener("pointerleave", leave, true);
  document.addEventListener("pointerout", leave, true);
}

// Track all timer IDs created during tests so we can clear them on teardown.
// Kobalte's tooltip/popover primitives set module-level timers via
// window.setTimeout that can fire after happy-dom tears down, causing
// "ReferenceError: window is not defined".
const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
const originalSetTimeout = globalThis.setTimeout;
const originalClearTimeout = globalThis.clearTimeout;

globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
  const id = originalSetTimeout(...args);
  pendingTimers.add(id);
  return id;
}) as typeof setTimeout;

globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
  if (id !== undefined) pendingTimers.delete(id);
  originalClearTimeout(id);
}) as typeof clearTimeout;

// happy-dom implements requestAnimationFrame via TIMER.setImmediate (Node's
// check phase), which can resolve *after* the zero-delay setTimeout chain
// @testing-library/user-event uses internally to pace synthetic events. Kobalte's
// Dialog schedules its exit-side cleanup (undoing the aria-hidden it applies to
// background content while a modal is open, and restoring document.body's
// pointer-events) via `setTimeout(() => requestAnimationFrame(fn))`. When the rAF
// hop lags behind userEvent's own timer chain, `await user.click(...)` on a modal's
// dismiss button can resolve before that cleanup runs, leaving the rest of the page
// aria-hidden/pointer-events:none for whatever assertion or interaction comes next
// in the same test. Rerouting rAF through a microtask keeps callback ordering
// deterministic relative to userEvent's chain without making rAF fully synchronous
// (real timestamp preserved so time-based animation loops, e.g. SettingsTOC's
// smooth-scroll easing, still terminate normally when a test doesn't stub rAF).
globalThis.requestAnimationFrame = ((frameCallback: FrameRequestCallback) => {
  void Promise.resolve().then(() => frameCallback(performance.now()));
  return 0;
});

afterEach(() => {
  resetSimulatedHover();
  for (const id of pendingTimers) {
    originalClearTimeout(id);
  }
  pendingTimers.clear();
  // secondary-rate-limit.ts persists cooldowns in sessionStorage and restores them at
  // module load, so a cooldown from one test would otherwise survive vi.resetModules().
  try {
    sessionStorage.removeItem("github-tracker:secondary-rate-limit");
  } catch {
    // sessionStorage unavailable in this environment
  }
  if (typeof document !== "undefined") {
    document.title = "";
  }
  resetTestBroadcastChannels();
  inTest = false;
});
