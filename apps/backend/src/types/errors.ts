/**
 * Stable machine-readable error codes for the Rentars API.
 *
 * Every error response includes an `error.code` field drawn from this module.
 * HTTP statuses are unchanged; codes add specificity within a status.
 *
 * Documented codes are listed below by category.  Frontend code should branch
 * on these strings rather than on HTTP status alone.
 *
 * @example Response shape
 * ```json
 * {
 *   "error": {
 *     "code": "BOOKING_OVERLAP",
 *     "message": "The property is already booked for those dates.",
 *     "details": { "conflictingBookingId": "abc-123" }
 *   }
 * }
 * ```
 */

// ─── Re-exports ────────────────────────────────────────────────────────────
import { BookingError } from '../errors/booking.errors.js';
export { BookingError } from '../errors/booking.errors.js';

// ─── Escrow ─────────────────────────────────────────────────────────────────

/**
 * Escrow operation error codes.
 *
 * | Code | HTTP | Meaning |
 * |------|------|---------|
 * | ESCROW_CREATION_FAILED | 400 | Could not initialise the TrustlessWork escrow |
 * | ESCROW_RELEASE_FAILED | 400 | Escrow release to owner failed |
 * | ESCROW_NOT_FOUND | 404 | Escrow ID does not match any known record |
 * | INVALID_ESCROW_STATE | 400 | Operation not valid in current escrow state |
 * | INSUFFICIENT_ESCROW_BALANCE | 402 | Wallet balance too low to fund escrow |
 */
export enum EscrowErrorCode {
  ESCROW_CREATION_FAILED = 'ESCROW_CREATION_FAILED',
  ESCROW_RELEASE_FAILED = 'ESCROW_RELEASE_FAILED',
  ESCROW_NOT_FOUND = 'ESCROW_NOT_FOUND',
  INVALID_ESCROW_STATE = 'INVALID_ESCROW_STATE',
  INSUFFICIENT_ESCROW_BALANCE = 'INSUFFICIENT_ESCROW_BALANCE',
}

export class EscrowError extends Error {
  constructor(
    public code: EscrowErrorCode,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'EscrowError';
    Object.setPrototypeOf(this, EscrowError.prototype);
  }
}

// ─── Property ────────────────────────────────────────────────────────────────

/**
 * Property operation error codes.
 *
 * | Code | HTTP | Meaning |
 * |------|------|---------|
 * | PROPERTY_NOT_FOUND | 404 | No property matches the supplied ID |
 * | UNAUTHORIZED_OWNER | 403 | Caller is not the property owner |
 * | INVALID_PROPERTY_DATA | 400 | Property payload failed schema validation |
 */
export enum PropertyErrorCode {
  PROPERTY_NOT_FOUND = 'PROPERTY_NOT_FOUND',
  UNAUTHORIZED_OWNER = 'UNAUTHORIZED_OWNER',
  INVALID_PROPERTY_DATA = 'INVALID_PROPERTY_DATA',
}

export class PropertyError extends Error {
  constructor(
    public code: PropertyErrorCode,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'PropertyError';
    Object.setPrototypeOf(this, PropertyError.prototype);
  }
}

// ─── Auth ─────────────────────────────────────────────────────────────────────

/**
 * Authentication / authorisation error codes.
 *
 * | Code | HTTP | Meaning |
 * |------|------|---------|
 * | INVALID_CREDENTIALS | 401 | Wrong email or password |
 * | USER_NOT_FOUND | 404 | No account for the supplied identifier |
 * | USER_ALREADY_EXISTS | 409 | Registration attempted with a duplicate email |
 * | INVALID_TOKEN | 401 | JWT is malformed or has an invalid signature |
 * | TOKEN_EXPIRED | 401 | JWT has passed its expiry date |
 * | UNAUTHORIZED | 403 | Caller is authenticated but lacks permission |
 */
export enum AuthErrorCode {
  INVALID_CREDENTIALS = 'INVALID_CREDENTIALS',
  USER_NOT_FOUND = 'USER_NOT_FOUND',
  USER_ALREADY_EXISTS = 'USER_ALREADY_EXISTS',
  INVALID_TOKEN = 'INVALID_TOKEN',
  TOKEN_EXPIRED = 'TOKEN_EXPIRED',
  UNAUTHORIZED = 'UNAUTHORIZED',
}

