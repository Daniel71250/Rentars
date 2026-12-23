import { createClient } from 'redis';

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';

/**
 * Key prefix for all rate-limit related keys. Kept consistent across
 * instances so shared counters are visible to every backend node.
 */
export const RATE_LIMIT_KEY_PREFIX = process.env.REDIS_KEY_PREFIX
  ? `${process.env.REDIS_KEY_PREFIX}:rl:`
  : 'rl:';

/**
 * Structured connection state so consumers (cache vs. rate limiter) can tell
 * an unavailable Redis apart from one that is actively reconnecting.
 */
export type RedisConnectionState =
  | 'unavailable'
  | 'connecting'
  | 'reconnecting'
  | 'ready'
  | 'closed';

let connectionState: RedisConnectionState = 'unavailable';
let lastErrorAt: number | null = null;
let lastReadyAt: number | null = null;
let reconnectAttempts = 0;

export function getRedisConnectionState(): RedisConnectionState {
  return connectionState;
}

export interface RedisHealthSnapshot {
  state: RedisConnectionState;
  /** True only when the client is connected and ready to serve commands. */
  healthy: boolean;
  /** True when the client is actively trying to re-establish the connection. */
  reconnecting: boolean;
  reconnectAttempts: number;
  lastErrorAt: number | null;
  lastReadyAt: number | null;
}

export function getRedisHealth(): RedisHealthSnapshot {
  return {
    state: connectionState,
    healthy: connectionState === 'ready',
    reconnecting: connectionState === 'reconnecting' || connectionState === 'connecting',
    reconnectAttempts,
    lastErrorAt,
    lastReadyAt,
  };
}

export const redisClient = createClient({
  url: redisUrl,
  // Retry with capped exponential backoff so a transient Redis outage does not
  // permanently break a node in a multi-instance deployment.
  socket: {
    reconnectStrategy: (retries: number) => {
      reconnectAttempts = retries;
      if (retries > 20) {
        console.error('[redis] Max reconnect attempts reached');
        connectionState = 'unavailable';
        return new Error('Redis reconnect attempts exhausted');
      }
      connectionState = 'reconnecting';
      return Math.min(retries * 100, 3000);
    },
    connectTimeout: 5000,
  },
});

redisClient.on('error', (err) => {
  lastErrorAt = Date.now();
  if (connectionState === 'ready') {
    connectionState = 'unavailable';
  }
  console.error('[redis] Client error:', err);
});
redisClient.on('connect', () => {
  connectionState = 'connecting';
  console.log('[redis] Connected');
});
redisClient.on('ready', () => {
  connectionState = 'ready';
  reconnectAttempts = 0;
  lastReadyAt = Date.now();
});
redisClient.on('reconnecting', () => {
  connectionState = 'reconnecting';
  console.log('[redis] Reconnecting...');
});
redisClient.on('end', () => {
  connectionState = 'closed';
});

let connected = false;

export async function connectRedis(): Promise<void> {
  if (connected && redisClient.isReady) return;
  if (connected && !redisClient.isReady) {
    // The client was connected before but the socket dropped; node-redis
    // reconnects automatically, so just wait for readiness instead of calling
    // connect() again (which would throw).
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        if (redisClient.isReady) return resolve();
        const onReady = () => {
          cleanup();
          resolve();
        };
        const onEnd = () => {
          cleanup();
          reject(new Error('Redis connection closed'));
        };
        const cleanup = () => {
          redisClient.off('ready', onReady);
          redisClient.off('end', onEnd);
        };
        redisClient.once('ready', onReady);
        redisClient.once('end', onEnd);
      }),
      REDIS_CONNECT_TIMEOUT_MS,
    );
    return;
  }
  connectionState = 'connecting';
  await withTimeout(redisClient.connect(), REDIS_CONNECT_TIMEOUT_MS);
  connected = true;
}

const REDIS_CONNECT_TIMEOUT_MS = 3000;

const REDIS_PING_TIMEOUT_MS = 1500;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('Redis operation timed out')), ms);
    }),
  ]);
}

/**
 * Verify Redis connectivity with a bounded-time PING.
 *
 * @returns true if Redis replies with PONG within the timeout, false otherwise
 */
