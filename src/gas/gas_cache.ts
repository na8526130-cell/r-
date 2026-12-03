import crypto from 'node:crypto';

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

interface GasNativeCache {
  get(key: string): string | null;
  put(key: string, value: string, expirationInSeconds?: number): void;
  getAll(keys: string[]): Record<string, string>;
  putAll(values: Record<string, string>, expirationInSeconds?: number): void;
  remove(key: string): void;
  removeAll(keys: string[]): void;
}

function getScriptCacheSafe(): GasNativeCache | null {
  try {
    const g = globalThis as unknown as {
      CacheService?: { getScriptCache?: () => GasNativeCache | null };
    };
    return g.CacheService?.getScriptCache?.() ?? null;
  } catch {
    return null;
  }
}

interface StoredEnvelope<T> {
  cachedAt: number;
  expiresAt: number;
  staleUntil: number;
  value: T;
}

interface ChunkManifest {
  __chunked: true;
  count: number;
}

const GAS_MAX_KEY_PREFIX_LEN = 40;
const GAS_CHUNK_SIZE = 85000;
const GAS_MAX_PAYLOAD_CHARS = 1200000;
const GAS_MAX_CHUNK_COUNT = 16;
const GAS_MAX_TTL_SEC = 21600; // 6 hours max for CacheService

export class GasScriptCache<T = unknown> {
  private readonly l1 = new Map<string, CacheEntry<T>>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly knownChunked = new Set<string>();
  private readonly namespace: string;

  constructor(namespace: string) {
    this.namespace = namespace;
  }

  private toShortKey(rawKey: string): string {
    const hash = crypto
      .createHash('sha256')
      .update(`${this.namespace}:${rawKey}`)
      .digest('hex')
      .slice(0, GAS_MAX_KEY_PREFIX_LEN);
    return `sl_${hash}`;
  }

  private toChunkMetaKey(shortKey: string): string {
    return `${shortKey}__chunk_meta`;
  }

  get(key: string): CacheLookupResult<T> | null {
    const now = Date.now();
    const l1Hit = this.l1.get(key);
    if (l1Hit) {
      if (now > l1Hit.staleUntil) {
        this.l1.delete(key);
      } else {
        this.l1.delete(key);
        this.l1.set(key, l1Hit);
        return {
          value: l1Hit.value,
          fresh: now <= l1Hit.expiresAt,
          cachedAt: l1Hit.cachedAt,
          ageMs: Math.max(0, now - l1Hit.cachedAt),
        };
      }
    }

    const scriptCache = getScriptCacheSafe();
    if (!scriptCache) return null;

    const shortKey = this.toShortKey(key);
    const metaKey = this.toChunkMetaKey(shortKey);
    try {
      const topHit = scriptCache.getAll([shortKey, metaKey]);
      let serialized = topHit[shortKey] ?? null;

      if (!serialized && topHit[metaKey]) {
        this.knownChunked.add(shortKey);
        const manifest = JSON.parse(topHit[metaKey]) as ChunkManifest;
        if (
          !manifest.__chunked ||
          !Number.isFinite(manifest.count) ||
          manifest.count <= 0 ||
          manifest.count > GAS_MAX_CHUNK_COUNT
        ) {
          scriptCache.remove(metaKey);
          return null;
        }
        const chunkKeys: string[] = [];
        for (let i = 0; i < manifest.count; i++) {
          chunkKeys.push(`${shortKey}_c${i}`);
        }
        const fetched = scriptCache.getAll(chunkKeys);
        const parts: string[] = [];
        for (const ck of chunkKeys) {
          if (typeof fetched[ck] !== 'string') {
            scriptCache.removeAll([metaKey, ...chunkKeys]);
            return null;
          }
          parts.push(fetched[ck]);
        }
        serialized = parts.join('');
      } else if (serialized && serialized.startsWith('{"__chunked":true')) {
        const manifest = JSON.parse(serialized) as ChunkManifest;
        if (!manifest.__chunked || !Number.isFinite(manifest.count) || manifest.count <= 0) {
          return null;
        }
        const chunkKeys: string[] = [];
        for (let i = 0; i < manifest.count; i++) {
          chunkKeys.push(`${shortKey}_c${i}`);
        }
        const fetched = scriptCache.getAll(chunkKeys);
        const parts: string[] = [];
        for (const ck of chunkKeys) {
          if (typeof fetched[ck] !== 'string') {
            scriptCache.removeAll([shortKey, ...chunkKeys]);
            return null;
          }
          parts.push(fetched[ck]);
        }
        serialized = parts.join('');
      }

      if (!serialized) return null;

      const env = JSON.parse(serialized) as StoredEnvelope<T>;
      if (!env || typeof env.staleUntil !== 'number' || now > env.staleUntil) {
        this.delete(key);
        return null;
      }

      const sizeBytes = estimateValueBytes(env.value);
      this.l1.delete(key);
      this.l1.set(key, {
        value: env.value,
        sizeBytes,
        cachedAt: env.cachedAt,
        expiresAt: env.expiresAt,
        staleUntil: env.staleUntil,
      });
      if (this.l1.size > 120) {
        const oldest = this.l1.keys().next().value;
        if (oldest !== undefined) this.l1.delete(oldest);
      }

      return {
        value: env.value,
        fresh: now <= env.expiresAt,
        cachedAt: env.cachedAt,
        ageMs: Math.max(0, now - env.cachedAt),
      };
    } catch {
      return null;
    }
  }

