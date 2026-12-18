/**
 * Structured offline cache for domain data (trades, notifications).
 *
 * Design goals
 * ────────────
 * 1. Stale-while-revalidate: callers receive cached data immediately, then
 *    refresh in the background when online.
 * 2. Per-domain TTLs: trades list = 5 min, individual trades = 10 min,
 *    notifications = 2 min.  Expired entries are served but flagged as stale.
 * 3. Write-path passthrough: mutations (create, deposit, confirm, etc.) are
 *    queued in the offline write queue (see offlineWriteQueue.ts / issue #74)
 *    when offline; cache is invalidated on success.
 * 4. Conflict resolution: local writes never silently overwrite newer server
 *    data.  See CONFLICT_MATRIX below and docs/offline-cache-conflict-matrix.md.
 * 5. Storage quota: total serialised payload is capped at QUOTA_BYTES.  When
 *    full, the LRU domain + key is evicted first.
 * 6. Corruption recovery: any JSON parse / structure error clears the cache
 *    for that domain and continues; the app never hard-crashes on bad storage.
 * 7. Survives restarts: backed by localStorage (available SSR-safe via guard).
 *
 * ──────────────────────────────────────────────────────────────────────────
 * CONFLICT MATRIX (server wins on freshness; see docs for full rationale)
 * ──────────────────────────────────────────────────────────────────────────
 *
 * | Scenario                             | Winner  | Behaviour                          |
 * |--------------------------------------|---------|-------------------------------------|
 * | Online write succeeds                | Server  | Cache invalidated; fresh fetch      |
 * | Offline queue replayed; server 2xx   | Server  | Response written to cache           |
 * | Offline queue replayed; server 409   | Server  | Local entry evicted; user notified  |
 * | Server data newer than local         | Server  | Overwrites local; staleness cleared |
 * | Local data newer (clock skew ≤30s)   | Server  | Server still wins; clock skew noted |
 * | Corruption in storage                | Neither | Domain cache cleared; fresh fetch   |
 *
 * The full matrix including merge rules for list vs. detail entries is
 * documented in docs/offline-cache-conflict-matrix.md.
 * ──────────────────────────────────────────────────────────────────────────
 */

// ─── Constants ─────────────────────────────────────────────────────────────

/** Maximum total bytes stored under the STORAGE_PREFIX namespace. */
export const QUOTA_BYTES = 2 * 1024 * 1024; // 2 MB

const STORAGE_PREFIX = "amana_cache_v1";

/**
 * User-scoped localStorage keys that hold sensitive data (trade drafts,
 * wallet/notification state, offline write queue).  These are purged on
 * explicit wallet disconnect (see useAuth.signOut).
 */
export const SENSITIVE_STORAGE_KEYS: readonly string[] = [
  "offlineCache",
  "notificationStore",
  "tradeDrafts",
  "trade_drafts",
  "offlineWriteQueue",
  "offline_write_queue",
  "walletCache",
  "wallet_cache",
];

/** TTLs in milliseconds per domain. */
export const TTL_MS: Record<CacheDomain, number> = {
  trades_list: 5 * 60 * 1000,    // 5 min
  trade_detail: 10 * 60 * 1000,  // 10 min
  notifications: 2 * 60 * 1000,  // 2 min
};

// ─── Types ──────────────────────────────────────────────────────────────────

export type CacheDomain = "trades_list" | "trade_detail" | "notifications";

export interface CacheEntry<T> {
  data: T;
  /** Unix timestamp (ms) when the entry was written. */
  cachedAt: number;
  /** Unix timestamp (ms) when the entry was last read (for true LRU eviction). */
  lastAccessedAt?: number;
  /** True when cachedAt + TTL has elapsed but data is still served. */
  isStale: boolean;
}

export interface CacheReadResult<T> {
  entry: CacheEntry<T> | null;
  /** True when an entry exists but TTL has elapsed. */
  isStale: boolean;
  /** True when no entry exists for this key. */
  isMiss: boolean;
}

// ─── Storage helpers ────────────────────────────────────────────────────────

function storageKey(domain: CacheDomain, key: string): string {
  return `${STORAGE_PREFIX}:${domain}:${key}`;
}

function isBrowser(): boolean {
  return typeof window !== "undefined" && typeof localStorage !== "undefined";
}

/**
 * Compute total bytes used across all cache keys.
 * Used for quota enforcement.
 */
export function getCacheUsageBytes(): number {
  if (!isBrowser()) return 0;
  let total = 0;
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k?.startsWith(STORAGE_PREFIX)) {
      total += (localStorage.getItem(k)?.length ?? 0) * 2; // UTF-16 ~ 2 bytes/char
    }
  }
  return total;
}

/**
 * Evict all expired or corrupt cache entries across domains.
 * Returns the number of entries evicted.
 */
export function evictExpiredEntries(now = Date.now()): number {
  if (!isBrowser()) return 0;
  const toRemove: string[] = [];

  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k?.startsWith(`${STORAGE_PREFIX}:`)) continue;
    const parts = k.split(":");
    const domain = parts[1] as CacheDomain | undefined;
    const ttl = domain && domain in TTL_MS ? TTL_MS[domain] : TTL_MS.trades_list;
    try {
      const raw = localStorage.getItem(k);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as { cachedAt?: number };
      if (typeof parsed.cachedAt !== "number" || now - parsed.cachedAt > ttl * 2) {
        toRemove.push(k);
      }
    } catch {
      toRemove.push(k);
    }
  }

  toRemove.forEach((k) => localStorage.removeItem(k));
  return toRemove.length;
}

