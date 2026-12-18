export function setsEqual<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

/** Items from `next` win by id; items from `previous` absent from `next` are kept after them. */
export function mergeById<T extends { id: number }>(previous: readonly T[], next: readonly T[]): T[] {
  if (previous.length === 0) return [...next];
  const nextIds = new Set(next.map((item) => item.id));
  return [...next, ...previous.filter((item) => !nextIds.has(item.id))];
}
