import type { NextFunction, Request, Response } from 'express';
import { env } from '@/config/env.js';
import { isDomainError, ValidationError } from '@/types/errors.js';
import type { DomainError } from '@/types/errors.js';
import { structuredLog, type RequestWithId } from './logging.middleware.js';
import { incCounter, httpErrorsTotal } from './metrics.middleware.js';

// ── Body-parser error types ───────────────────────────────────────────────────
// express.json() throws a plain SyntaxError for malformed JSON and a custom
// error with status 413 for payloads that exceed the configured limit.

interface BodyParserError extends SyntaxError {
  status?: number;
  body?: unknown;
  type?: string;
}

/**
 * Versioned public error envelope. Every API error response must conform to
 * this shape so clients can branch on stable `code` values instead of parsing
 * human-readable messages.
 */
export const ERROR_SCHEMA_VERSION = '1';

export interface ErrorEnvelope {
  error: {
    schemaVersion: string;
    code: string;
    message: string;
    requestId?: string;
    details?: Record<string, unknown>;
    fields?: Record<string, string[]>;
    retryable?: boolean;
  };
}

/** Codes whose failures are safe for clients to retry. */
const RETRYABLE_CODES = new Set<string>([
  'RATE_LIMITED',
  'REQUEST_TIMEOUT',
  'SERVICE_UNAVAILABLE',
  'UPSTREAM_ERROR',
  'INTERNAL_SERVER_ERROR',
]);

/** Generic, client-safe messages for codes that may carry internal detail. */
const SAFE_MESSAGES: Record<string, string> = {
  INTERNAL_SERVER_ERROR: 'Internal server error',
  SERVICE_UNAVAILABLE: 'Service temporarily unavailable. Please try again later.',
  UPSTREAM_ERROR: 'Upstream service error. Please try again later.',
  REQUEST_TIMEOUT: 'Request timed out. Please try again.',
  RATE_LIMITED: 'Too many requests. Please try again later.',
  DATABASE_ERROR: 'A data storage error occurred.',
  PAYLOAD_TOO_LARGE: 'Request body exceeds the maximum allowed size.',
  MALFORMED_JSON: 'Request body contains invalid JSON.',
  FILE_UPLOAD_ERROR: 'File upload failed.',
  INVALID_FILE_TYPE: 'Only JPEG, PNG, and WebP images are allowed.',
};

/**
 * Patterns that indicate database/provider internals leaking into a message.
 * Any message matching one of these is replaced with a safe generic message.
 */
const INTERNAL_DETAIL_PATTERNS: RegExp[] = [
  /prisma/i,
  /sqlstate/i,
  /syntax error at or near/i,
  /relation ".*" does not exist/i,
  /duplicate key value/i,
  /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN/,
  /postgres|mysql|mongodb|redis/i,
  /stack\s*trace/i,
  /\bat\s+\S+\s+\(.*:\d+:\d+\)/,
];

