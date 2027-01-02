export function isPrimaryRateLimitError(err: unknown, errors: readonly { type?: unknown }[]): boolean {
  if (errors.some((e) => e?.type === "RATE_LIMITED")) return true;
  if (!err || typeof err !== "object") return false;
  const e = err as {
    status?: unknown;
    headers?: Record<string, string | number | undefined>;
    response?: { status?: unknown; headers?: Record<string, string | number | undefined> };
  };
  const status = e.status ?? e.response?.status;
  if (status !== 403 && status !== 429) return false;
  const remaining = e.response?.headers?.["x-ratelimit-remaining"] ?? e.headers?.["x-ratelimit-remaining"];
  return remaining !== undefined && String(remaining) === "0";
}

export function isUnauthorizedError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { status?: unknown; response?: { status?: unknown } };
  return e.status === 401 || e.response?.status === 401;
}

/** Releases an unconsumed response body so the connection can be reused. */
export function discardResponseBody(resp: Response): void {
  void Promise.resolve(resp.body?.cancel()).catch(() => {});
}

/** Throws the reason of the first rejected result that is a 401; other results are ignored. */
export function rethrowIfUnauthorized(settled: readonly PromiseSettledResult<unknown>[]): void {
  for (const s of settled) {
    if (s.status === "rejected" && isUnauthorizedError(s.reason)) {
      throw s.reason;
    }
  }
}
