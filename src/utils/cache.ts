interface CacheEntry<T> {
  expiresAt: number;
  value: T;
}

/**
 * Bounded LRU + TTL cache with in-flight request deduplication (singleflight)
 * and defensive cloning so callers cannot mutate cached payloads.
 */
export class BoundedTtlCache<T> {
  private readonly store = new Map<string, CacheEntry<T>>();
  private readonly inflight = new Map<string, Promise<T>>();
  private readonly maxEntries: number;
  private readonly nowFn: () => number;

  constructor(maxEntries = 256, nowFn: () => number = () => Date.now()) {
    this.maxEntries = Math.max(1, maxEntries);
    this.nowFn = nowFn;
  }

  get size(): number {
    return this.store.size;
  }

  get(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (this.nowFn() >= entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    // Refresh LRU order
    this.store.delete(key);
    this.store.set(key, entry);
    return structuredClone(entry.value);
  }

  set(key: string, value: T, ttlMs: number): void {
    const now = this.nowFn();
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      this.evictExpired(now);
      while (this.store.size >= this.maxEntries) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey === undefined) break;
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, {
      expiresAt: now + ttlMs,
      value: structuredClone(value),
    });
  }

  async getOrLoad(key: string, ttlMs: number, loader: () => Promise<T>): Promise<T> {
    const hit = this.get(key);
    if (hit !== undefined) {
      return hit;
    }

    const pending = this.inflight.get(key);
    if (pending) {
      return structuredClone(await pending);
    }

    const promise = (async () => {
      const value = await loader();
      this.set(key, value, ttlMs);
      return value;
    })();

    this.inflight.set(key, promise);
    try {
      return structuredClone(await promise);
    } finally {
      this.inflight.delete(key);
    }
  }

  clear(): void {
    this.store.clear();
    this.inflight.clear();
  }

  private evictExpired(now: number): void {
    for (const [key, entry] of this.store) {
      if (now >= entry.expiresAt) {
        this.store.delete(key);
      }
    }
  }
}
