/**
 * Rate-limit rejection store.
 *
 * Records every rate-limit rejection with route, method, scope, hashed identity,
 * and a Unix timestamp.  Provides aggregated summary queries by route and time window.
 *
 * Storage strategy:
 * - With Redis: sorted sets keyed by scope+route for O(log N) range queries.
 * - Without Redis (in-memory fallback): a capped ring buffer per key.
 *
 * Privacy: raw IPs / userIds must be hashed BEFORE calling record().
 * The store never has access to un-hashed identities.
 */

import { redisClient } from '@/config/redis.js';
import { redisKeys } from '@/config/redisKeys.js';

/**
 * Health state for the limiter storage backend.
 *
 * This is deliberately separate from cache health: a degraded cache is a
 * performance problem, while a degraded limiter store is a security problem.
 */
export type LimiterStoreState = 'healthy' | 'degraded' | 'unavailable';

export interface LimiterStoreHealth {
  /** 'healthy' when the limiter backend is usable, 'degraded' when it is not. */
  state: LimiterStoreState;
  /** True when Redis is configured for this store. */
  redisConfigured: boolean;
  /** True when the last Redis operation succeeded (or no Redis op attempted yet). */
  redisReachable: boolean;
  /** True when the store is currently failing closed for security limits. */
  failClosed: boolean;
  /** ISO timestamp of the last observed Redis failure, if any. */
  lastFailureAt: string | null;
  /** ISO timestamp of the last successful Redis operation, if any. */
  lastSuccessAt: string | null;
  /** Number of consecutive Redis failures. */
  consecutiveFailures: number;
  /** Human-readable reason for the current state. */
  reason: string;
}

/**
 * Bounded timeout for limiter Redis operations. A hung Redis must not stall
 * request handling indefinitely; on timeout the limiter fails closed.
 */
const LIMITER_REDIS_TIMEOUT_MS = Number(process.env.RATE_LIMIT_REDIS_TIMEOUT_MS ?? 500) || 500;

/** Reject a promise if it does not settle within `ms` milliseconds. */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export interface RejectionRecord {
  route: string;
  method: string;
  scope: string;
  hashedIdentity: string;
  timestamp: number; // Unix ms
  /** Resolved identity class (e.g. 'user', 'anon', 'ip'). */
  identityClass?: string;
  /** Endpoint class / budget name (e.g. 'login', 'search', 'upload'). */
  endpointClass?: string;
}

/** Domain actions that carry their own per-user / per-target budgets. */
export type DomainAction = 'review' | 'flag' | 'response' | 'follow';

/** Which dimension a domain counter is keyed on. */
export type DomainLimitDimension = 'user' | 'target';

export interface DomainLimitResult {
  allowed: boolean;
  /** Remaining requests in the current window (0 when rejected). */
  remaining: number;
  /** Seconds until the window resets (0 when allowed). */
  retryAfterSeconds: number;
  /** The counter value after this attempt. */
  count: number;
  /** Window length in seconds used for this budget. */
  windowSeconds: number;
}

export interface RouteStats {
  route: string;
  method: string;
  scope: string;
  count: number;
}

export interface SummaryWindow {
  windowSeconds: number;
  since: string; // ISO timestamp
  byRoute: RouteStats[];
  total: number;
}

/** Maximum age of records kept in Redis sorted sets (7 days in seconds). */
const MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

/** Maximum age of domain counter keys (kept slightly above the longest window). */
const DOMAIN_COUNTER_MAX_AGE_SECONDS = 60 * 60 * 24;

/**
 * In-memory fallback counters for domain limits.
 * Keyed by the same logical key used in Redis so behaviour is identical.
 * Each entry holds the window start (ms) and the current count.
 */
interface InMemoryCounter {
  windowStart: number;
  count: number;
}

const inMemoryCounters = new Map<string, InMemoryCounter>();
/** Cap the number of in-memory counter keys to avoid unbounded growth. */
const MAX_IN_MEMORY_COUNTERS = 50_000;

// ── In-memory fallback ────────────────────────────────────────────────────────

interface InMemoryBucket {
  records: RejectionRecord[];
}

const inMemoryStore = new Map<string, InMemoryBucket>();
/** Cap per route bucket to avoid unbounded growth. */
const MAX_IN_MEMORY_PER_KEY = 10_000;

// ─────────────────────────────────────────────────────────────────────────────

class RateLimitStoreService {
  private redisReachable = true;
  private lastFailureAt: number | null = null;
  private lastSuccessAt: number | null = null;
  private consecutiveFailures = 0;

