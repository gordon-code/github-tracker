import { batch } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import type { MergeQueue, MergeQueueMembership } from "../../shared/merge-queue";

// Loaded eagerly with the dashboard, so keep it tiny: fetching and polling live in the
// lazily loaded lib/merge-queue-controller.ts.

export interface MergeQueueState {
  queues: MergeQueue[];
  /** Keyed by pull request database ID. */
  members: Record<number, MergeQueueMembership>;
  watchedPrIds: Record<number, true>;
  unreadableQueueIds: Record<string, true>;
  updatedAt: number | null;
  loadFailed: boolean;
}

function makeInitialState(): MergeQueueState {
  return { queues: [], members: {}, watchedPrIds: {}, unreadableQueueIds: {}, updatedAt: null, loadFailed: false };
}

const [mergeQueueState, setState] = createStore<MergeQueueState>(makeInitialState());
export { mergeQueueState };

/** Replaces the whole state. A plain setState would merge objects and keep removed keys. */
export function commitMergeQueueState(next: MergeQueueState): void {
  batch(() => {
    setState("queues", reconcile(next.queues, { key: "id", merge: true }));
    setState("members", reconcile(next.members));
    setState("watchedPrIds", reconcile(next.watchedPrIds));
    setState("unreadableQueueIds", reconcile(next.unreadableQueueIds));
    setState("updatedAt", reconcile(next.updatedAt));
    setState("loadFailed", reconcile(next.loadFailed));
  });
}

/** Marks the first load as failed. Data that already loaded stays valid, so this then does nothing. */
export function setMergeQueueLoadFailed(): void {
  if (mergeQueueState.updatedAt === null) setState("loadFailed", true);
}

export function resetMergeQueueState(): void {
  commitMergeQueueState(makeInitialState());
}
