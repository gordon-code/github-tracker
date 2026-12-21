import { createEffect, createMemo, createSignal, on, type Accessor, type Setter } from "solid-js";

/**
 * Page index for a paginated dashboard tab. Clamps to the last page whenever
 * `pageCount` shrinks, and returns to the first page when `customTabId` changes:
 * switching between two custom tabs of the same type reuses one tab instance.
 * The reset does not run on initial mount.
 */
export function createTabPage(
  pageCount: Accessor<number>,
  customTabId: Accessor<string | undefined>,
): [Accessor<number>, Setter<number>] {
  const [page, setPage] = createSignal(0);

  createEffect(() => {
    const max = pageCount() - 1;
    if (page() > max) setPage(max);
  });

  // `on()` reruns whenever its source notifies, and the custom tab object can be replaced
  // with the same id (e.g. a config sync from another browser tab); the memo dedupes by id.
  const tabId = createMemo(customTabId);
  createEffect(on(tabId, () => setPage(0), { defer: true }));

  return [page, setPage];
}
