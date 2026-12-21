import type { KvStoreLike } from "../types.js";

interface MirrorEntry {
  value: string | null;
  expiresAtMs: number;
}

/**
 * Short-lived (default 60s) per-isolate read-your-own-writes mirror for Cloudflare KV.
 * Prevents immediate post-write stale reads from eventual consistency while ensuring
 * multi-isolate Workers automatically resync from KV after the TTL window expires.
 */
export class KvMirrorCache {
  private readonly store = new WeakMap<KvStoreLike, MirrorEntry>();
  private readonly ttlMs: number;

  constructor(ttlMs = 60_000) {
    this.ttlMs = ttlMs;
  }

  get(kv: KvStoreLike, nowMs: number): { hit: true; value: string | null } | { hit: false } {
    const entry = this.store.get(kv);
    if (!entry) return { hit: false };
    if (nowMs >= entry.expiresAtMs) {
      this.store.delete(kv);
      return { hit: false };
    }
    return { hit: true, value: entry.value };
  }

  set(kv: KvStoreLike, value: string | null, nowMs: number): void {
    this.store.set(kv, {
      value,
      expiresAtMs: nowMs + this.ttlMs,
    });
  }
}
