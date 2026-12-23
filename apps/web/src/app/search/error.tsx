'use client';

import { useI18n } from '@/lib/i18n';
import { ErrorContent } from '@/components/error/ErrorContent';
import { getErrorCode, isRetryableError } from '@/lib/errors';

interface SearchErrorProps {
  error: Error & { digest?: string; code?: string; retryable?: boolean };
  reset: () => void;
}

export default function SearchError({ error, reset }: SearchErrorProps) {
  const { t } = useI18n();

  const code = getErrorCode(error);
  const retryable = isRetryableError(error);

  const titleKey = code ? `errors.codes.${code}.title` : 'errors.search.title';
  const descriptionKey = code ? `errors.codes.${code}.description` : 'errors.search.description';

  const title = t(titleKey, { defaultValue: t('errors.search.title') });
  const description = t(descriptionKey, { defaultValue: t('errors.search.description') });

  return (
    <ErrorContent
      error={error}
      reset={reset}
      context="search-error"
      code={code}
      retryable={retryable}
      title={title}
      description={description}
      retryLabel={t('errors.actions.retry')}
      homeLabel={t('errors.actions.goHome')}
    />
  );
}