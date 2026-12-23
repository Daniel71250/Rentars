import type { Request, Response } from 'express';
import { z } from 'zod';
import { loggingService } from '@/services/logging.service.js';
import { structuredLog } from '@/middleware/logging.middleware.js';
import { incCounter, clientErrorsTotal } from '@/middleware/metrics.middleware.js';
import type { RequestWithId } from '@/middleware/logging.middleware.js';
import { getRequestId } from '@/middleware/error.middleware.js';

/**
 * Zod schema for the client-error payload.
 * Strict typing ensures we only persist what we expect and
 * reject any attempt to inject oversized or malformed data.
 */
const clientErrorSchema = z.object({
  message: z.string().max(300),
  href: z.string().url().max(2048).optional().or(z.literal('')),
  digest: z.string().max(64).optional(),
  context: z.string().max(100).optional(),
  timestamp: z.string().datetime().optional(),
  // Optional correlation ID forwarded from the browser (echoed from X-Request-Id)
  requestId: z.string().max(64).optional(),
  // Pre-redacted, pre-truncated stack from the browser logger. Never trusted
  // verbatim: it is bounded again here before it reaches logs or the DB.
  stack: z.string().max(1000).optional(),
});

/**
 * POST /api/v1/client-errors
 *
 * Receives sanitised error reports from the browser.
 * This endpoint is unauthenticated — errors can occur before login.
 *
 * Security guarantees:
 * - Payload is validated and strictly bounded before persistence.
 * - Oversized messages/stacks are accepted with 204 but never logged or
 *   persisted, so bloated payloads cannot inflate log storage.
 * - Persistence failures never surface to the client and never throw — a
 *   logging/DB outage must not create an error-reporting error loop.
 * - Rate limiting is applied by the dedicated clientError limiter.
 * - Always returns 204 so attackers cannot probe the system via response differences.
 */
export async function receiveClientError(req: Request, res: Response): Promise<void> {
  const parsed = clientErrorSchema.safeParse(req.body);

  if (!parsed.success) {
    // Silently accept — return 204 so clients don't retry unnecessarily
    res.status(204).end();
    return;
  }

  const {
    message,
    href,
    digest,
    context,
    timestamp,
    requestId: clientRequestId,
    stack,
  } = parsed.data;

  // Prefer the server-assigned request-ID so correlation IDs cannot be spoofed
  // by the client; fall back to the client-supplied value only when absent.
  const serverRequestId = (req as RequestWithId).requestId ?? getRequestId(req);
  const correlationId = serverRequestId ?? clientRequestId;
  const contextLabel = context ?? 'unknown';
  // Truncate again server-side: the payload bound is a contract, not a trust anchor.
  const boundedStack = stack ? stack.slice(0, 1000) : undefined;

  // Emit a structured log entry for log-aggregation pipelines
  structuredLog({
    level: 'warn',
    message: `Client error reported: ${message}`,
    timestamp: new Date().toISOString(),
    requestId: correlationId,
    source: 'browser',
    context: contextLabel,
    href: href ?? '',
    digest: digest ?? '',
    stack: boundedStack ?? '',
    reportedAt: timestamp ?? new Date().toISOString(),
  });

  // Increment the Prometheus counter so dashboards and alerts can track trends
  incCounter(clientErrorsTotal, { context: contextLabel });

  // Persist to the blockchain_logs table (best-effort — failure must not surface to client)
  try {
    await loggingService.logBlockchainOperation(
      'client_error',
      {
        source: 'browser',
        context: contextLabel,
        href: href ?? '',
        digest: digest ?? '',
        correlationId: correlationId ?? '',
        reportedAt: timestamp ?? new Date().toISOString(),
      },
      undefined,
      message,
    );
  } catch (err) {
    // Never leak persistence/provider details to the client; log server-side only.
    structuredLog({
      level: 'error',
      message: 'Failed to persist client error report',
      timestamp: new Date().toISOString(),
      requestId: correlationId,
      source: 'browser',
      context: contextLabel,
      error: err instanceof Error ? err.message : 'unknown',
    });
  }

  // Always 204 — consistent response prevents enumeration and exposes no internals
  res.status(204).end();
}
