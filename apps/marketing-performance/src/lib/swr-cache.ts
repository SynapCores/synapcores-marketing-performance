/**
 * Tiny stale-while-revalidate cache for expensive, slowly changing report
 * inputs (the visitor context in event-store.ts). Plain module, no I/O, so it
 * can be unit-tested.
 *
 * - Fresh (age < freshMs): the cached value is returned.
 * - Stale (freshMs <= age < maxStaleMs): the cached value is returned at once
 *   and ONE background refresh starts (single flight). The next caller gets the
 *   refreshed value once it has arrived. A failed refresh keeps the old value
 *   (it is retried by the next caller) until it is maxStaleMs old.
 * - Missing or older than maxStaleMs: the caller waits for a load. Concurrent
 *   callers share it; a failed load is not cached.
 * - invalidate() forgets entries; a load that was in flight when its entry was
 *   invalidated still answers its waiting callers but is not kept.
 *
 * Age counts from when the value arrived, not from when its load started.
 *
 * refreshDelayMs delays the start of a background refresh, so it doesn't
 * compete with the statements of the page that is being rendered right now
 * (the engine runs a handful of statements at a time). The stale value is
 * served meanwhile; the refresh counts as in flight from the moment it is
 * scheduled, so it still starts only once.
 */
export interface SwrCacheOptions {
  freshMs: number;
  maxStaleMs: number;
  /** Delay before a background refresh starts (default 0). */
  refreshDelayMs?: number;
  now?: () => number;
  /** Called when a background refresh fails (the stale value stays). */
  onRefreshError?: (err: unknown) => void;
}

interface Slot<V> {
  value?: V;
  at: number;
  /** set(): the value counts as fresh until this time even past freshMs. */
  freshUntil?: number;
  /** When set() last stored a value: a load started before it doesn't replace it. */
  setAt?: number;
  /** set(): the value may be served stale (with a background refresh) until this time even past maxStaleMs. */
  staleUntil?: number;
  inflight?: Promise<V>;
}

export interface SwrCacheStats {
  fresh: number;
  stale: number;
  loads: number;
  refreshes: number;
  refreshErrors: number;
}

export class SwrCache<K, V> {
  readonly freshMs: number;
  readonly maxStaleMs: number;
  readonly refreshDelayMs: number;
  private readonly now: () => number;
  private readonly onRefreshError?: (err: unknown) => void;
  private readonly slots = new Map<K, Slot<V>>();
  private readonly counters: SwrCacheStats = { fresh: 0, stale: 0, loads: 0, refreshes: 0, refreshErrors: 0 };

  constructor(opts: SwrCacheOptions) {
    this.freshMs = Math.max(0, Math.floor(opts.freshMs));
    this.maxStaleMs = Math.max(this.freshMs, Math.floor(opts.maxStaleMs));
    this.refreshDelayMs = Math.max(0, Math.floor(opts.refreshDelayMs ?? 0));
    this.now = opts.now ?? (() => performance.now()); // monotonic: a wall-clock step can't make a value look fresh
    this.onRefreshError = opts.onRefreshError;
  }

  get(key: K, load: () => Promise<V>): Promise<V> {
    const slot = this.slots.get(key);
    const now = this.now();
    if (slot && slot.value !== undefined) {
      const age = now - slot.at;
      if (age < this.freshMs || (slot.freshUntil !== undefined && now < slot.freshUntil)) {
        this.counters.fresh++;
        return Promise.resolve(slot.value);
      }
      if (age < this.maxStaleMs || (slot.staleUntil !== undefined && now < slot.staleUntil)) {
        this.counters.stale++;
        if (!slot.inflight) this.start(key, slot, load, true);
        return Promise.resolve(slot.value);
      }
    }
    if (slot?.inflight) return slot.inflight;
    const s: Slot<V> = slot ?? { at: 0 };
    if (!slot) this.slots.set(key, s);
    if (slot && slot.value !== undefined) {
      // Too old to serve: drop the value so nobody gets it while we wait.
      delete s.value;
    }
    return this.start(key, s, load, false);
  }

  /**
   * Store a value loaded elsewhere (the rollup refresh keeps the visitor
   * context warm this way). It counts as fresh for max(freshMs, freshForMs),
   * capped at maxStaleMs, and may be served stale (with one background
   * refresh) for max(maxStaleMs, staleForMs). A load that started before this
   * set() doesn't replace the value when it lands.
   */
  set(key: K, value: V, opts: { freshForMs?: number; staleForMs?: number } = {}): void {
    const now = this.now();
    const slot = this.slots.get(key) ?? { at: 0 };
    slot.value = value;
    slot.at = now;
    slot.setAt = now;
    const extra = Math.min(Math.max(0, Math.floor(opts.freshForMs ?? 0)), this.maxStaleMs);
    if (extra > this.freshMs) slot.freshUntil = now + extra;
    else delete slot.freshUntil;
    const stale = Math.max(0, Math.floor(opts.staleForMs ?? 0));
    if (stale > this.maxStaleMs) slot.staleUntil = now + stale;
    else delete slot.staleUntil;
    this.slots.set(key, slot);
  }

  /** Milliseconds since the cached value arrived (undefined: none cached). */
  ageOf(key: K): number | undefined {
    const slot = this.slots.get(key);
    return slot && slot.value !== undefined ? this.now() - slot.at : undefined;
  }

  invalidate(key?: K): void {
    if (key === undefined) this.slots.clear();
    else this.slots.delete(key);
  }

  stats(): SwrCacheStats {
    return { ...this.counters };
  }

  private start(key: K, slot: Slot<V>, load: () => Promise<V>, background: boolean): Promise<V> {
    if (background) this.counters.refreshes++;
    else this.counters.loads++;
    const run = (): Promise<V> => {
      try {
        return load();
      } catch (err) {
        return Promise.reject(err);
      }
    };
    const startedAt = this.now();
    const p: Promise<V> =
      background && this.refreshDelayMs > 0
        ? new Promise<V>((resolve, reject) => {
            const t = setTimeout(() => run().then(resolve, reject), this.refreshDelayMs);
            (t as { unref?: () => void }).unref?.();
          })
        : run();
    const inflight = p.then(
      (value) => {
        if (this.slots.get(key) === slot && slot.inflight === inflight) {
          // A set() that happened while this load ran holds newer data: keep it.
          if (slot.setAt === undefined || startedAt >= slot.setAt || slot.value === undefined) {
            slot.value = value;
            slot.at = this.now();
            delete slot.freshUntil;
            delete slot.staleUntil;
          }
          delete slot.inflight;
        }
        return value;
      },
      (err: unknown) => {
        if (this.slots.get(key) === slot && slot.inflight === inflight) {
          delete slot.inflight;
          if (slot.value === undefined) this.slots.delete(key);
        }
        throw err;
      },
    );
    slot.inflight = inflight;
    if (background) {
      inflight.catch((err: unknown) => {
        this.counters.refreshErrors++;
        try {
          this.onRefreshError?.(err);
        } catch {
          /* never let a logger break the cache */
        }
      });
    }
    return inflight;
  }
}