  set(key: string, value: T, ttlMs: number, staleGraceMs = ttlMs * 4): void {
    const now = Date.now();
    const cachedAt = now;
    const expiresAt = now + Math.max(1000, ttlMs);
    const staleUntil = now + Math.max(ttlMs, staleGraceMs);
    const sizeBytes = estimateValueBytes(value);

    this.l1.set(key, {
      value,
      sizeBytes,
      cachedAt,
      expiresAt,
      staleUntil,
    });
    if (this.l1.size > 120) {
      const oldest = this.l1.keys().next().value;
      if (oldest !== undefined) this.l1.delete(oldest);
    }

    const scriptCache = getScriptCacheSafe();
    if (!scriptCache) return;

    const shortKey = this.toShortKey(key);
    const metaKey = this.toChunkMetaKey(shortKey);
    const ttlSec = Math.max(
      60,
      Math.min(GAS_MAX_TTL_SEC, Math.ceil((staleUntil - now) / 1000)),
    );

    try {
      const env: StoredEnvelope<T> = { cachedAt, expiresAt, staleUntil, value };
      const serialized = JSON.stringify(env);
      if (serialized.length > GAS_MAX_PAYLOAD_CHARS) {
        return;
      }

      if (serialized.length <= GAS_CHUNK_SIZE) {
        if (this.knownChunked.has(shortKey)) {
          scriptCache.remove(metaKey);
          this.knownChunked.delete(shortKey);
        }
        scriptCache.put(shortKey, serialized, ttlSec);
        return;
      }

      const count = Math.ceil(serialized.length / GAS_CHUNK_SIZE);
      if (count > GAS_MAX_CHUNK_COUNT) {
        return;
      }
      const batch: Record<string, string> = {};
      for (let i = 0; i < count; i++) {
        batch[`${shortKey}_c${i}`] = serialized.slice(
          i * GAS_CHUNK_SIZE,
          (i + 1) * GAS_CHUNK_SIZE,
        );
      }
      batch[metaKey] = JSON.stringify({ __chunked: true, count });
      this.knownChunked.add(shortKey);
      scriptCache.remove(shortKey);
      scriptCache.putAll(batch, ttlSec);
    } catch {
      // Ignore ScriptCache quota errors
    }
  }

