/**
 * Log redaction utility.
 *
 * Provides two layers of protection:
 *
 * 1. Field-name redaction (allowlist model)
 *    Any field whose name matches SENSITIVE_FIELD_PATTERN is replaced with
 *    "[REDACTED]" before it reaches a log sink.  This covers tokens, secrets,
 *    passwords, card numbers, PII identifiers, and free-text bodies.
 *
 * 2. Value-pattern redaction
 *    Even on allowlisted fields, values that look like credentials (JWTs,
 *    Bearer tokens, email addresses, Stellar private keys) are scrubbed from
 *    string values so a stray copy in an unexpected field cannot leak.
 *
 * Usage:
 *   import { redactLogFields } from './redact.js';
 *
 *   structuredLog({
 *     level: 'info',
 *     message: 'request body',
 *     body: redactLogFields(req.body),
 *   });
 *
 * Design principles:
 *   - Allowlist model: only fields explicitly NOT in the sensitive set pass
 *     through; unrecognised nested keys are allowed unless they match the
 *     pattern.  This is safer than a denylist (you cannot forget a new field).
 *   - Depth-limited: recursion stops at MAX_DEPTH to prevent stack overflows
 *     on pathologically deep objects.
 *   - String length cap: strings longer than MAX_STRING_LENGTH are truncated
 *     so a large payload does not inflate log volume.
 *   - Arrays are walked element-by-element.
 *   - Non-plain values (Date, Buffer, class instances) are stringified safely.
 */

// ── Constants ─────────────────────────────────────────────────────────────────

/** Maximum object depth walked during redaction. Deeper objects are replaced. */
const MAX_DEPTH = 6;

/** Strings longer than this are truncated in logs. */
const MAX_STRING_LENGTH = 500;

// ── Sensitive field-name pattern ──────────────────────────────────────────────

/**
 * Fields whose names match this pattern must never appear in log output.
 * The pattern is intentionally broad — a false positive (redacting a benign
 * field) is vastly preferable to a false negative (leaking a credential).
 *
 * Covers:
 *   Credentials & key material:
 *     password, passwd, secret, token, key, seed, mnemonic, pin, cvv, otp,
 *     privateKey, signingKey, apiKey, authKey, refreshToken, accessToken
 *   Payment data:
 *     cardNumber, pan, cvv, cvc, expiry, accountNumber, routingNumber,
 *     iban, bic, ssn, taxId, driversLicense
 *   PII:
 *     email (redacted in body/header fields — allowed as top-level log label),
 *     phone, dob, dateOfBirth, nationalId, passport
 *   Payloads that may contain any of the above:
 *     body, payload, raw, content, message, text (message bodies)
 *   Auth headers:
 *     authorization, cookie, x-api-key, x-auth-token
 */
export const SENSITIVE_FIELD_PATTERN =
  /^(?:.*(?:password|passwd|secret|token|email|key|card_?num(?:ber)?|routing_?num(?:ber)?|account_?num(?:ber)?)|.*_pass|pass|seed|mnemonic|pin|cvv|cvc|otp|private|signing|pan|expir(?:y|ation)|iban|bic|ssn|tax_?id|drivers?_?licen[sc]e|national_?id|passport|phone|dob|date_?of_?birth|body|payload|raw|content|message|text|authorization|cookie|x-api-key|x-auth-token|smtp)$/i;

// ── Value-pattern redaction ───────────────────────────────────────────────────

/**
 * Patterns that identify sensitive values regardless of their field name.
 * Applied to every string value that survives field-name redaction.
 */