  private get useRedis(): boolean {
    return !!process.env.REDIS_URL;
  }

  /** Record a successful Redis interaction (used for automatic recovery). */
  private markRedisSuccess(): void {
    this.redisReachable = true;
    this.consecutiveFailures = 0;
    this.lastSuccessAt = Date.now();
  }

  /** Record a failed Redis interaction. Recovery happens on the next success. */
  private markRedisFailure(): void {
    this.redisReachable = false;
    this.consecutiveFailures += 1;
    this.lastFailureAt = Date.now();
  }

  /**
   * Health of the limiter storage backend, reported independently from cache
   * health so readiness probes can distinguish the two.
   *
   * When Redis is configured but unreachable, security-sensitive limits fail
   * closed (requests are rejected) rather than silently bypassing abuse controls.
   */
  getHealth(): LimiterStoreHealth {
    const redisConfigured = this.useRedis;
    const degraded = redisConfigured && !this.redisReachable;
    return {
      state: degraded ? 'degraded' : 'healthy',
      redisConfigured,
      redisReachable: redisConfigured ? this.redisReachable : true,
      failClosed: degraded,
      lastFailureAt: this.lastFailureAt ? new Date(this.lastFailureAt).toISOString() : null,
      lastSuccessAt: this.lastSuccessAt ? new Date(this.lastSuccessAt).toISOString() : null,
      consecutiveFailures: this.consecutiveFailures,
      reason: degraded
        ? 'Redis unreachable — security limits are failing closed until Redis recovers'
        : redisConfigured
          ? 'Redis limiter store healthy'
          : 'In-memory limiter store (Redis not configured)',
    };
  }

  /**
   * Record a single rate-limit rejection.
   * Called from the rate limiter middleware — must not throw.
   */
  async record(entry: RejectionRecord): Promise<void> {
    try {
      if (this.useRedis) {
        await withTimeout(
          this.recordRedis(entry),
          LIMITER_REDIS_TIMEOUT_MS,
          'RateLimitStore.record',
        );
        this.markRedisSuccess();
      } else {
        this.recordMemory(entry);
      }
    } catch (err) {
      // Recording rejections is observability, not a security control: degrade
      // safely by falling back to the in-memory buffer instead of throwing.
      this.markRedisFailure();
      console.error('[RateLimitStore] record error (degraded to memory):', err);
      this.recordMemory(entry);
    }
  }

  /**
   * Return an aggregated summary of rejections over the given time window.
   * Results are sorted by count descending (hottest routes first).
   */
  async getSummary(windowSeconds = 3600): Promise<SummaryWindow> {
    try {
      if (this.useRedis) {
        const summary = await withTimeout(
          this.getSummaryRedis(windowSeconds),
          LIMITER_REDIS_TIMEOUT_MS,
          'RateLimitStore.getSummary',
        );
        this.markRedisSuccess();
        return summary;
      }
      return this.getSummaryMemory(windowSeconds);
    } catch (err) {
      // Summary reads are non-security: degrade to the in-memory view rather
      // than failing the request.
      this.markRedisFailure();
      console.error('[RateLimitStore] getSummary error (degraded to memory):', err);
      return this.getSummaryMemory(windowSeconds);
    }
  }

  // ── Redis implementation ────────────────────────────────────────────────────

  private redisKey(scope: string, route: string, method: string): string {
    // Delegate to the shared key namespace so every instance agrees on key names.
    return redisKeys.rateLimitReject(scope, method, route);
  }

  /** Maximum age constant exposed for callers that need to align TTLs. */
  get domainCounterMaxAgeSeconds(): number {
    return DOMAIN_COUNTER_MAX_AGE_SECONDS;
  }

  private async recordRedis(entry: RejectionRecord): Promise<void> {
    const key = this.redisKey(entry.scope, entry.route, entry.method);
    const score = entry.timestamp;
    // Store as JSON member in a sorted set scored by timestamp
    const member = JSON.stringify({
      id: entry.hashedIdentity,
      ts: entry.timestamp,
      ic: entry.identityClass,
      ec: entry.endpointClass,
    });

    // Use a MULTI transaction so the add + trim + TTL are applied atomically
    // and consistently across all backend instances sharing this Redis.
    const cutoff = Date.now() - MAX_AGE_SECONDS * 1000;
    await redisClient
      .multi()
      .zAdd(key, { score, value: member })
      .zRemRangeByScore(key, 0, cutoff)
      .expire(key, MAX_AGE_SECONDS)
      .exec();
  }

