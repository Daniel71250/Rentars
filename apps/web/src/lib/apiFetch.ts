/**
 * Correlation-aware fetch wrapper for client-side API calls.
 *
 * Delegates to the global fetch untouched and, once the request settles,
 * captures the backend's X-Request-Id so subsequent client error reports can
 * be correlated with the failing request. The original Response is returned
 * verbatim and the capture path can never throw into the caller.
 */

import { captureRequestIdFromResponse } from './errorLogger';

export async function apiFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const response = await fetch(input, init);

  try {
    captureRequestIdFromResponse(response);
  } catch {
    // Correlation capture is best-effort — never break response handling.
  }

  return response;
}

export default apiFetch;