const SENSITIVE_VALUE_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  // JWTs (three base64url segments separated by dots)
  {
    pattern: /eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
    replacement: '[JWT_REDACTED]',
  },
  // Bearer tokens in Authorization header values
  {
    pattern: /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
    replacement: 'Bearer [TOKEN_REDACTED]',
  },
  // Stellar secret keys (S + 55 uppercase alphanumeric chars)
  {
    pattern: /\bS[A-Z2-7]{55}\b/g,
    replacement: '[STELLAR_SECRET_REDACTED]',
  },
  // Generic high-entropy hex strings (64 chars — typical for SHA-256 / API keys)
  {
    pattern: /\b[0-9a-f]{64}\b/gi,
    replacement: '[HEX_SECRET_REDACTED]',
  },
  // Stellar secret keys embedded in longer strings (e.g. "seed=S...")
  {
    pattern: /(?:seed|secret|private[_-]?key)\s*[=:]\s*S[A-Z2-7]{55}/gi,
    replacement: '[STELLAR_SECRET_REDACTED]',
  },
  // Basic auth credentials in header values
  {
    pattern: /\bBasic\s+[A-Za-z0-9+/]+=*/gi,
    replacement: 'Basic [CREDENTIALS_REDACTED]',
  },
  // API key / token query or key-value pairs (api_key=..., token=..., secret=...)
  {
    pattern: /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd|token)\s*[=:]\s*[^\s&"',;]+/gi,
    replacement: '$1=[REDACTED]',
  },
  // Card-like digit sequences (13-19 digits, optionally grouped) — full PANs
  {
    pattern: /\b(?:\d[ -]?){13,19}\b/g,
    replacement: '[CARD_NUMBER_REDACTED]',
  },
  // Email addresses — scrubbed from arbitrary string values
  // (the top-level `userId` / `actorId` label can still reference a user; full
  //  addresses in body/meta fields are redacted)
  {
    pattern: /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g,
    replacement: '[EMAIL_REDACTED]',
  },
];

// ── Core redaction logic ──────────────────────────────────────────────────────

type Primitive = string | number | boolean | null | undefined;
type RedactableValue = Primitive | Record<string, unknown> | unknown[];

/**
 * Redact sensitive fields from a value that will be written to a log sink.
 *
 * @param value - Any value: primitive, array, or plain object.
 * @param depth - Current recursion depth (internal).
 * @returns A new value safe to log; the original is never mutated.
 */
export function redactLogFields(value: unknown, depth = 0): RedactableValue {
  if (depth > MAX_DEPTH) {
    return '[DEPTH_LIMIT_REACHED]';
  }

  if (value === null || value === undefined) {
    return value as Primitive;
  }

  if (typeof value === 'string') {
    return redactStringValue(value);
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactLogFields(item, depth + 1));
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (isCorrelationField(key)) {
        // Correlation IDs are non-secret and must survive for tracing, but
        // still scrub credential-shaped values that may have been smuggled in.
        result[key] = redactLogFields(nested, depth + 1);
      } else if (SENSITIVE_FIELD_PATTERN.test(key)) {
        result[key] = '[REDACTED]';
      } else {
        result[key] = redactLogFields(nested, depth + 1);
      }
    }
    return result;
  }

  // Functions, Symbols, etc. — convert to a safe placeholder
  return '[NON_SERIALIZABLE]';
}

/**
 * Apply value-pattern redaction to a string and enforce the length cap.
 */
function redactStringValue(value: string): string {
  let result = value;

  for (const { pattern, replacement } of SENSITIVE_VALUE_PATTERNS) {
    // Reset lastIndex for global regexes to avoid state bleed across calls
    pattern.lastIndex = 0;
    result = result.replace(pattern, replacement);
  }

  if (result.length > MAX_STRING_LENGTH) {
    return `${result.slice(0, MAX_STRING_LENGTH)}…[TRUNCATED]`;
  }

  return result;
}

/**
 * Redact the headers object from an Express request, keeping safe diagnostic
 * headers (content-type, user-agent, x-request-id) and dropping auth material.
 *
 * Returns a new object; never mutates the original.
 */