/**
 * Evict the single least-recently-used cache entry to free space.
 * Called when a write would exceed QUOTA_BYTES.
 */
function evictLRU(): void {
  if (!isBrowser()) return;
  let oldestKey: string | null = null;
  let oldestTime = Infinity;

  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k?.startsWith(STORAGE_PREFIX)) continue;
    try {
      const raw = localStorage.getItem(k);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as { cachedAt?: number; lastAccessedAt?: number };
      const t = parsed.lastAccessedAt ?? parsed.cachedAt ?? 0;
      if (t < oldestTime) {
        oldestTime = t;
        oldestKey = k;
      }
    } catch {
      // Corrupt entry — evict it first
      oldestKey = k;
      break;
    }
  }

  if (oldestKey) {
    localStorage.removeItem(oldestKey);
  }
}

// ─── Core read / write ───────────────────────────────────────────────────────

/**
 * Write a value into the cache under domain + key.
 * Evicts expired entries first, then enforces quota by evicting LRU entries until enough space exists.
 */
// Writes go to localStorage, which is synchronous, so two callers can never
// interleave inside one write. No IndexedDB transactions are opened here, so
// TransactionInactiveError cannot occur from this module (#423).
export function cacheWrite<T>(
  domain: CacheDomain,
  key: string,
  data: T,
): void {
  if (!isBrowser()) return;

  evictExpiredEntries();

  const now = Date.now();
  const entry: CacheEntry<T> = {
    data,
    cachedAt: now,
    lastAccessedAt: now,
    isStale: false,
  };

  const serialised = JSON.stringify(entry);
  const entryBytes = serialised.length * 2;

  // Guard: a single payload larger than the entire quota can never fit.
  // Fail cleanly without evicting valid cached entries.
  if (entryBytes > QUOTA_BYTES) {
    return;
  }

  // Collect namespace entries and byte lengths in a single pass, then evict
  // least-recently-used entries until the new entry fits.
  const targetKey = storageKey(domain, key);
  const candidates: Array<{ key: string; bytes: number; lastUsed: number }> = [];
  let totalBytes = 0;

  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k?.startsWith(STORAGE_PREFIX)) continue;
    const raw = localStorage.getItem(k);
    if (!raw) continue;
    const bytes = raw.length * 2;
    totalBytes += bytes;
    if (k === targetKey) continue; // overwriting this key frees its old bytes
    let lastUsed = 0;
    try {
      const parsed = JSON.parse(raw) as { cachedAt?: number; lastAccessedAt?: number };
      lastUsed = parsed.lastAccessedAt ?? parsed.cachedAt ?? 0;
    } catch {
      // Corrupt entry — evict first
      lastUsed = -Infinity;
    }
    candidates.push({ key: k, bytes, lastUsed });
  }

  // Account for the existing value at targetKey being replaced.
  const existingRaw = localStorage.getItem(targetKey);
  const existingBytes = existingRaw ? existingRaw.length * 2 : 0;
  totalBytes -= existingBytes;

  if (totalBytes + entryBytes > QUOTA_BYTES) {
    candidates.sort((a, b) => a.lastUsed - b.lastUsed);
    for (const candidate of candidates) {
      if (totalBytes + entryBytes <= QUOTA_BYTES) break;
      localStorage.removeItem(candidate.key);
      totalBytes -= candidate.bytes;
    }
  }

  try {
    localStorage.setItem(targetKey, serialised);
  } catch {
    // localStorage full or blocked (e.g. private mode with full storage)
    // Fail silently — the cache is best-effort
  }
}

/**
 * Read a value from the cache.
 * Returns a hit (possibly stale) or a miss.
 * Recovers gracefully from corrupt storage by clearing the affected key.
 */
export function cacheRead<T>(
  domain: CacheDomain,
  key: string,
): CacheReadResult<T> {
  if (!isBrowser()) {
    return { entry: null, isStale: false, isMiss: true };
  }

  const raw = localStorage.getItem(storageKey(domain, key));
  if (!raw) {
    return { entry: null, isStale: false, isMiss: true };
  }

  try {
    const entry = JSON.parse(raw) as CacheEntry<T>;
    const now = Date.now();
    const ttl = TTL_MS[domain];
    const isStale = now - entry.cachedAt > ttl;

    // Update lastAccessedAt for true LRU tracking (throttled to avoid
    // excessive writes on rapid repeated reads).
    const lastAccessedAt = entry.lastAccessedAt ?? entry.cachedAt;
    if (now - lastAccessedAt > 1000) {
      entry.lastAccessedAt = now;
      try {
        localStorage.setItem(storageKey(domain, key), JSON.stringify(entry));
      } catch {
        // Best-effort — ignore write failures on access tracking
      }
    }

    return { entry, isStale, isMiss: false };
  } catch {
    // Corrupt entry — clear it and report a miss
    try {
      localStorage.removeItem(storageKey(domain, key));
    } catch {
      // ignore
    }
    return { entry: null, isStale: false, isMiss: true };
  }
}
