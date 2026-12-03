interface CacheEntry<T> {
  value: T;
  sizeBytes: number;
  cachedAt: number;
  expiresAt: number;
  staleUntil: number;
}

export interface CacheLookupResult<T> {
  value: T;
  fresh: boolean;
  cachedAt: number;
  ageMs: number;
}

export function estimateValueBytes(value: unknown): number {
  if (value === null || value === undefined) return 8;
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  if (Buffer.isBuffer(value)) return value.byteLength;
  try {
    return Buffer.byteLength(JSON.stringify(value) || '', 'utf8');
  } catch {
    return 1024;
  }
}

export class MemoryLruCache<T> {
  private readonly store = new Map<string, CacheEntry<T>>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private totalBytes = 0;
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly maxSingleEntryBytes: number;

  constructor(opts: {
    maxEntries: number;
    maxTotalBytes: number;
    maxSingleEntryBytes?: number;
    persistNamespace?: string;
  }) {
    this.maxEntries = Math.max(10, opts.maxEntries);
    this.maxTotalBytes = Math.max(1024 * 1024, opts.maxTotalBytes);
    this.maxSingleEntryBytes =
      opts.maxSingleEntryBytes ?? Math.floor(this.maxTotalBytes * 0.25);
  }

  get(key: string): CacheLookupResult<T> | null {
    const entry = this.store.get(key);
    if (!entry) return null;

    const now = Date.now();
    if (now > entry.staleUntil) {
      this.delete(key);
      return null;
    }

    // Refresh LRU order
    this.store.delete(key);
    this.store.set(key, entry);

    return {
      value: entry.value,
      fresh: now <= entry.expiresAt,
      cachedAt: entry.cachedAt,
      ageMs: Math.max(0, now - entry.cachedAt),
    };
  }

  set(
    key: string,
    value: T,
    ttlMs: number,
    staleGraceMs = ttlMs * 4,
    sizeBytesOverride?: number,
  ): void {
    const sizeBytes = sizeBytesOverride ?? estimateValueBytes(value);
    if (sizeBytes <= 0 || sizeBytes > this.maxSingleEntryBytes) {
      return;
    }

    this.delete(key);
    this.pruneExpired();

    while (
      this.store.size >= this.maxEntries ||
      (this.store.size > 0 && this.totalBytes + sizeBytes > this.maxTotalBytes)
    ) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      this.delete(oldestKey);
    }

    const now = Date.now();
    this.store.set(key, {
      value,
      sizeBytes,
      cachedAt: now,
      expiresAt: now + Math.max(1000, ttlMs),
      staleUntil: now + Math.max(ttlMs, staleGraceMs),
    });
    this.totalBytes += sizeBytes;
  }

  delete(key: string): boolean {
    const existing = this.store.get(key);
    if (!existing) return false;
    this.store.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - existing.sizeBytes);
    return true;
  }

  clear(): void {
    this.store.clear();
    this.totalBytes = 0;
  }

  stats(): { entries: number; totalBytes: number } {
    return { entries: this.store.size, totalBytes: this.totalBytes };
  }

  async coalesce<R>(key: string, loader: () => Promise<R>): Promise<R> {
    const existing = this.inflight.get(key) as Promise<R> | undefined;
    if (existing) {
      return existing;
    }

    const promise = loader().finally(() => {
      if (this.inflight.get(key) === promise) {
        this.inflight.delete(key);
      }
    });
    this.inflight.set(key, promise);
    return promise;
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.store.entries()) {
      if (now > entry.staleUntil) {
        this.store.delete(key);
        this.totalBytes = Math.max(0, this.totalBytes - entry.sizeBytes);
      }
    }
  }
}