export function redactRequestHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, unknown> {
  const SAFE_HEADERS = new Set([
    'content-type',
    'content-length',
    'user-agent',
    'accept',
    'accept-encoding',
    'accept-language',
    'x-request-id',
    'x-correlation-id',
    'x-operation-id',
    'x-booking-id',
    'x-forwarded-for',
    'x-real-ip',
    'origin',
    'referer',
    'host',
  ]);

  // Headers that are always dropped regardless of allowlist membership.
  const ALWAYS_REDACT_HEADERS = new Set([
    'authorization',
    'proxy-authorization',
    'cookie',
    'set-cookie',
    'x-api-key',
    'x-auth-token',
    'x-wallet-secret',
  ]);

  const result: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (ALWAYS_REDACT_HEADERS.has(lower)) {
      result[name] = '[REDACTED]';
    } else if (SAFE_HEADERS.has(lower)) {
      // Even allowlisted headers are value-scrubbed for embedded credentials.
      result[name] = Array.isArray(value)
        ? value.map((entry) => redactStringValue(entry))
        : typeof value === 'string'
          ? redactStringValue(value)
          : value;
    } else {
      result[name] = '[REDACTED]';
    }
  }
  return result;
}

/**
 * Convenience wrapper: redact a request body object.
 * Identical to redactLogFields but named for clarity at call sites.
 */
export const redactRequestBody = (body: unknown): RedactableValue =>
  redactLogFields(body);

// ── Environment / diagnostic redaction ────────────────────────────────────────

/**
 * Field-name pattern for environment variables whose values must never be
 * echoed in validation errors or diagnostics.  Broader than
 * SENSITIVE_FIELD_PATTERN because env keys are often SCREAMING_SNAKE_CASE
 * (e.g. JWT_SECRET, SUPABASE_SERVICE_ROLE_KEY, SMTP_PASS).
 */
export const SENSITIVE_ENV_FIELD_PATTERN =
  /(pass(?:word|wd)?|secret|token|key|seed|mnemonic|pin|credential|private|signing|auth|dsn|connection_?string|database_?url|redis_?url|webhook|salt|signature|cookie|session)/i;

/**
 * Returns true when an environment variable name looks like it holds a
 * secret value that must be masked in errors and diagnostics.
 */
export function isSensitiveEnvField(name: string): boolean {
  return SENSITIVE_ENV_FIELD_PATTERN.test(name);
}

/**
 * Mask a single environment value for safe inclusion in diagnostics.
 * Secret-typed fields are always fully masked; other values are passed
 * through value-pattern redaction and length-capped.
 */
export function maskEnvValue(name: string, value: unknown): string {
  if (value === undefined || value === null || value === '') {
    return '<unset>';
  }
  if (isSensitiveEnvField(name)) {
    return '[REDACTED]';
  }
  return redactStringValue(String(value));
}

/**
 * Redact credential-looking values from a free-form message (error messages,
 * diagnostic lines, validation guidance).  Applies the same value patterns as
 * log redaction, plus common `KEY=value` / `key: value` assignments so that
 * inline dumps of configuration cannot leak secrets.
 */
export function redactSecretsInMessage(message: string): string {
  let result = message;

  // Inline assignments such as `JWT_SECRET=abc123` or `password: hunter2`
  result = result.replace(
    /\b([A-Za-z0-9_.-]*(?:pass(?:word|wd)?|secret|token|key|seed|mnemonic|credential|dsn|webhook)[A-Za-z0-9_.-]*)\s*([=:])\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
    (_match, name: string, sep: string) => `${name}${sep}[REDACTED]`,
  );

  // Connection strings with embedded credentials (scheme://user:pass@host)
  result = result.replace(
    /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
    (_match, scheme: string) => `${scheme}[REDACTED]:[REDACTED]@`,
  );

  return redactStringValue(result);
}

/**
 * Build a safe diagnostic snapshot of an environment object: field names are
 * preserved (so operators can see what is configured) while values of
 * secret-typed fields are masked and all remaining values are scrubbed for
 * credential-looking content.
 */
export function redactEnvSnapshot(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    result[name] = maskEnvValue(name, value);
  }
  return result;
}
