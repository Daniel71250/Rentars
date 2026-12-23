import { connectRedis, redisClient } from '@/config/redis.js';
import {
  REDIS_KEY_PREFIX,
  boundedTtl,
  assertValueSize,
} from '@/config/redisKeys.js';
import { incCounter, cacheOperationsTotal } from '@/middleware/metrics.middleware.js';

/**
 * All cache keys are namespaced under `<env>:<service>:cache:` so keys cannot
 * collide across environments/services sharing a Redis instance.
 */
function namespaced(key: string): string {
  return `${REDIS_KEY_PREFIX}:cache:${key}`;
}

/**
 * Cache operations are classified as **fail-open**: when Redis is unavailable
 * or a cached value is corrupted, callers receive stale or uncached data
 * instead of an error. Security-sensitive consumers (rate limiting, auth
 * tokens) must NOT use this module — they live in the fail-closed limiter
 * store so an outage can never silently disable abuse controls.
 */
export const CACHE_FAILURE_POLICY = 'fail-open' as const;

/** Maximum time to wait for a Redis connection attempt before degrading. */
const CONNECT_TIMEOUT_MS = 1_000;

/** Maximum time to wait for a single cache command before degrading. */
const COMMAND_TIMEOUT_MS = 500;

/**
 * Structured cache health, tracked independently of API readiness. A degraded
 * cache must not flip the API readiness probe to unhealthy, but operators need
 * to see it.
 */
export interface CacheHealth {
  status: 'healthy' | 'degraded';
  policy: typeof CACHE_FAILURE_POLICY;
  lastErrorAt: number | null;
  lastErrorMessage: string | null;
  consecutiveFailures: number;
  lastSuccessAt: number | null;
  corruptedValues: number;
  stampedeCoalesced: number;
}

const health: CacheHealth = {
  status: 'healthy',
  policy: CACHE_FAILURE_POLICY,
  lastErrorAt: null,
  lastErrorMessage: null,
  consecutiveFailures: 0,
  lastSuccessAt: null,
  corruptedValues: 0,
  stampedeCoalesced: 0,
};

function recordSuccess(): void {
  health.status = 'healthy';
  health.consecutiveFailures = 0;
  health.lastSuccessAt = Date.now();
}

function recordFailure(error: unknown): void {
  health.status = 'degraded';
  health.consecutiveFailures += 1;
  health.lastErrorAt = Date.now();
  health.lastErrorMessage = error instanceof Error ? error.message : String(error);
}

/**
 * Snapshot of cache health for health endpoints. Deliberately separate from
 * API readiness so cache degradation is visible without failing readiness.
 */
export function getCacheHealth(): CacheHealth {
  return { ...health };
}

/** Reset health counters (used by tests). */
export function resetCacheHealth(): void {
  health.status = 'healthy';
  health.lastErrorAt = null;
  health.lastErrorMessage = null;
  health.consecutiveFailures = 0;
  health.lastSuccessAt = null;
  health.corruptedValues = 0;
  health.stampedeCoalesced = 0;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      (timer as { unref: () => void }).unref();
    }
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

async function ensureConnected(): Promise<void> {
  try {
    await withTimeout(connectRedis(), CONNECT_TIMEOUT_MS, 'redis connect');
  } catch (error) {
    recordFailure(error);
    throw error;
  }
}

async function runCommand<T>(label: string, op: () => Promise<T>): Promise<T> {
  await ensureConnected();
  try {
    const result = await withTimeout(op(), COMMAND_TIMEOUT_MS, label);
    recordSuccess();
    return result;
  } catch (error) {
    recordFailure(error);
    throw error;
  }
}

/**
 * In-flight cache fills keyed by cache key. Concurrent misses for the same key
 * share a single loader invocation (single-flight / stampede protection).
 */
const inFlightFills = new Map<string, Promise<unknown>>();

/**
 * Read-through cache helper with stampede protection.
 *
 * On a miss (or Redis outage) the loader is invoked at most once per key across
 * concurrent callers; the result is written back to the cache when possible.
 * If the loader throws, the error propagates — fail-open applies to cache
 * availability, not to fabricating data.
 */
export async function getOrSet<T>(
  key: string,
  ttlSeconds: number,
  loader: () => Promise<T>,
): Promise<T> {
  const cached = await get<T>(key);
  if (cached !== null) return cached;

  const existing = inFlightFills.get(key);
  if (existing) {
    health.stampedeCoalesced += 1;
    return existing as Promise<T>;
  }

  const fill = (async () => {
    try {
      const value = await loader();
      await set(key, value, ttlSeconds);
      return value;
    } finally {
      inFlightFills.delete(key);
    }
  })();

  inFlightFills.set(key, fill);
  return fill;
}

/**
 * Retrieve a cached value by key.
 *
 * @template T - Expected type of the cached value
 * @param key - Cache key
 * @returns The cached value, or null if not found or Redis is unavailable
 * @example
 * const properties = await cache.get<Property[]>('properties:all');
 */
export async function get<T>(key: string): Promise<T | null> {
  try {
    await ensureConnected();
    const value = await redisClient.get(namespaced(key));
    // Use strict null check: Redis returns null for missing keys.
    // A stored value of 0, false, or "" serialises to a non-null string and must
    // not be discarded by JavaScript's falsy coercion.
    if (value === null || value === undefined) {
      incCounter(cacheOperationsTotal, { result: 'miss', domain: 'cache' });
      return null;
    }
    try {
      const parsed = JSON.parse(value) as T;
      incCounter(cacheOperationsTotal, { result: 'hit', domain: 'cache' });
      return parsed;
    } catch {
      // Corrupted cache value: treat as a miss (fail-open) and count it.
      health.corruptedValues += 1;
      incCounter(cacheOperationsTotal, { result: 'corrupt', domain: 'cache' });
      return null;
    }
  } catch {
    incCounter(cacheOperationsTotal, { result: 'error', domain: 'cache' });
    return null;
  }
}

