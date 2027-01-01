export interface RepoGroup<T> {
  repoFullName: string;
  starCount?: number;
  items: T[];
}

export function groupByRepo<T extends { repoFullName: string; starCount?: number }>(items: T[]): RepoGroup<T>[] {
  const groups: RepoGroup<T>[] = [];
  const map = new Map<string, RepoGroup<T>>();
  for (const item of items) {
    let group = map.get(item.repoFullName);
    if (!group) {
      group = { repoFullName: item.repoFullName, starCount: item.starCount, items: [] };
      map.set(item.repoFullName, group);
      groups.push(group);
    }
    group.items.push(item);
  }
  return groups;
}

/**
 * Splits groups into pages without ever splitting a group across pages.
 * `RepoGroup<T>` inputs count `items.length` per group; any other group shape
 * must supply `countItems` to say how many renderable items a group holds.
 */
export function computePageLayout<T>(
  groups: RepoGroup<T>[],
  approxPageSize: number,
): { boundaries: number[]; pageCount: number };
export function computePageLayout<G>(
  groups: G[],
  approxPageSize: number,
  countItems: (group: G) => number,
): { boundaries: number[]; pageCount: number };
export function computePageLayout<G>(
  groups: G[],
  approxPageSize: number,
  // The default is only reachable through the RepoGroup overload; the generic one requires countItems.
  countItems: (group: G) => number = (group) => (group as unknown as RepoGroup<unknown>).items.length,
): { boundaries: number[]; pageCount: number } {
  if (groups.length === 0) return { boundaries: [0], pageCount: 1 };

  const boundaries: number[] = [0];
  let currentPageItems = 0;
  for (let i = 0; i < groups.length; i++) {
    const count = countItems(groups[i]);
    if (currentPageItems > 0 && currentPageItems + count > approxPageSize) {
      boundaries.push(i);
      currentPageItems = 0;
    }
    currentPageItems += count;
  }

  return { boundaries, pageCount: Math.max(1, boundaries.length) };
}

// The RepoGroup overload takes `Pick<...>` so a group literal that omits the
// optional `starCount` still resolves here (TypeScript's subtype pass would
// otherwise fall through to the generic overload and lose `starCount` from the
// result type).
export function slicePageGroups<T>(
  groups: Pick<RepoGroup<T>, "repoFullName" | "items">[],
  boundaries: number[],
  pageCount: number,
  page: number,
): RepoGroup<T>[];
export function slicePageGroups<G>(
  groups: G[],
  boundaries: number[],
  pageCount: number,
  page: number,
): G[];
export function slicePageGroups<G>(
  groups: G[],
  boundaries: number[],
  pageCount: number,
  page: number,
): G[] {
  const clampedPage = Math.max(0, Math.min(page, pageCount - 1));
  const start = boundaries[clampedPage];
  const end = clampedPage + 1 < boundaries.length ? boundaries[clampedPage + 1] : groups.length;
  return groups.slice(start, end);
}

/**
 * Ensures every locked repo has a group entry, appending empty stubs for any
 * that are absent from the current data. The stubs land at the tail on purpose:
 * the caller must pipe the result through orderRepoGroups, which promotes all
 * locked groups to the front in the correct order.
 */
export function ensureLockedRepoGroups<G extends { repoFullName: string }>(
  groups: G[],
  lockedOrder: readonly string[],
  emptyFactory: (repoFullName: string) => G,
): G[] {
  const present = new Set(groups.map(g => g.repoFullName));
  const missing = lockedOrder.filter(name => !present.has(name));
  if (missing.length === 0) return groups;
  return [...groups, ...missing.map(emptyFactory)];
}

export function orderRepoGroups<G extends { repoFullName: string }>(
  groups: G[],
  lockedOrder: string[]
): G[] {
  const lockedIndex = new Map(lockedOrder.map((name, i) => [name, i]));
  const locked: G[] = [];
  const unlocked: G[] = [];

  for (const group of groups) {
    if (lockedIndex.has(group.repoFullName)) {
      locked.push(group);
    } else {
      unlocked.push(group);
    }
  }

  locked.sort((a, b) =>
    (lockedIndex.get(a.repoFullName) ?? 0) - (lockedIndex.get(b.repoFullName) ?? 0)
  );

  return [...locked, ...unlocked];
}

/**
 * Orders `items` by `order` (a list of keys produced by `keyFn`), appending any
 * items not referenced in `order` at the end, in their original relative order.
 * If two items share the same key, the later one in `items` wins. `order` is
 * walked as-is and is not itself deduplicated — a key appearing twice in `order`
 * will pull the matching item twice into the result.
 * Returns `items` unchanged (same reference) when `order` is empty.
 */
export function applyCustomOrder<T>(items: T[], order: string[], keyFn: (item: T) => string): T[] {
  if (order.length === 0) return items;

  const map = new Map<string, T>();
  for (const item of items) {
    map.set(keyFn(item), item);
  }

  const referenced = new Set<string>();
  const result: T[] = [];
  for (const key of order) {
    const item = map.get(key);
    if (item !== undefined) {
      result.push(item);
      referenced.add(key);
    }
  }

  for (const [key, item] of map) {
    if (!referenced.has(key)) {
      result.push(item);
    }
  }

  return result;
}

/**
 * Three-tier involvement check for scope filtering.
 * Shared by IssuesTab and PullRequestsTab — keep both call sites in sync.
 *
 * Tier 1: surfacedBy annotation present → pass (item was found via an involves:
 *         search for the main user or a tracked user — always relevant)
 * Tier 2: monitored repo (no surfacedBy) → field-based fallback (author/assignee)
 *         Pass reviewerLogins for PRs (only when enriched — unenriched PRs have [])
 * Tier 3: non-monitored, no surfacedBy → pass (fetched via involves:{user})
 */
export function isUserInvolved(
  item: { repoFullName: string; userLogin: string; assigneeLogins: string[]; surfacedBy?: string[] },
  login: string,
  monitoredRepos: ReadonlySet<string>,
  reviewerLogins?: string[],
): boolean {
  const surfacedBy = item.surfacedBy ?? [];
  if (surfacedBy.length > 0) return true;
  if (monitoredRepos.has(item.repoFullName.toLowerCase())) {
    return item.userLogin.toLowerCase() === login ||
      item.assigneeLogins.some(a => a.toLowerCase() === login) ||
      (reviewerLogins != null && reviewerLogins.some(r => r.toLowerCase() === login));
  }
  return true;
}

export function detectReorderedRepos(
  previousOrder: string[],
  currentOrder: string[]
): Set<string> {
  // Filter both lists to only repos present in both — ignoring additions/removals
  // so that inserting or removing a repo doesn't flag everything below it as "moved".
  const currentSet = new Set(currentOrder);
  const prevCommon = previousOrder.filter((r) => currentSet.has(r));
  const prevSet = new Set(previousOrder);
  const curCommon = currentOrder.filter((r) => prevSet.has(r));

  const moved = new Set<string>();
  const prevIndex = new Map(prevCommon.map((name, i) => [name, i]));
  for (let i = 0; i < curCommon.length; i++) {
    const prev = prevIndex.get(curCommon[i]);
    if (prev !== undefined && prev !== i) {
      moved.add(curCommon[i]);
    }
  }
  return moved;
}

export function groupKeys(groups: readonly { repoFullName: string }[]): string[] {
  return groups.map((g) => g.repoFullName);
}

export function indexGroups<G extends { repoFullName: string }>(groups: readonly G[]): Map<string, G> {
  return new Map(groups.map((g) => [g.repoFullName, g]));
}

export function arraysShallowEqual<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}
