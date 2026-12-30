/**
 * Returns `err.data` (partial data GitHub sent alongside GraphQL errors) when
 * the rejection carries a data object, otherwise null.
 */
export function extractPartialGraphqlData<T>(err: unknown): Partial<T> | null {
  return err && typeof err === "object" && "data" in err && err.data && typeof err.data === "object"
    ? err.data
    : null;
}

export function extractErroredNodeIndices(err: unknown): ReadonlySet<number> {
  const indices = new Set<number>();
  if (!err || typeof err !== "object" || !("errors" in err) || !Array.isArray(err.errors)) {
    return indices;
  }
  for (const e of err.errors) {
    if (!e || typeof e !== "object" || !("path" in e)) continue;
    const path = (e as { path?: unknown }).path;
    if (
      Array.isArray(path) &&
      path[0] === "nodes" &&
      typeof path[1] === "number" &&
      Number.isInteger(path[1]) &&
      path[1] >= 0
    ) {
      indices.add(path[1]);
    }
  }
  return indices;
}