  delete(key: string): boolean {
    const existed = this.l1.delete(key);
    const scriptCache = getScriptCacheSafe();
    if (scriptCache) {
      const shortKey = this.toShortKey(key);
      const metaKey = this.toChunkMetaKey(shortKey);
      try {
        const hit = scriptCache.getAll([shortKey, metaKey]);
        const metaRaw = hit[metaKey] || hit[shortKey];
        if (metaRaw && metaRaw.startsWith('{"__chunked":true')) {
          const manifest = JSON.parse(metaRaw) as ChunkManifest;
          if (manifest.count > 0 && manifest.count <= 64) {
            const keys = [shortKey, metaKey];
            for (let i = 0; i < manifest.count; i++) {
              keys.push(`${shortKey}_c${i}`);
            }
            scriptCache.removeAll(keys);
            return true;
          }
        }
        scriptCache.removeAll([shortKey, metaKey]);
      } catch {
        // ignore
      }
    }
    return existed;
  }

  clear(): void {
    this.l1.clear();
  }

  coalesce<R>(key: string, loader: () => Promise<R>): Promise<R> {
    const existing = this.inflight.get(key) as Promise<R> | undefined;
    if (existing) return existing;
    const result = loader();
    if (result && typeof (result as unknown as { then?: unknown }).then === 'function') {
      const promise = (result as Promise<R>).finally(() => {
        if (this.inflight.get(key) === promise) {
          this.inflight.delete(key);
        }
      });
      this.inflight.set(key, promise);
      return promise;
    }
    return result;
  }
}

export class MemoryLruCache<T> {
  private readonly store = new Map<string, CacheEntry<T>>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly persistentCache: GasScriptCache<T> | null;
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
    this.maxTotalBytes = Math.max(256 * 1024, opts.maxTotalBytes);
    this.maxSingleEntryBytes =
      opts.maxSingleEntryBytes ?? Math.floor(this.maxTotalBytes * 0.25);
    const ns = opts.persistNamespace ?? `lru_${this.maxEntries}_${this.maxTotalBytes}`;
    this.persistentCache = new GasScriptCache<T>(ns);
  }

  get(key: string): CacheLookupResult<T> | null {
    const entry = this.store.get(key);
    if (entry) {
      const now = Date.now();
      if (now > entry.staleUntil) {
        this.delete(key);
      } else {
        this.store.delete(key);
        this.store.set(key, entry);
        return {
          value: entry.value,
          fresh: now <= entry.expiresAt,
          cachedAt: entry.cachedAt,
          ageMs: Math.max(0, now - entry.cachedAt),
        };
      }
    }

    if (this.persistentCache) {
      const hit = this.persistentCache.get(key);
      if (hit) {
        return hit;
      }
    }

    return null;
  }

  private deleteLocal(key: string): boolean {
    const existing = this.store.get(key);
    if (!existing) return false;
    this.store.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - existing.sizeBytes);
    return true;
  }

  set(
    key: string,
    value: T,
    ttlMs: number,
    staleGraceMs = ttlMs * 4,
    sizeBytesOverride?: number,
  ): void {
    if (this.persistentCache) {
      this.persistentCache.set(key, value, ttlMs, staleGraceMs);
    }

    const sizeBytes = sizeBytesOverride ?? estimateValueBytes(value);
    if (sizeBytes <= 0 || sizeBytes > this.maxSingleEntryBytes) {
      return;
    }

    this.deleteLocal(key);
    this.pruneExpired();

    while (
      this.store.size >= this.maxEntries ||
      (this.store.size > 0 && this.totalBytes + sizeBytes > this.maxTotalBytes)
    ) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      this.deleteLocal(oldestKey);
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
    if (this.persistentCache) {
      this.persistentCache.delete(key);
    }
    return this.deleteLocal(key);
  }

  clear(): void {
    this.store.clear();
    this.totalBytes = 0;
    this.persistentCache?.clear();
  }

  stats(): { entries: number; totalBytes: number } {
    return { entries: this.store.size, totalBytes: this.totalBytes };
  }

  coalesce<R>(key: string, loader: () => Promise<R>): Promise<R> {
    const existing = this.inflight.get(key) as Promise<R> | undefined;
    if (existing) {
      return existing;
    }

    const result = loader();
    if (result && typeof (result as unknown as { then?: unknown }).then === 'function') {
      const promise = (result as Promise<R>).finally(() => {
        if (this.inflight.get(key) === promise) {
          this.inflight.delete(key);
        }
      });
      this.inflight.set(key, promise);
      return promise;
    }
    return result;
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