  /**
   * Record a rejection using the resolved identity class and endpoint class.
   * Convenience wrapper around record() for callers that have already resolved
   * the identity (authenticated user vs anonymous) and the endpoint budget.
   */
  async recordRejection(params: {
    route: string;
    method: string;
    scope: string;
    hashedIdentity: string;
    identityClass?: string;
    endpointClass?: string;
    timestamp?: number;
  }): Promise<void> {
    await this.record({
      route: params.route,
      method: params.method,
      scope: params.scope,
      hashedIdentity: params.hashedIdentity,
      identityClass: params.identityClass,
      endpointClass: params.endpointClass,
      timestamp: params.timestamp ?? Date.now(),
    });
  }

  private async getSummaryRedis(windowSeconds: number): Promise<SummaryWindow> {
    const since = Date.now() - windowSeconds * 1000;
    const pattern = redisKeys.rateLimitRejectPattern();

    const keys: string[] = [];
    let cursor = 0;
    do {
      const reply = await redisClient.scan(cursor, { MATCH: pattern, COUNT: 200 });
      cursor = reply.cursor;
      keys.push(...reply.keys);
    } while (cursor !== 0);

    const byRoute: RouteStats[] = [];
    let total = 0;

    for (const key of keys) {
      const count = await redisClient.zCount(key, since, '+inf');
      if (count === 0) continue;

      // Parse scope, method, route from the shared key namespace.
      const parsed = redisKeys.parseRateLimitRejectKey(key);
      if (!parsed) continue;
      const { scope, method, route } = parsed;

      byRoute.push({ route, method, scope, count });
      total += count;
    }

    byRoute.sort((a, b) => b.count - a.count);

    return {
      windowSeconds,
      since: new Date(since).toISOString(),
      byRoute,
      total,
    };
  }

  // ── In-memory implementation ────────────────────────────────────────────────

  private bucketKey(entry: RejectionRecord): string {
    return `${entry.scope}:${entry.method}:${entry.route}`;
  }

  private recordMemory(entry: RejectionRecord): void {
    const key = this.bucketKey(entry);
    let bucket = inMemoryStore.get(key);
    if (!bucket) {
      bucket = { records: [] };
      inMemoryStore.set(key, bucket);
    }
    bucket.records.push(entry);
    // Cap to avoid unbounded growth
    if (bucket.records.length > MAX_IN_MEMORY_PER_KEY) {
      bucket.records.splice(0, bucket.records.length - MAX_IN_MEMORY_PER_KEY);
    }
  }

  private getSummaryMemory(windowSeconds: number): SummaryWindow {
    const since = Date.now() - windowSeconds * 1000;
    const byRoute: RouteStats[] = [];
    let total = 0;

    for (const [key, bucket] of inMemoryStore.entries()) {
      const count = bucket.records.filter((r) => r.timestamp >= since).length;
      if (count === 0) continue;

      const [scope, method, ...routeParts] = key.split(':');
      const route = routeParts.join(':');
      byRoute.push({ route, method, scope, count });
      total += count;
    }

    byRoute.sort((a, b) => b.count - a.count);

    return {
      windowSeconds,
      since: new Date(since).toISOString(),
      byRoute,
      total,
    };
  }

  // ── Domain-specific counters (review / flag / response / follow) ────────────

  /**
   * Build the shared counter key for a domain action.
   * Identities MUST already be hashed by the caller — this store never sees
   * raw IPs or user ids.
   */
  private domainCounterKey(
    action: DomainAction,
    dimension: DomainLimitDimension,
    hashedIdentity: string,
  ): string {
    return redisKeys.rateLimitDomainCounter(action, dimension, hashedIdentity);
  }

