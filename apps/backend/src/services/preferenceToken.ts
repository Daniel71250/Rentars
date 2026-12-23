/**
 * Preference token service.
 *
 * Issues and verifies short-lived, signed JWT tokens that encode a user ID.
 * These tokens let recipients manage their notification preferences (or
 * unsubscribe) from an email link without needing to log in.
 *
 * Token lifetime: 30 days (configurable via PREF_TOKEN_TTL_DAYS env var).
 * Signing key   : PREF_TOKEN_SECRET env var; falls back to JWT_SECRET.
 *
 * Usage:
 *   const token = generatePreferenceToken('user-uuid');
 *   const url   = buildPreferenceUrl(token);
 *
 *   const userId = verifyPreferenceToken(token); // null if invalid/expired
 */

import jwt from 'jsonwebtoken';

function getTTLDays(): number {
  const defaultTTL = 30;
  const envValue = process.env.PREF_TOKEN_TTL_DAYS;

  if (!envValue) {
    return defaultTTL;
  }

  const parsed = Number(envValue);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    return defaultTTL;
  }

  return Math.min(parsed, defaultTTL);
}

const TTL_DAYS = getTTLDays();
const TTL_SECONDS = TTL_DAYS * 24 * 60 * 60;

function signingKey(): string {
  const key = process.env.PREF_TOKEN_SECRET ?? process.env.JWT_SECRET;
  if (!key) throw new Error('[PreferenceToken] No signing key configured (PREF_TOKEN_SECRET / JWT_SECRET)');
  return key;
}

const FRONTEND_URL = process.env.FRONTEND_URL ?? 'https://rentars.app';
const FRONTEND_ORIGIN = new URL(FRONTEND_URL).origin;

// ─── Token payload ────────────────────────────────────────────────────────────

/**
 * Minimal claims carried by a preference token.
 *
 * The only custom claims are the recipient id (`sub`), purpose (`pur`),
 * preference scope (`scp`) and token version (`ver`). The JWT audience is
 * restricted to the configured frontend origin; no profile, booking or
 * payment claims are included.
 */
interface PrefTokenPayload {
  sub: string;  // userId — recipient only
  pur: 'pref';  // purpose discriminator — guards against re-use of other JWT types
  scp: 'preferences'; // scope — preference management only
  ver: number;  // token version — supports rotation / revocation
  aud: string;
  iat: number;
  exp: number;
}

export const PREFERENCE_TOKEN_SCOPE = 'preferences' as const;
const ALLOWED_CLAIMS = new Set(['sub', 'pur', 'scp', 'ver', 'aud', 'iat', 'exp']);

// ─── Token version / revocation store ─────────────────────────────────────────

/**
 * In-memory revocation store keyed by userId -> minimum accepted token version.
 * Tokens with a `ver` lower than the stored minimum are rejected.
 *
 * This process-local store is useful for immediate revocation within one
 * worker. Rotating PREF_TOKEN_SECRET invalidates all outstanding tokens across
 * workers; deployments requiring per-user revocation across workers should
 * back versions with a persistent store.
 */
const revokedVersions = new Map<string, number>();

/**
 * Revoke all preference tokens issued for `userId` before `nextVersion`.
 * Defaults to bumping past the current minimum.
 */
export function revokePreferenceTokens(userId: string, nextVersion?: number): number {
  const current = revokedVersions.get(userId) ?? 0;
  const requestedVersion =
    typeof nextVersion === 'number' && Number.isSafeInteger(nextVersion) && nextVersion > current
      ? nextVersion
      : current + 1;
  const version = Math.max(current + 1, requestedVersion);
  revokedVersions.set(userId, version);
  return version;
}

/**
 * Return the minimum accepted token version for `userId` (0 if none revoked).
 */
export function getMinimumTokenVersion(userId: string): number {
  return revokedVersions.get(userId) ?? 0;
}

/**
 * Clear revocation state (primarily for tests).
 */
export function resetPreferenceTokenRevocations(): void {
  revokedVersions.clear();
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Generate a signed preference management token for `userId`.
 * The token is safe to embed in email URLs.
 */
export function generatePreferenceToken(userId: string): string {
  const payload: Omit<PrefTokenPayload, 'aud' | 'iat' | 'exp'> = {
    sub: userId,
    pur: 'pref',
    scp: PREFERENCE_TOKEN_SCOPE,
    ver: getMinimumTokenVersion(userId),
  };
  return jwt.sign(payload, signingKey(), {
    algorithm: 'HS256',
    audience: FRONTEND_ORIGIN,
    expiresIn: TTL_SECONDS,
  });
}

/**
 * Validate that a decoded payload carries only the expected preference scope.
 */
export function hasValidPreferenceScope(payload: unknown): payload is PrefTokenPayload {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const claims = payload as Record<string, unknown>;
  if (Object.keys(claims).some((claim) => !ALLOWED_CLAIMS.has(claim))) return false;
  return (
    claims.pur === 'pref' &&
    claims.scp === PREFERENCE_TOKEN_SCOPE &&
    typeof claims.sub === 'string' &&
    claims.sub.length > 0 &&
    claims.aud === FRONTEND_ORIGIN &&
    typeof claims.ver === 'number' &&
    Number.isSafeInteger(claims.ver) &&
    typeof claims.iat === 'number' &&
    Number.isSafeInteger(claims.iat) &&
    typeof claims.exp === 'number' &&
    Number.isSafeInteger(claims.exp)
  );
}

/**
 * Verify a preference token and return the encoded userId, or `null` if the
 * token is invalid, expired, revoked, or has the wrong purpose/scope.
 *
 * Invalid and expired tokens are indistinguishable from unknown accounts so
 * callers cannot probe account existence.
 */
export function verifyPreferenceToken(token: string): string | null {
  if (!token || typeof token !== 'string') {
    return null;
  }

  try {
    const decoded = jwt.verify(token, signingKey(), {
      algorithms: ['HS256'],
      audience: FRONTEND_ORIGIN,
    });
    if (typeof decoded === 'string' || !hasValidPreferenceScope(decoded)) return null;

    const payload = decoded;
    const now = Math.floor(Date.now() / 1000);
    if (payload.iat > now || payload.exp <= now) return null;

    // Enforce token version / revocation.
    const minVersion = getMinimumTokenVersion(payload.sub);
    if (payload.ver < minVersion) return null;

    return payload.sub;
  } catch {
    return null;
  }
}

/**
 * Build the full preference-management URL for a given token.
 * Appended `?token=<token>` so the frontend page can pick it up.
 */
export function buildPreferenceUrl(token: string): string {
  return `${FRONTEND_URL}/preferences/manage?token=${encodeURIComponent(token)}`;
}

/**
 * Convenience: generate a token for `userId` and return the full URL.
 */
export function buildPreferenceUrlForUser(userId: string): string {
  return buildPreferenceUrl(generatePreferenceToken(userId));
}

/**
 * Build a confirmation URL for destructive preference changes (e.g. full
 * unsubscribe). Loading the URL only displays a confirmation step; the
 * recipient must explicitly confirm before preferences are changed.
 */
export function buildPreferenceConfirmationUrl(token: string, action: string): string {
  const params = new URLSearchParams({
    token,
    action,
    confirm: '1',
  });
  return `${FRONTEND_URL}/preferences/confirm?${params.toString()}`;
}

/**
 * Validate that a token is scoped to preference management only.
 * Returns true when the token is valid and carries the preference scope.
 */
export function isPreferenceScopedToken(token: string): boolean {
  return verifyPreferenceToken(token) !== null;
}
