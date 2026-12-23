'use client';

import { ErrorContent } from '@/components/error/ErrorContent';
import { useI18n } from '@/lib/i18n/I18nProvider';
import { getApiErrorCode, isRetryableApiErrorCode } from '@/lib/api/errorCodes';

interface ErrorPageProps {
  error: Error & { digest?: string };
  reset: () => void;
}

export default function ErrorPage({ error, reset }: ErrorPageProps) {
  const { t } = useI18n();

  const code = getApiErrorCode(error);
  const retryable = code ? isRetryableApiErrorCode(code) : true;

  const title = code ? t(`errors.api.${code}.title`, t('errors.global.title')) : t('errors.global.title');
  const description = code
    ? t(`errors.api.${code}.description`, t('errors.global.description'))
    : t('errors.global.description');
  const retryLabel = retryable ? t('errors.global.retry') : t('errors.global.back');
  const retryAriaLabel = retryable ? t('errors.global.retryAriaLabel') : t('errors.global.backAriaLabel');

  return (
    <ErrorContent
      error={error}
      reset={retryable ? reset : undefined}
      context="global-error-boundary"
      title={title}
      description={description}
      retryLabel={retryLabel}
      retryAriaLabel={retryAriaLabel}
      errorDetailsLabel={t('errors.global.detailsLabel')}
      errorIdLabel={t('errors.global.errorIdLabel')}
    />
  );
}