export class AuthError extends Error {
  constructor(
    public code: AuthErrorCode,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AuthError';
    Object.setPrototypeOf(this, AuthError.prototype);
  }
}

export class ValidationError extends Error {
  constructor(
    public message: string,
    public fields: Record<string, string[]> = {},
  ) {
    super(message);
    this.name = 'ValidationError';
    Object.setPrototypeOf(this, ValidationError.prototype);
  }
}

export type DomainError = BookingError | EscrowError | PropertyError | AuthError | ValidationError;

export function isDomainError(error: unknown): error is DomainError {
  return (
    error instanceof BookingError ||
    error instanceof EscrowError ||
    error instanceof PropertyError ||
    error instanceof AuthError ||
    error instanceof ValidationError
  );
}

// ─── Versioned public error envelope ─────────────────────────────────────────

/** Version of the public error envelope. Bump on breaking shape changes. */
export const ERROR_SCHEMA_VERSION = '1' as const;

/** A single field-level validation problem. */
export interface FieldErrorDetail {
  field: string;
  messages: string[];
}

/** Optional, safe-to-expose details attached to an error response. */
export interface ErrorDetails {
  fields?: FieldErrorDetail[];
  [key: string]: unknown;
}

/**
 * The single public error shape returned by every API route.
 *
 * `code` is stable and machine-readable; `message` is a safe, human-readable
 * summary that clients must not parse. `requestId` correlates the response
 * with server logs. `details` is only present when it is safe to expose.
 */
export interface ErrorEnvelope {
  error: {
    schemaVersion: typeof ERROR_SCHEMA_VERSION;
    code: string;
    message: string;
    requestId: string;
    details?: ErrorDetails;
  };
}

// ─── Canonical error-code registry ───────────────────────────────────────────

/** Generic codes used across all controllers. */
export enum ApiErrorCode {
  VALIDATION_FAILED = 'VALIDATION_FAILED',
  BAD_REQUEST = 'BAD_REQUEST',
  UNAUTHENTICATED = 'UNAUTHENTICATED',
  FORBIDDEN = 'FORBIDDEN',
  NOT_FOUND = 'NOT_FOUND',
  CONFLICT = 'CONFLICT',
  RATE_LIMITED = 'RATE_LIMITED',
  UPSTREAM_UNAVAILABLE = 'UPSTREAM_UNAVAILABLE',
  INTERNAL_ERROR = 'INTERNAL_ERROR',
}

export type AnyErrorCode =
  | ApiErrorCode
  | BookingErrorCode
  | EscrowErrorCode
  | PropertyErrorCode
  | AuthErrorCode;

export interface ErrorCodeSpec {
  status: number;
  /** Default safe message used when no explicit safe message is supplied. */
  message: string;
  /** Whether the failure is safe for a client to retry. */
  retryable: boolean;
}

/**
 * Canonical mapping of every documented error code to its HTTP status,
 * default safe message, and retryability. This is the single source of truth
 * for the status policy.
 */
