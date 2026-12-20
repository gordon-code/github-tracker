interface ActiveLock {
  id: number;
  rejectPromise: (reason: unknown) => void;
  stolen: boolean;
}

interface QueuedLock {
  id: number;
  grant: () => void;
  rejectPromise: (reason: unknown) => void;
  signal?: AbortSignal;
  aborted: boolean;
  onAbort?: () => void;
}

/**
 * In-memory Web Locks API fake supporting exclusive queueing, AbortSignal,
 * `steal: true`, `query()`, and inspection/reset helpers for multi-tab tests.
 */
export class FakeLockManager implements LockManager {
  private nextId = 1;
  private active = new Map<string, ActiveLock>();
  private queues = new Map<string, QueuedLock[]>();
  readonly calls: Array<{ name: string; options: LockOptions }> = [];

  request<T>(
    name: string,
    callback: LockGrantedCallback<T>,
  ): Promise<T>;
  request<T>(
    name: string,
    options: LockOptions,
    callback: LockGrantedCallback<T>,
  ): Promise<T>;
  request<T>(
    name: string,
    optionsOrCallback: LockOptions | LockGrantedCallback<T>,
    maybeCallback?: LockGrantedCallback<T>,
  ): Promise<T> {
    const options: LockOptions =
      typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
    const callback: LockGrantedCallback<T> =
      typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback!;

    this.calls.push({ name, options: { ...options } });

    if (options.steal && (options.signal !== undefined || options.ifAvailable !== undefined)) {
      return Promise.reject(
        new DOMException(
          "The 'steal' option may not be combined with 'signal' or 'ifAvailable'.",
          "NotSupportedError",
        ),
      );
    }

    const id = this.nextId++;

    return new Promise<T>((resolve, reject) => {
      const startHolder = (): void => {
        const lockEntry: ActiveLock = {
          id,
          rejectPromise: reject,
          stolen: false,
        };
        this.active.set(name, lockEntry);

        let result: Promise<T>;
        try {
          result = Promise.resolve(
            callback({ name, mode: options.mode ?? "exclusive" }),
          );
        } catch (err) {
          result = Promise.reject(err);
        }

        void (async () => {
          try {
            const value = await result;
            if (!lockEntry.stolen) {
              if (this.active.get(name)?.id === id) {
                this.active.delete(name);
              }
              resolve(value);
              this.grantNext(name);
            }
          } catch (err: unknown) {
            if (!lockEntry.stolen) {
              if (this.active.get(name)?.id === id) {
                this.active.delete(name);
              }
              reject(err);
              this.grantNext(name);
            }
          }
        })();
      };

      if (options.steal) {
        const incumbent = this.active.get(name);
        if (incumbent) {
          incumbent.stolen = true;
          this.active.delete(name);
          incumbent.rejectPromise(
            new DOMException(
              "Lock broken by another request with the 'steal' option.",
              "AbortError",
            ),
          );
        }
        startHolder();
        return;
      }

      if (options.signal?.aborted) {
        reject(new DOMException("The request was aborted.", "AbortError"));
        return;
      }

      if (!this.active.has(name)) {
        startHolder();
        return;
      }

      let queue = this.queues.get(name);
      if (!queue) {
        queue = [];
        this.queues.set(name, queue);
      }

      const queued: QueuedLock = {
        id,
        grant: startHolder,
        rejectPromise: reject,
        signal: options.signal,
        aborted: false,
      };

      if (options.signal) {
        const onAbort = (): void => {
          queued.aborted = true;
          const q = this.queues.get(name);
          if (q) {
            const idx = q.indexOf(queued);
            if (idx !== -1) q.splice(idx, 1);
          }
          queued.rejectPromise(new DOMException("The request was aborted.", "AbortError"));
        };
        queued.onAbort = onAbort;
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      queue.push(queued);
    });
  }

  query(): Promise<LockManagerSnapshot> {
    const held: LockInfo[] = [];
    for (const name of this.active.keys()) {
      held.push({ name, mode: "exclusive" });
    }
    const pending: LockInfo[] = [];
    for (const [name, q] of this.queues.entries()) {
      for (const _ of q) {
        pending.push({ name, mode: "exclusive" });
      }
    }
    return Promise.resolve({ held, pending });
  }

  getActiveCount(name: string): number {
    return this.active.has(name) ? 1 : 0;
  }

  getQueueLength(name: string): number {
    return this.queues.get(name)?.length ?? 0;
  }

  reset(): void {
    for (const queue of this.queues.values()) {
      for (const entry of queue) {
        if (entry.signal && entry.onAbort) {
          entry.signal.removeEventListener("abort", entry.onAbort);
        }
      }
    }
    this.active.clear();
    this.queues.clear();
    this.calls.length = 0;
  }

  private grantNext(name: string): void {
    const queue = this.queues.get(name);
    if (!queue) return;
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (next.aborted) continue;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      next.grant();
      return;
    }
  }
}
