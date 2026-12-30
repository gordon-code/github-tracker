import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@solidjs/testing-library";
import MergeQueueBadge from "../../../src/app/components/shared/MergeQueueBadge";
import { commitMergeQueueState, resetMergeQueueState, type MergeQueueState } from "../../../src/app/stores/merge-queue";
import { mapMembership, mapMergeQueue, type RawMergeQueue, type RawMergeQueueMembership } from "../../../src/shared/merge-queue";
import {
  QUEUE_ID,
  QUEUE_URL,
  conflictInQueue,
  failingAhead,
  healthyQueue,
  noQueueMembership,
  optionalFailure,
  prDbId,
  rawEntry,
  rawMembership,
  rawQueue,
} from "../../fixtures/merge-queue";

function commit(raw: RawMergeQueue | null, member: RawMergeQueueMembership, over: Partial<MergeQueueState> = {}) {
  commitMergeQueueState({
    queues: raw ? [mapMergeQueue(raw)!] : [],
    members: { [member.databaseId]: mapMembership(member) },
    watchedPrIds: {},
    unreadableQueueIds: {},
    updatedAt: 1,
    loadFailed: false,
    ...over,
  });
}

const inState = (number: number, position: number, state: string) =>
  rawMembership(number, position, { mergeQueueEntry: { position, state, enqueuedAt: "2026-01-10T08:00:00Z", enqueuer: null } });
const badge = () => screen.getByTestId("merge-queue-badge");

beforeEach(() => resetMergeQueueState());