  /**
   * Atomically increment a domain counter and report whether the action is
   * allowed under the given limit/window. Counters live in Redis so every API
   * instance shares the same budget; without Redis a per-process fallback is
   * used (still keyed identically).
   *
   * Retries are handled correctly: a rejected attempt does NOT consume budget
   * beyond the limit (the counter is clamped at limit + 1) and the caller gets
   * a precise retryAfterSeconds based on the window start.
   */
  async consumeDomainLimit(params: {
    action: DomainAction;
    dimension: DomainLimitDimension;
    hashedIdentity: string;
    limit: number;
    windowSeconds: number;
  }): Promise<DomainLimitResult> {
    const { action, dimension, hashedIdentity, limit, windowSeconds } = params;
    const safeLimit = Math.max(1, Math.floor(limit));
    const safeWindow = Math.max(1, Math.floor(windowSeconds));

    try {
      if (this.useRedis) {
        const result = await withTimeout(
          this.consumeDomainLimitRedis(
            action,
            dimension,
            hashedIdentity,
            safeLimit,
            safeWindow,
          ),
          LIMITER_REDIS_TIMEOUT_MS,
          'RateLimitStore.consumeDomainLimit',
        );
        this.markRedisSuccess();
        return result;
      }
      return this.consumeDomainLimitMemory(
        action,
        dimension,
        hashedIdentity,
        safeLimit,
        safeWindow,
      );
    } catch (err) {
      // Security-sensitive budget: FAIL CLOSED. Never silently bypass a limit
      // because the shared store is unavailable. Recovery is automatic — the
      // next successful Redis call clears the degraded state.
      this.markRedisFailure();
      console.error('[RateLimitStore] consumeDomainLimit error (failing closed):', err);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil(safeWindow / 2)),
        count: safeLimit,
        windowSeconds: safeWindow,
      };
    }
  }

  private async consumeDomainLimitRedis(
    action: DomainAction,
    dimension: DomainLimitDimension,
    hashedIdentity: string,
    limit: number,
    windowSeconds: number,
  ): Promise<DomainLimitResult> {
    const key = this.domainCounterKey(action, dimension, hashedIdentity);
    const now = Date.now();
    const windowMs = windowSeconds * 1000;

    // INCR + PEXPIRE NX in a MULTI keeps the counter and its TTL consistent
    // across instances. The window is fixed from the first hit.
    const results = await redisClient
      .multi()
      .incr(key)
      .pExpire(key, windowMs, 'NX')
      .pTtl(key)
      .exec();

    const count = Number(results?.[0] ?? 0);
    const pttlRaw = Number(results?.[2] ?? windowMs);
    const pttl = Number.isFinite(pttlRaw) && pttlRaw > 0 ? pttlRaw : windowMs;

    if (count > limit) {
      // Clamp so repeated abusive retries do not inflate the counter forever.
      if (count > limit + 1) {
        await redisClient.set(key, String(limit + 1), { PX: pttl }).catch(() => undefined);
      }
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil(pttl / 1000)),
        count: Math.min(count, limit + 1),
        windowSeconds,
      };
    }

    return {
      allowed: true,
      remaining: Math.max(0, limit - count),
      retryAfterSeconds: 0,
      count,
      windowSeconds,
    };
  }

  private consumeDomainLimitMemory(
    action: DomainAction,
    dimension: DomainLimitDimension,
    hashedIdentity: string,
    limit: number,
    windowSeconds: number,
  ): DomainLimitResult {
    const key = this.domainCounterKey(action, dimension, hashedIdentity);
    const now = Date.now();
    const windowMs = windowSeconds * 1000;

    let counter = inMemoryCounters.get(key);
    if (!counter || now - counter.windowStart >= windowMs) {
      counter = { windowStart: now, count: 0 };
      inMemoryCounters.set(key, counter);
      if (inMemoryCounters.size > MAX_IN_MEMORY_COUNTERS) {
        // Evict the oldest entry to keep memory bounded.
        const oldestKey = inMemoryCounters.keys().next().value;
        if (oldestKey !== undefined) inMemoryCounters.delete(oldestKey);
      }
    }

    counter.count += 1;

    if (counter.count > limit) {
      if (counter.count > limit + 1) counter.count = limit + 1;
      const elapsed = now - counter.windowStart;
      const retryAfterSeconds = Math.max(1, Math.ceil((windowMs - elapsed) / 1000));
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds,
        count: counter.count,
        windowSeconds,
      };
    }

    return {
      allowed: true,
      remaining: Math.max(0, limit - counter.count),
      retryAfterSeconds: 0,
      count: counter.count,
      windowSeconds,
    };
  }

  /** Exposed for testing — clears the in-memory store. */
  _clearMemoryStore(): void {
    inMemoryStore.clear();
    inMemoryCounters.clear();
  }

  /** Exposed for testing — resets the Redis health tracking state. */
  _resetHealth(): void {
    this.redisReachable = true;
    this.lastFailureAt = null;
    this.lastSuccessAt = null;
    this.consecutiveFailures = 0;
  }

  /** Exposed for testing — returns the shared Redis key for a domain counter. */
  _domainCounterKey(
    action: DomainAction,
    dimension: DomainLimitDimension,
    hashedIdentity: string,
  ): string {
    return this.domainCounterKey(action, dimension, hashedIdentity);
  }

  /** Exposed for testing — returns the shared Redis key for a rejection bucket. */
  _redisKey(scope: string, route: string, method: string): string {
    return this.redisKey(scope, route, method);
  }
}

export const rateLimitStore = new RateLimitStoreService();