export const ERROR_CODE_REGISTRY: Record<AnyErrorCode, ErrorCodeSpec> = {
  // Generic
  [ApiErrorCode.VALIDATION_FAILED]: {
    status: 400,
    message: 'The request contains invalid or missing fields.',
    retryable: false,
  },
  [ApiErrorCode.BAD_REQUEST]: {
    status: 400,
    message: 'The request could not be processed.',
    retryable: false,
  },
  [ApiErrorCode.UNAUTHENTICATED]: {
    status: 401,
    message: 'Authentication is required.',
    retryable: false,
  },
  [ApiErrorCode.FORBIDDEN]: {
    status: 403,
    message: 'You do not have permission to perform this action.',
    retryable: false,
  },
  [ApiErrorCode.NOT_FOUND]: {
    status: 404,
    message: 'The requested resource was not found.',
    retryable: false,
  },
  [ApiErrorCode.CONFLICT]: {
    status: 409,
    message: 'The request conflicts with the current state of the resource.',
    retryable: false,
  },
  [ApiErrorCode.RATE_LIMITED]: {
    status: 429,
    message: 'Too many requests. Please try again later.',
    retryable: true,
  },
  [ApiErrorCode.UPSTREAM_UNAVAILABLE]: {
    status: 502,
    message: 'An upstream service is temporarily unavailable.',
    retryable: true,
  },
  [ApiErrorCode.INTERNAL_ERROR]: {
    status: 500,
    message: 'An unexpected error occurred.',
    retryable: true,
  },

  // Auth
  [AuthErrorCode.INVALID_CREDENTIALS]: {
    status: 401,
    message: 'Invalid email or password.',
    retryable: false,
  },
  [AuthErrorCode.USER_NOT_FOUND]: {
    status: 404,
    message: 'No account was found for the supplied identifier.',
    retryable: false,
  },
  [AuthErrorCode.USER_ALREADY_EXISTS]: {
    status: 409,
    message: 'An account with that email already exists.',
    retryable: false,
  },
  [AuthErrorCode.INVALID_TOKEN]: {
    status: 401,
    message: 'The supplied token is invalid.',
    retryable: false,
  },
  [AuthErrorCode.TOKEN_EXPIRED]: {
    status: 401,
    message: 'The supplied token has expired.',
    retryable: false,
  },
  [AuthErrorCode.UNAUTHORIZED]: {
    status: 403,
    message: 'You do not have permission to perform this action.',
    retryable: false,
  },

  // Property
  [PropertyErrorCode.PROPERTY_NOT_FOUND]: {
    status: 404,
    message: 'The requested property was not found.',
    retryable: false,
  },
  [PropertyErrorCode.UNAUTHORIZED_OWNER]: {
    status: 403,
    message: 'You are not the owner of this property.',
    retryable: false,
  },
  [PropertyErrorCode.INVALID_PROPERTY_DATA]: {
    status: 400,
    message: 'The property data is invalid.',
    retryable: false,
  },

  // Escrow
  [EscrowErrorCode.ESCROW_CREATION_FAILED]: {
    status: 400,
    message: 'The escrow could not be created.',
    retryable: false,
  },
  [EscrowErrorCode.ESCROW_RELEASE_FAILED]: {
    status: 400,
    message: 'The escrow could not be released.',
    retryable: false,
  },
  [EscrowErrorCode.ESCROW_NOT_FOUND]: {
    status: 404,
    message: 'The requested escrow was not found.',
    retryable: false,
  },
  [EscrowErrorCode.INVALID_ESCROW_STATE]: {
    status: 400,
    message: 'The operation is not valid for the current escrow state.',
    retryable: false,
  },
  [EscrowErrorCode.INSUFFICIENT_ESCROW_BALANCE]: {
    status: 402,
    message: 'The wallet balance is too low to fund the escrow.',
    retryable: false,
  },

  // Booking
  [BookingErrorCode.BOOKING_NOT_FOUND]: {
    status: 404,
    message: 'The requested booking was not found.',
    retryable: false,
  },
  [BookingErrorCode.BOOKING_OVERLAP]: {
    status: 409,
    message: 'The property is already booked for those dates.',
    retryable: false,
  },
  [BookingErrorCode.INVALID_BOOKING_DATES]: {
    status: 400,
    message: 'The booking dates are invalid.',
    retryable: false,
  },
  [BookingErrorCode.BOOKING_ALREADY_CANCELLED]: {
    status: 409,
    message: 'The booking has already been cancelled.',
    retryable: false,
  },
  [BookingErrorCode.BOOKING_CANNOT_BE_CANCELLED]: {
    status: 409,
    message: 'The booking cannot be cancelled in its current state.',
    retryable: false,
  },
  [BookingErrorCode.UNAUTHORIZED_BOOKING_ACCESS]: {
    status: 403,
    message: 'You do not have access to this booking.',
    retryable: false,
  },
};

export function isKnownErrorCode(code: string): code is AnyErrorCode {
  return Object.prototype.hasOwnProperty.call(ERROR_CODE_REGISTRY, code);
}

export function getErrorCodeSpec(code: string): ErrorCodeSpec {
  return isKnownErrorCode(code)
    ? ERROR_CODE_REGISTRY[code]
    : ERROR_CODE_REGISTRY[ApiErrorCode.INTERNAL_ERROR];
}

// ─── Redaction helpers ───────────────────────────────────────────────────────

