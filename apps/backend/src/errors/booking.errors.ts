import {
  ERROR_SCHEMA_VERSION,
  ErrorResponseBody,
  buildErrorResponse,
  getRequestId,
  safeMessageForCode,
} from './api-error.schema';

// Error codes for booking operations
export enum BookingErrorCode {
  PROPERTY_NOT_FOUND = 'PROPERTY_NOT_FOUND',
  BOOKING_OVERLAP = 'BOOKING_OVERLAP',
  BOOKING_CONFLICT = 'BOOKING_CONFLICT',
  ESCROW_FAILED = 'ESCROW_FAILED',
  INVALID_DATES = 'INVALID_DATES',
  INSUFFICIENT_FUNDS = 'INSUFFICIENT_FUNDS',
  BOOKING_NOT_FOUND = 'BOOKING_NOT_FOUND',
  UNAUTHORIZED = 'UNAUTHORIZED',
  INVALID_STATUS = 'INVALID_STATUS',
  INVALID_TRANSITION = 'INVALID_TRANSITION',
}

export class BookingError extends Error {
  constructor(
    public code: BookingErrorCode,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'BookingError';
    Object.setPrototypeOf(this, BookingError.prototype);
  }
}

// Generic, non-disclosing message for booking conflicts. Must never include
// the conflicting booking's tenant, property, or date details.
export const BOOKING_CONFLICT_MESSAGE =
  'The requested dates are no longer available. Please choose different dates.';

// HTTP status mapping for booking error codes.
export function getBookingErrorHttpStatus(code: BookingErrorCode): number {
  switch (code) {
    case BookingErrorCode.PROPERTY_NOT_FOUND:
    case BookingErrorCode.BOOKING_NOT_FOUND:
      return 404;
    case BookingErrorCode.UNAUTHORIZED:
      return 403;
    case BookingErrorCode.BOOKING_OVERLAP:
    case BookingErrorCode.BOOKING_CONFLICT:
      return 409;
    case BookingErrorCode.INVALID_DATES:
    case BookingErrorCode.INVALID_STATUS:
    case BookingErrorCode.INVALID_TRANSITION:
      return 400;
    case BookingErrorCode.ESCROW_FAILED:
    case BookingErrorCode.INSUFFICIENT_FUNDS:
      return 402;
    default:
      return 500;
  }
}

// Sanitizes a booking error for client responses, ensuring conflict errors
// do not leak another tenant's information and that internal details never
// reach the client. Responses follow the shared versioned error schema.
export function toBookingErrorResponse(
  error: BookingError,
  requestId?: string,
): {
  status: number;
  body: ErrorResponseBody;
} {
  const status = getBookingErrorHttpStatus(error.code);
  const correlationId = getRequestId(requestId);

  if (
    error.code === BookingErrorCode.BOOKING_CONFLICT ||
    error.code === BookingErrorCode.BOOKING_OVERLAP
  ) {
    return {
      status,
      body: buildErrorResponse({
        code: error.code,
        message: BOOKING_CONFLICT_MESSAGE,
        requestId: correlationId,
        schemaVersion: ERROR_SCHEMA_VERSION,
      }),
    };
  }

  // Only expose validation-style details for client-correctable errors.
  const details =
    status === 400 && error.details ? error.details : undefined;

  return {
    status,
    body: buildErrorResponse({
      code: error.code,
      message: safeMessageForCode(error.code, error.message),
      requestId: correlationId,
      details,
      schemaVersion: ERROR_SCHEMA_VERSION,
    }),
  };
}