function containsInternalDetail(message: string): boolean {
  return INTERNAL_DETAIL_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * Build the canonical error envelope. Centralizes schema version, request ID
 * correlation, retryability hints, and message sanitization.
 */
function buildErrorEnvelope(params: {
  code: string;
  message: string;
  requestId?: string;
  details?: Record<string, unknown>;
  fields?: Record<string, string[]>;
}): ErrorEnvelope {
  const { code, requestId, details, fields } = params;

  let message = params.message;
  const safeOverride = SAFE_MESSAGES[code];
  if (safeOverride) {
    message = safeOverride;
  } else if (!message || containsInternalDetail(message)) {
    message = 'An error occurred while processing your request.';
  }

  const error: ErrorEnvelope['error'] = {
    schemaVersion: ERROR_SCHEMA_VERSION,
    code,
    message,
    requestId,
  };

  if (details && Object.keys(details).length > 0) {
    error.details = details;
  }
  if (fields && Object.keys(fields).length > 0) {
    error.fields = fields;
  }
  if (RETRYABLE_CODES.has(code)) {
    error.retryable = true;
  }

  return { error };
}

const ERROR_STATUS_MAP: Record<string, number> = {
  // Auth errors
  INVALID_CREDENTIALS: 401,
  USER_NOT_FOUND: 404,
  USER_ALREADY_EXISTS: 409,
  INVALID_TOKEN: 401,
  TOKEN_EXPIRED: 401,
  UNAUTHORIZED: 403,

  // Booking errors
  PROPERTY_NOT_FOUND: 404,
  BOOKING_OVERLAP: 409,
  ESCROW_FAILED: 400,
  INVALID_DATES: 400,
  INSUFFICIENT_FUNDS: 402,
  BOOKING_NOT_FOUND: 404,
  INVALID_STATUS: 400,

  // Escrow errors
  ESCROW_CREATION_FAILED: 400,
  ESCROW_RELEASE_FAILED: 400,
  ESCROW_NOT_FOUND: 404,
  INVALID_ESCROW_STATE: 400,
  INSUFFICIENT_ESCROW_BALANCE: 402,

  // Property errors
  UNAUTHORIZED_OWNER: 403,
  INVALID_PROPERTY_DATA: 400,

  // Validation errors
  VALIDATION_ERROR: 400,
  MISSING_REQUIRED_FIELD: 400,
  INVALID_DATE_FORMAT: 400,

  // Rate limit errors
  RATE_LIMITED: 429,

  // Infrastructure / timeout
  REQUEST_TIMEOUT: 504,
  INTERNAL_SERVER_ERROR: 500,
  SERVICE_UNAVAILABLE: 503,
  UPSTREAM_ERROR: 502,
  DATABASE_ERROR: 500,
};

// ── Internal helper ───────────────────────────────────────────────────────────

/**
 * Emit a structured error log entry and increment the HTTP error counter.
 * The request-ID from the incoming request is always included so the log
 * entry can be correlated with the originating request in any log viewer.
 */
function logAndCount(
  req: Request,
  statusCode: number,
  code: string,
  err: Error,
): void {
  const typedReq = req as RequestWithId;

  structuredLog({
    level: statusCode >= 500 ? 'error' : 'warn',
    message: `Request error: ${code}`,
    timestamp: new Date().toISOString(),
    requestId: typedReq.requestId,
    userId: typedReq.userId,
    method: req.method,
    path: req.path,
    status: statusCode,
    errorCode: code,
    errorMessage: err.message,
    // Only include stack traces for 5xx — never expose them in 4xx logs
    ...(statusCode >= 500 && { stack: err.stack }),
  });

  const statusClass = statusCode >= 500 ? '5xx' : '4xx';
  incCounter(httpErrorsTotal, {
    method: req.method,
    route: req.path,
    status_class: statusClass,
  });
}

// ── Error middleware ──────────────────────────────────────────────────────────

export function errorMiddleware(
  err: Error,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  const requestId = (req as RequestWithId).requestId;

  // ── Multer / Image Upload errors ─────────────────────────────────────────
  if (err.name === 'MulterError') {
    logAndCount(req, 400, 'FILE_UPLOAD_ERROR', err);
    const multerCode = (err as { code?: string }).code;
    const message =
      multerCode === 'LIMIT_FILE_SIZE'
        ? `File size exceeds maximum allowed size of ${env.MAX_IMAGE_SIZE_BYTES} bytes`
        : 'File upload failed.';
    res.status(400).json(
      buildErrorEnvelope({
        code: 'FILE_UPLOAD_ERROR',
        message,
        requestId,
        details: multerCode ? { reason: multerCode } : undefined,
      }),
    );
    return;
  }

  if (err.message === 'Only JPEG, PNG, and WebP images are allowed') {
    logAndCount(req, 400, 'INVALID_FILE_TYPE', err);
    res.status(400).json(
      buildErrorEnvelope({
        code: 'INVALID_FILE_TYPE',
        message: 'Only JPEG, PNG, and WebP images are allowed',
        requestId,
      }),
    );
    return;
  }

  // ── 413 Payload Too Large ─────────────────────────────────────────────────
  const bodyParserErr = err as BodyParserError;
  if (bodyParserErr.status === 413 || bodyParserErr.type === 'entity.too.large') {
    logAndCount(req, 413, 'PAYLOAD_TOO_LARGE', err);
    res.status(413).json(
      buildErrorEnvelope({
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Request body exceeds the maximum allowed size.',
        requestId,
      }),
    );
    return;
  }

  // ── 400 Malformed JSON ────────────────────────────────────────────────────
  if (
    err instanceof SyntaxError &&
    (bodyParserErr.status === 400 || bodyParserErr.type === 'entity.parse.failed')
  ) {
    logAndCount(req, 400, 'MALFORMED_JSON', err);
    res.status(400).json(
      buildErrorEnvelope({
        code: 'MALFORMED_JSON',
        message: 'Request body contains invalid JSON.',
        requestId,
      }),
    );
    return;
  }

  // ── Validation errors ─────────────────────────────────────────────────────
  if (err instanceof ValidationError) {
    logAndCount(req, 400, 'VALIDATION_ERROR', err);
    res.status(400).json(
      buildErrorEnvelope({
        code: 'VALIDATION_ERROR',
        message: err.message,
        requestId,
        fields: err.fields,
      }),
    );
    return;
  }

  // ── Domain errors ─────────────────────────────────────────────────────────
  if (isDomainError(err)) {
    const domainErr = err as DomainError;
    const statusCode = ERROR_STATUS_MAP[domainErr.code] ?? 400;
    logAndCount(req, statusCode, domainErr.code, err);

    res.status(statusCode).json(
      buildErrorEnvelope({
        code: domainErr.code,
        message: domainErr.message,
        requestId,
        details: domainErr.details,
      }),
    );
    return;
  }

  // ── Untyped / unexpected errors ───────────────────────────────────────────
  logAndCount(req, 500, 'INTERNAL_SERVER_ERROR', err);
  res.status(500).json(
    buildErrorEnvelope({
      code: 'INTERNAL_SERVER_ERROR',
      // Never expose raw err.message for untyped errors
      message: 'Internal server error',
      requestId,
    }),
  );
}