const REDACTED = '[redacted]';

/**
 * Keys whose values must never be exposed to clients. Matching is
 * case-insensitive and substring-based to catch variants like
 * `dbPassword`, `apiKey`, `authorization`, `stack`, etc.
 */
const SENSITIVE_KEY_PATTERNS = [
  'password',
  'passwd',
  'secret',
  'token',
  'apikey',
  'api_key',
  'authorization',
  'cookie',
  'credential',
  'privatekey',
  'private_key',
  'connectionstring',
  'connection_string',
  'databaseurl',
  'database_url',
  'stack',
  'stacktrace',
  'stack_trace',
  'sql',
  'query',
  'provider',
  'upstreambody',
  'upstream_body',
];

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE_KEY_PATTERNS.some((pattern) => lower.includes(pattern));
}

/**
 * Recursively strip sensitive keys and non-primitive internals from a details
 * object so that database/provider/secret data never reaches clients.
 */
export function redactDetails(
  details: Record<string, unknown> | undefined,
  depth = 0,
): ErrorDetails | undefined {
  if (!details || depth > 4) return undefined;

  const out: Record<string, unknown> = {};
  let hasEntries = false;

  for (const [key, value] of Object.entries(details)) {
    if (isSensitiveKey(key)) continue;
    if (value === undefined || value === null) continue;

    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
      hasEntries = true;
    } else if (Array.isArray(value)) {
      const items = value.filter(
        (item) =>
          typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean',
      );
      if (items.length > 0) {
        out[key] = items;
        hasEntries = true;
      }
    } else if (typeof value === 'object') {
      const nested = redactDetails(value as Record<string, unknown>, depth + 1);
      if (nested && Object.keys(nested).length > 0) {
        out[key] = nested;
        hasEntries = true;
      }
    }
  }

  return hasEntries ? (out as ErrorDetails) : undefined;
}

// ─── Normalization ───────────────────────────────────────────────────────────

/** Internal representation produced by normalizers before envelope creation. */
export interface NormalizedError {
  code: AnyErrorCode;
  status: number;
  message: string;
  retryable: boolean;
  details?: ErrorDetails;
}

function normalizeValidationError(error: ValidationError): NormalizedError {
  const fields: FieldErrorDetail[] = Object.entries(error.fields).map(([field, messages]) => ({
    field,
    messages: Array.isArray(messages) ? messages.map(String) : [String(messages)],
  }));
  const spec = ERROR_CODE_REGISTRY[ApiErrorCode.VALIDATION_FAILED];
  return {
    code: ApiErrorCode.VALIDATION_FAILED,
    status: spec.status,
    message: spec.message,
    retryable: spec.retryable,
    details: fields.length > 0 ? { fields } : undefined,
  };
}

function normalizeDomainError(error: DomainError): NormalizedError {
  if (error instanceof ValidationError) return normalizeValidationError(error);

  const code = error.code as AnyErrorCode;
  const spec = getErrorCodeSpec(code);
  const details = redactDetails(error.details);

  return {
    code: isKnownErrorCode(code) ? code : ApiErrorCode.INTERNAL_ERROR,
    status: spec.status,
    message: spec.message,
    retryable: spec.retryable,
    details,
  };
}

/** Shape of errors thrown by HTTP libraries (e.g. express-rate-limit, axios). */
interface HttpLikeError {
  status?: number;
  statusCode?: number;
  code?: string;
  type?: string;
  retryAfter?: number;
  headers?: Record<string, unknown>;
  response?: { status?: number };
  isAxiosError?: boolean;
}

function asHttpLikeError(error: unknown): HttpLikeError | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  return error as HttpLikeError;
}

/**
 * Normalize any thrown value into a safe, client-facing error description.
 *
 * Handles domain errors, validation errors, rate-limit errors, upstream
 * failures, and unknown errors. Never leaks stack traces, SQL, provider
 * payloads, or secrets.
 */
