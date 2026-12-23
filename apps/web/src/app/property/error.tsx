'use client';

import { useI18n } from '@/lib/i18n';
import { ErrorContent } from '@/components/error/ErrorContent';
import { AsyncStateAnnouncer } from '@/components/state/AsyncStateAnnouncer';

interface PropertyErrorProps {
  error: Error & { digest?: string; code?: string; status?: number };
  reset: () => void;
}

const RETRYABLE_CODES = new Set([
  'RATE_LIMITED',
  'UPSTREAM_UNAVAILABLE',
  'TIMEOUT',
  'SERVICE_UNAVAILABLE',
  'NETWORK_ERROR',
]);

const NON_RETRYABLE_CODES = new Set([
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'VALIDATION_ERROR',
  'CONFLICT',
]);

function isRetryable(error: PropertyErrorProps['error']): boolean {
  if (typeof error.code === 'string') {
    if (RETRYABLE_CODES.has(error.code)) return true;
    if (NON_RETRYABLE_CODES.has(error.code)) return false;
  }
  if (typeof error.status === 'number') {
    if (error.status === 429 || error.status >= 500) return true;
    if (error.status >= 400 && error.status < 500) return false;
  }
  return true;
}

function resolveMessageKey(error: PropertyErrorProps['error']): string {
  if (typeof error.code === 'string') {
    const key = `errors.codes.${error.code}`;
    return key;
  }
  return 'errors.property.description';
}

export default function PropertyError({ error, reset }: PropertyErrorProps) {
  const { t } = useI18n();
  const retryable = isRetryable(error);
  const messageKey = resolveMessageKey(error);
  const translated = t(messageKey);
  const description =
    translated && translated !== messageKey
      ? translated
      : t('errors.property.description');

  return (
    <>
      <AsyncStateAnnouncer
        state="error"
        message={t('errors.property.announcement')}
      />
      <ErrorContent
        error={error}
        reset={reset}
        context="property-error"
        title={t('errors.property.title')}
        description={t('errors.property.description')}
        retryLabel={t('errors.retry')}
        retryAriaLabel={t('errors.retryAriaLabel')}
      />
    </>
  );
}
</｜｜DSML｜｜ parameter>
</invoke>