/**
 * Store a value in the cache with a TTL.
 *
 * @param key - Cache key
 * @param value - Value to cache (must be JSON-serialisable)
 * @param ttlSeconds - Seconds until the key expires
 * @example
 * await cache.set('properties:all', properties, 60);
 */
export async function set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  // Guard: Redis EX requires a finite positive integer. Zero, negative, fractional,
  // and infinite values would either be rejected by Redis or silently discard data.
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0 || !Number.isInteger(ttlSeconds)) {
    throw new Error(
      `cache.set: ttlSeconds must be a finite positive integer, got ${ttlSeconds}`,
    );
  }
  try {
    const payload = JSON.stringify(value);
    assertValueSize(payload);
    await runCommand('cache set', () =>
      redisClient.set(namespaced(key), payload, { EX: boundedTtl(ttlSeconds) }),
    );
  } catch {
    // Fail-open: cache writes are best-effort and never fabricate success.
  }
}

/**
 * Freshness metadata for a cached entry.
 */
export interface CacheEntryMetadata<T> {
  value: T;
  /** Milliseconds since the entry was written, or null if unknown. */
  ageMs: number | null;
  /** True when the entry is within the caller-supplied freshness threshold. */
  fresh: boolean;
  /** True when the entry exists but is older than the freshness threshold. */
  stale: boolean;
}

/**
 * Retrieve a cached value together with its age and freshness status.
 *
 * Unlike {@link get}, this never hides the distinction between a missing entry
 * and an entry that is present but too old to be trusted. Callers that make
 * payment-critical decisions can therefore refuse stale data explicitly instead
 * of silently falling back to a default.
 *
 * @param key - Cache key
 * @param maxAgeMs - Maximum acceptable age in milliseconds for the entry to be
 *   considered fresh. Entries older than this are returned with `stale: true`.
 * @returns Metadata describing the entry, or null when the key is missing or
 *   Redis is unavailable.
 */
export async function getWithMetadata<T>(
  key: string,
  maxAgeMs: number,
): Promise<CacheEntryMetadata<T> | null> {
  try {
    await ensureConnected();
    const raw = await redisClient.get(namespaced(key));
    if (raw === null || raw === undefined) {
      incCounter(cacheOperationsTotal, { result: 'miss', domain: 'cache' });
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      // Corrupted cache value: report as missing rather than throwing.
      health.corruptedValues += 1;
      incCounter(cacheOperationsTotal, { result: 'corrupt', domain: 'cache' });
      return null;
    }
    // Entries written via setWithTimestamp carry an envelope; legacy plain
    // values have no timestamp and are reported with an unknown age.
    let value: T;
    let ageMs: number | null = null;
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      '__cachedAt' in (parsed as Record<string, unknown>)
    ) {
      const envelope = parsed as { __cachedAt: unknown; value: unknown };
      value = envelope.value as T;
      if (typeof envelope.__cachedAt === 'number' && Number.isFinite(envelope.__cachedAt)) {
        ageMs = Math.max(0, Date.now() - envelope.__cachedAt);
      }
    } else {
      value = parsed as T;
    }

    const fresh = ageMs !== null && ageMs <= maxAgeMs;
    incCounter(cacheOperationsTotal, {
      result: fresh ? 'hit' : 'stale',
      domain: 'cache',
    });
    return { value, ageMs, fresh, stale: !fresh };
  } catch {
    incCounter(cacheOperationsTotal, { result: 'error', domain: 'cache' });
    return null;
  }
}

/**
 * Store a value in the cache wrapped with a write timestamp so that
 * {@link getWithMetadata} can report its age.
 *
 * @param key - Cache key
 * @param value - Value to cache (must be JSON-serialisable)
 * @param ttlSeconds - Seconds until the key expires
 */
export async function setWithTimestamp(
  key: string,
  value: unknown,
  ttlSeconds: number,
): Promise<void> {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0 || !Number.isInteger(ttlSeconds)) {
    throw new Error(
      `cache.setWithTimestamp: ttlSeconds must be a finite positive integer, got ${ttlSeconds}`,
    );
  }
  try {
    const payload = JSON.stringify({ __cachedAt: Date.now(), value });
    assertValueSize(payload);
    await runCommand('cache setWithTimestamp', () =>
      redisClient.set(namespaced(key), payload, { EX: boundedTtl(ttlSeconds) }),
    );
  } catch {
    // Fail-open: cache writes are best-effort and never fabricate success.
  }
}

/**
 * Delete a single key from the cache.
 *
 * @param key - Cache key to remove
 */
export async function del(key: string): Promise<void> {
  try {
    await runCommand('cache del', () => redisClient.del(namespaced(key)));
  } catch {
    // Fail-open: invalidation is best-effort.
  }
}

/**
 * Delete all keys matching a glob pattern.
 * Useful for bulk cache invalidation (e.g., `properties:*`).
 *
 * @param pattern - Redis KEYS glob pattern
 * @example
 * await cache.invalidatePattern('property:*');
 */
export async function invalidatePattern(pattern: string): Promise<void> {
  try {
    const rawKeys = await runCommand('cache keys', () =>
      redisClient.keys(namespaced(pattern)),
    );
    // Normalise to an empty array in case the client returns null/undefined
    // on a temporary response anomaly, preventing a runtime exception.
    const keys: string[] = Array.isArray(rawKeys) ? rawKeys : [];
    if (keys.length > 0) {
      await runCommand('cache del pattern', () => redisClient.del(keys));
    }
  } catch {
    // Fail-open: invalidation is best-effort.
  }
}