export async function pingRedis(): Promise<boolean> {
  try {
    await withTimeout(connectRedis(), REDIS_PING_TIMEOUT_MS);
    const reply = await withTimeout(redisClient.ping(), REDIS_PING_TIMEOUT_MS);
    return reply === 'PONG';
  } catch {
    return false;
  }
}

/**
 * Lua script that atomically increments a counter and (re)applies a TTL on the
 * first increment. Returns the current count and the remaining TTL in ms so
 * callers can compute a safe retry interval.
 *
 * KEYS[1] = counter key
 * ARGV[1] = window length in milliseconds
 */
const INCR_WITH_EXPIRE_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
return { current, ttl }
`;

const REDIS_OP_TIMEOUT_MS = 1000;

export interface CounterResult {
  /** Current count after increment. */
  count: number;
  /** Remaining time-to-live of the counter window in milliseconds. */
  ttlMs: number;
}

/**
 * Atomically increment a shared counter and ensure it expires.
 *
 * Uses a Lua script so INCR + PEXPIRE happen atomically, guaranteeing that all
 * backend instances observe the same counter value and window. The key is
 * automatically namespaced with {@link RATE_LIMIT_KEY_PREFIX}.
 *
 * @param key   Logical counter key (e.g. `login:user:123`)
 * @param windowMs Window length in milliseconds applied on first increment
 * @returns The incremented count and remaining TTL, or null if Redis is unavailable
 */
export async function incrementRateLimitCounter(
  key: string,
  windowMs: number,
): Promise<CounterResult | null> {
  const fullKey = `${RATE_LIMIT_KEY_PREFIX}${key}`;
  try {
    await withTimeout(connectRedis(), REDIS_OP_TIMEOUT_MS);
    const result = (await withTimeout(
      redisClient.eval(INCR_WITH_EXPIRE_SCRIPT, {
        keys: [fullKey],
        arguments: [String(windowMs)],
      }),
      REDIS_OP_TIMEOUT_MS,
    )) as [number, number];

    const count = Number(result[0]);
    let ttlMs = Number(result[1]);
    // PTTL returns -1 if no expiry was set (should not happen) and -2 if the
    // key vanished; fall back to the full window in either case.
    if (!Number.isFinite(ttlMs) || ttlMs < 0) {
      ttlMs = windowMs;
    }
    if (!Number.isFinite(count) || count <= 0) {
      // Never fabricate a successful increment; treat a malformed reply as an
      // unavailable store so callers apply their fail-closed policy.
      console.error('[redis] incrementRateLimitCounter returned malformed result');
      return null;
    }
    return { count, ttlMs };
  } catch (err) {
    console.error('[redis] incrementRateLimitCounter failed:', err);
    return null;
  }
}

/**
 * Read the current counter value without incrementing it.
 *
 * @param key Logical counter key (prefix is applied automatically)
 * @returns The current count and remaining TTL, or null if unavailable
 */
export async function getRateLimitCounter(
  key: string,
): Promise<CounterResult | null> {
  const fullKey = `${RATE_LIMIT_KEY_PREFIX}${key}`;
  try {
    await withTimeout(connectRedis(), REDIS_OP_TIMEOUT_MS);
    const [countRaw, ttlRaw] = (await withTimeout(
      redisClient.multi().get(fullKey).pttl(fullKey).exec(),
      REDIS_OP_TIMEOUT_MS,
    )) as [string | null, number];

    const count = countRaw ? Number(countRaw) : 0;
    let ttlMs = Number(ttlRaw);
    if (!Number.isFinite(ttlMs) || ttlMs < 0) {
      ttlMs = 0;
    }
    return { count, ttlMs };
  } catch (err) {
    console.error('[redis] getRateLimitCounter failed:', err);
    return null;
  }
}

/**
 * Reset a counter (primarily for tests and administrative tooling).
 *
 * @param key Logical counter key (prefix is applied automatically)
 */
export async function resetRateLimitCounter(key: string): Promise<boolean> {
  const fullKey = `${RATE_LIMIT_KEY_PREFIX}${key}`;
  try {
    await withTimeout(connectRedis(), REDIS_OP_TIMEOUT_MS);
    await withTimeout(redisClient.del(fullKey), REDIS_OP_TIMEOUT_MS);
    return true;
  } catch (err) {
    console.error('[redis] resetRateLimitCounter failed:', err);
    return false;
  }
}