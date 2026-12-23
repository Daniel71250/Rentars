'use client';

import { useEffect, useRef } from 'react';
import { useTranslation } from '@/lib/i18n';

interface BookingErrorProps {
  error: Error & { digest?: string; code?: string };
  reset: () => void;
}

/**
 * Stable API error codes that may surface in the booking flow.
 * User-facing copy is selected from these codes only; message text is never parsed.
 */
const KNOWN_ERROR_CODES = [
  'VALIDATION_ERROR',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'RATE_LIMITED',
  'UPSTREAM_ERROR',
  'INTERNAL_ERROR',
] as const;

type KnownErrorCode = (typeof KNOWN_ERROR_CODES)[number];

const RETRYABLE_ERROR_CODES: ReadonlySet<KnownErrorCode> = new Set<KnownErrorCode>([
  'RATE_LIMITED',
  'UPSTREAM_ERROR',
  'INTERNAL_ERROR',
]);

function resolveErrorCode(code: unknown): KnownErrorCode | null {
  if (typeof code !== 'string') return null;
  return (KNOWN_ERROR_CODES as readonly string[]).includes(code) ? (code as KnownErrorCode) : null;
}

export default function BookingError({ error, reset }: BookingErrorProps) {
  const { t } = useTranslation();
  const retryRef = useRef<HTMLButtonElement>(null);

  const errorCode = resolveErrorCode(error?.code);
  const isRetryable = errorCode === null ? true : RETRYABLE_ERROR_CODES.has(errorCode);
  const codeKey = errorCode ? errorCode.toLowerCase() : 'unknown';

  useEffect(() => {
    if (isRetryable) {
      retryRef.current?.focus();
    }
  }, [isRetryable]);

  return (
    <div
      role="alert"
      aria-live="assertive"
      aria-labelledby="booking-error-title"
      aria-describedby="booking-error-description"
      className="mx-auto flex max-w-lg flex-col items-center gap-4 p-6 text-center"
    >
      <h1 id="booking-error-title" className="text-xl font-semibold">
        {t(`booking.error.title.${codeKey}`)}
      </h1>
      <p id="booking-error-description" className="text-sm text-gray-600">
        {t(`booking.error.description.${codeKey}`)}
      </p>
      {error.digest ? (
        <p className="text-xs text-gray-500">
          {t('booking.error.reference', { digest: error.digest })}
        </p>
      ) : null}
      <div className="flex flex-col gap-2 sm:flex-row">
        {isRetryable && (
          <button
            ref={retryRef}
            type="button"
            onClick={reset}
            aria-label={t('booking.error.retry')}
            className="rounded bg-blue-600 px-4 py-2 text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
          >
            {t('booking.error.retry')}
          </button>
        )}
        <a
          href="/booking"
          aria-label={t('booking.error.back')}
          className="rounded border border-gray-300 px-4 py-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
        >
          {t('booking.error.back')}
        </a>
      </div>
    </div>
  );
}