export function normalizeError(error: unknown): NormalizedError {
  if (error instanceof ValidationError) return normalizeValidationError(error);
  if (isDomainError(error)) return normalizeDomainError(error);

  const httpLike = asHttpLikeError(error);

  if (httpLike) {
    const status = httpLike.status ?? httpLike.statusCode ?? httpLike.response?.status;

    // Rate limiting (429)
    if (status === 429 || httpLike.code === 'RATE_LIMITED') {
      const spec = ERROR_CODE_REGISTRY[ApiErrorCode.RATE_LIMITED];
      const details: ErrorDetails | undefined =
        typeof httpLike.retryAfter === 'number'
          ? { retryAfter: httpLike.retryAfter }
          : undefined;
      return {
        code: ApiErrorCode.RATE_LIMITED,
        status: spec.status,
        message: spec.message,
        retryable: spec.retryable,
        details,
      };
    }

    // Upstream / provider failures (5xx from a dependency)
    if (
      httpLike.isAxiosError ||
      (typeof status === 'number' && status >= 500 && status < 600)
    ) {
      const spec = ERROR_CODE_REGISTRY[ApiErrorCode.UPSTREAM_UNAVAILABLE];
      return {
        code: ApiErrorCode.UPSTREAM_UNAVAILABLE,
        status: spec.status,
        message: spec.message,
        retryable: spec.retryable,
      };
    }

    // Known HTTP statuses without a specific domain code
    if (status === 400) {
      const spec = ERROR_CODE_REGISTRY[ApiErrorCode.BAD_REQUEST];
      return {
        code: ApiErrorCode.BAD_REQUEST,
        status: spec.status,
        message: spec.message,
        retryable: spec.retryable,
      };
    }
    if (status === 401) {
      const spec = ERROR_CODE_REGISTRY[ApiErrorCode.UNAUTHENTICATED];
      return {
        code: ApiErrorCode.UNAUTHENTICATED,
        status: spec.status,
        message: spec.message,
        retryable: spec.retryable,
      };
    }
    if (status === 403) {
      const spec = ERROR_CODE_REGISTRY[ApiErrorCode.FORBIDDEN];
      return {
        code: ApiErrorCode.FORBIDDEN,
        status: spec.status,
        message: spec.message,
        retryable: spec.retryable,
      };
    }
    if (status === 404) {
      const spec = ERROR_CODE_REGISTRY[ApiErrorCode.NOT_FOUND];
      return {
        code: ApiErrorCode.NOT_FOUND,
        status: spec.status,
        message: spec.message,
        retryable: spec.retryable,
      };
    }
    if (status === 409) {
      const spec = ERROR_CODE_REGISTRY[ApiErrorCode.CONFLICT];
      return {
        code: ApiErrorCode.CONFLICT,
        status: spec.status,
        message: spec.message,
        retryable: spec.retryable,
      };
    }
  }

  // Unknown / internal error — never expose internals.
  const spec = ERROR_CODE_REGISTRY[ApiErrorCode.INTERNAL_ERROR];
  return {
    code: ApiErrorCode.INTERNAL_ERROR,
    status: spec.status,
    message: spec.message,
    retryable: spec.retryable,
  };
}

/**
 * Build the versioned public error envelope from any thrown value.
 *
 * @param error - The thrown value to normalize.
 * @param requestId - Correlation ID for the request (e.g. from `req.id`).
 */
export function toErrorEnvelope(error: unknown, requestId: string): ErrorEnvelope {
  const normalized = normalizeError(error);
  const envelope: ErrorEnvelope = {
    error: {
      schemaVersion: ERROR_SCHEMA_VERSION,
      code: normalized.code,
      message: normalized.message,
      requestId,
    },
  };
  if (normalized.details && Object.keys(normalized.details).length > 0) {
    envelope.error.details = normalized.details;
  }
  return envelope;
}

/**
 * Convenience helper to build an envelope directly from a known code.
 * Useful for controllers that want to return a specific documented code.
 */
export function buildErrorEnvelope(
  code: AnyErrorCode,
  requestId: string,
  details?: Record<string, unknown>,
): ErrorEnvelope {
  const spec = getErrorCodeSpec(code);
  const envelope: ErrorEnvelope = {
    error: {
      schemaVersion: ERROR_SCHEMA_VERSION,
      code,
      message: spec.message,
      requestId,
    },
  };
  const safeDetails = redactDetails(details);
  if (safeDetails && Object.keys(safeDetails).length > 0) {
    envelope.error.details = safeDetails;
  }
  return envelope;
}