describe("MergeQueueBadge", () => {
  it("renders nothing for a pull request that is unknown or not queued", () => {
    commit(null, noQueueMembership);
    const { container } = render(() => <><MergeQueueBadge prId={prDbId(106)} /><MergeQueueBadge prId={1} /></>);
    expect(container.textContent).toBe("");
  });

  it("shows the entry's own position and the queue's total", () => {
    commit(healthyQueue, rawMembership(103, 4));
    render(() => <MergeQueueBadge prId={prDbId(103)} />);
    expect(badge().textContent).toBe("Queue 3 of 5");
    expect(badge().className).toContain("badge-info badge-outline");
    expect(badge().className).toContain("badge-sm");
    expect(badge().getAttribute("href")).toBe(QUEUE_URL);
    expect(badge().getAttribute("aria-label")).toBe("Number 3 of 5 in the merge queue, 15 of 17 checks finished");
  });

  it.each([
    ["not loaded", {}],
    ["unreadable", { queues: [mapMergeQueue(healthyQueue)!], unreadableQueueIds: { [QUEUE_ID]: true as const } }],
  ])("falls back to the pull request's position when the queue is %s", (_name, over) => {
    commit(null, rawMembership(103, 4), over);
    render(() => <MergeQueueBadge prId={prDbId(103)} />);
    expect(badge().textContent).toBe("Queue #4");
    expect(badge().className).toContain("badge-info badge-outline");
    expect(badge().getAttribute("href")).toBe("https://github.com/acme/widgets/pull/103");
    expect(badge().getAttribute("aria-label")).toBe("Number 4 in the merge queue");
  });

  it("shortens to the position in compact density", () => {
    commit(healthyQueue, rawMembership(103, 3));
    render(() => <MergeQueueBadge prId={prDbId(103)} compact />);
    expect(badge().textContent).toBe("Q3");
    expect(badge().className).toContain("badge-xs");
  });

  it.each([
    ["conflict", conflictInQueue, 102, 2],
    ["checks failed", failingAhead, 101, 1],
    ["can't merge", rawQueue([rawEntry(101, 1, { state: "UNMERGEABLE" })]), 101, 1],
    ["can't merge", null, 101, 1],
  ] as const)("says '%s' for an unmergeable entry", (text, raw, number, position) => {
    commit(raw, inState(number, position, "UNMERGEABLE"));
    render(() => <MergeQueueBadge prId={prDbId(number)} />);
    expect(badge().textContent).toBe(`Queue: ${text}`);
    expect(badge().className).toContain("badge-error");
    expect(badge().className).not.toContain("badge-info");
    expect(badge().getAttribute("aria-label")).not.toMatch(/remove/i);
  });

  it("is not an error when only an optional check failed", () => {
    commit(optionalFailure, inState(101, 1, "MERGEABLE"));
    render(() => <MergeQueueBadge prId={prDbId(101)} />);
    expect(badge().textContent).toBe("Queue 1 of 5");
    expect(badge().className).not.toContain("badge-error");
  });

  it("links only to GitHub", () => {
    commit({ ...healthyQueue, url: "https://example.com/acme/widgets/queue/main" }, rawMembership(103, 3));
    render(() => <MergeQueueBadge prId={prDbId(103)} />);
    expect(badge().tagName).toBe("SPAN");
    expect(badge().textContent).toBe("Queue 3 of 5");
  });

  it("keeps clicks from reaching the row", () => {
    commit(healthyQueue, rawMembership(103, 3));
    const onRowClick = vi.fn();
    render(() => <div role="presentation" onClick={onRowClick}><MergeQueueBadge prId={prDbId(103)} /></div>);
    badge().addEventListener("click", (e) => e.preventDefault());
    fireEvent.click(badge());
    expect(onRowClick).not.toHaveBeenCalled();
    expect(badge().getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("follows store updates", () => {
    commit(healthyQueue, rawMembership(103, 3));
    const { container } = render(() => <MergeQueueBadge prId={prDbId(103)} />);
    commit(failingAhead, rawMembership(103, 3));
    expect(badge().textContent).toBe("Queue 3 of 3");
    commit(null, rawMembership(103, null));
    expect(container.textContent).toBe("");
  });

  it("omits the total count when the cached queue totalCount is invalidated (0)", () => {
    const queueWithUnknownTotal = { ...mapMergeQueue(healthyQueue)!, totalCount: 0 };
    commitMergeQueueState({
      queues: [queueWithUnknownTotal],
      members: { [prDbId(103)]: mapMembership(rawMembership(103, 3)) },
      watchedPrIds: {},
      unreadableQueueIds: {},
      updatedAt: 1,
      loadFailed: false,
    });
    render(() => <MergeQueueBadge prId={prDbId(103)} />);
    expect(badge().textContent).toBe("Queue #3");
    expect(badge().getAttribute("aria-label")).toBe("Number 3 in the merge queue, 15 of 17 checks finished");
  });

  it("shows 'In queue' / 'Q' and links to the PR when a holdover PR is missing from a complete fetched queue", () => {
    // PR 101 left and PR 103 moved up to position 1; PR 101 is held over in members for one tick.
    const completeQueue = rawQueue([rawEntry(103, 1)]);
    commitMergeQueueState({
      queues: [mapMergeQueue(completeQueue)!],
      members: {
        [prDbId(101)]: mapMembership(rawMembership(101, 1)),
        [prDbId(103)]: mapMembership(rawMembership(103, 1)),
      },
      watchedPrIds: {},
      unreadableQueueIds: {},
      updatedAt: 1,
      loadFailed: false,
    });
    const { unmount } = render(() => <MergeQueueBadge prId={prDbId(101)} />);
    expect(badge().textContent).toBe("In queue");
    expect(badge().getAttribute("aria-label")).toBe("In the merge queue");
    expect(badge().getAttribute("href")).toBe("https://github.com/acme/widgets/pull/101");
    unmount();

    const { unmount: unmountCompact } = render(() => <MergeQueueBadge prId={prDbId(101)} compact />);
    expect(badge().textContent).toBe("Q");
    unmountCompact();
  });

  it("links to the PR instead of the queue when the PR is not in an incomplete fetched queue", () => {
    const partialQueue = { ...mapMergeQueue(rawQueue([rawEntry(103, 1)]))!, totalCount: 130 };
    commitMergeQueueState({
      queues: [partialQueue],
      members: { [prDbId(101)]: mapMembership(rawMembership(101, 120)) },
      watchedPrIds: {},
      unreadableQueueIds: {},
      updatedAt: 1,
      loadFailed: false,
    });
    render(() => <MergeQueueBadge prId={prDbId(101)} />);
    expect(badge().textContent).toBe("Queue #120");
    expect(badge().getAttribute("href")).toBe("https://github.com/acme/widgets/pull/101");
  });
});
