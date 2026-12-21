import { createEffect, createSignal, on, type Accessor, type Setter } from "solid-js";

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

  createEffect(on(customTabId, () => setPage(0), { defer: true }));

  return [page, setPage];
}
