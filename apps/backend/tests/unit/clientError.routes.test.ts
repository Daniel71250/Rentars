/**
 * Route-level tests for the client-error reporting endpoint: payload bounds,
 * correlation-id precedence, and the always-204 contract (including when
 * persistence rejects).
 */

import { describe, it, expect, mock, beforeEach } from 'bun:test';
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';
import { errorMiddleware } from '../../src/middleware/error.middleware.js';

// Force the in-memory rate limiter fallback — no Redis server runs here.
process.env.REDIS_URL = '';
process.env.NODE_ENV = 'test';

// ── Service / middleware mocks (before the router import) ─────────────────────

const mockLogBlockchainOperation = mock(async () => {});
const mockStructuredLog = mock(() => {});

mock.module('../../src/services/logging.service.js', () => ({
  loggingService: { logBlockchainOperation: mockLogBlockchainOperation },
  getRequestContext: () => null,
  runWithRequestContext: (_ctx: unknown, next: NextFunction) => next(),
}));

mock.module('../../src/middleware/logging.middleware.js', () => ({
  structuredLog: mockStructuredLog,
  CORRELATION_HEADERS: { requestId: 'x-request-id' },
}));

mock.module('../../src/middleware/metrics.middleware.js', () => ({
  incCounter: mock(() => {}),
  clientErrorsTotal: { name: 'client_errors_total' },
}));

const { default: clientErrorRoutes } = await import('../../src/routes/clientError.routes.js');

// ── App wiring ────────────────────────────────────────────────────────────────
// Mirrors the production chain minimally: JSON parsing, the request-id
// middleware contract (server-assigned id from the x-request-id header), the
// router under test, and the shared error handler.

function requestIdFromHeader(req: Request, res: Response, next: NextFunction): void {
  const raw = req.headers['x-request-id'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  (req as any).requestId = typeof value === 'string' && value ? value : undefined;
  if ((req as any).requestId) {
    res.setHeader('X-Request-Id', (req as any).requestId);
  }
  next();
}

const app = express();
app.use(express.json());
app.use(requestIdFromHeader);
app.use('/client-errors', clientErrorRoutes);
app.use(errorMiddleware);

const validBody = {
  message: 'Checkout failed after wallet prompt',
  href: 'http://localhost/booking/prop-1',
  digest: 'digest-1',
  context: 'booking-form-error',
  timestamp: new Date().toISOString(),
};

describe('POST /client-errors', () => {
  beforeEach(() => {
    // Mocks are module-level and accumulate calls across tests — reset the
    // recorded calls (not the implementations) before each assertion block.
    mockStructuredLog.mockClear();
    mockLogBlockchainOperation.mockClear();
  });

  it('answers 204 for a valid payload and persists it', async () => {
    const res = await request(app).post('/client-errors').send(validBody);

    expect(res.status).toBe(204);
    expect(mockStructuredLog).toHaveBeenCalled();
    expect(mockLogBlockchainOperation).toHaveBeenCalledTimes(1);
  });

  it('answers 204 for an oversized message without logging or persisting it', async () => {
    const res = await request(app)
      .post('/client-errors')
      .send({ ...validBody, message: 'm'.repeat(301) });

    expect(res.status).toBe(204);
    expect(mockStructuredLog).not.toHaveBeenCalled();
    expect(mockLogBlockchainOperation).not.toHaveBeenCalled();
  });

  it('answers 204 for an oversized stack without logging or persisting it', async () => {
    const res = await request(app)
      .post('/client-errors')
      .send({ ...validBody, stack: 's'.repeat(1001) });

    expect(res.status).toBe(204);
    expect(mockStructuredLog).not.toHaveBeenCalled();
    expect(mockLogBlockchainOperation).not.toHaveBeenCalled();
  });

  it('accepts a bounded stack and passes a truncated copy to the structured log', async () => {
    const stack = 'Error: boom\\n    at render (/app/src/page.tsx:1:1)';

    const res = await request(app)
      .post('/client-errors')
      .send({ ...validBody, stack });

    expect(res.status).toBe(204);

    const entry = mockStructuredLog.mock.calls[0][0] as Record<string, string>;
    expect(entry.stack).toContain('Error: boom');
    expect(entry.stack.length).toBeLessThanOrEqual(1000);
  });

  it('prefers the client-supplied requestId over the server-assigned one', async () => {
    const res = await request(app)
      .post('/client-errors')
      .set('x-request-id', 'server-assigned-req-1')
      .send({ ...validBody, requestId: 'client-forwarded-req-1' });

    expect(res.status).toBe(204);

    const entry = mockStructuredLog.mock.calls[0][0] as Record<string, string>;
    expect(entry.requestId).toBe('client-forwarded-req-1');

    const persistenceInput = mockLogBlockchainOperation.mock.calls[0][1] as Record<
      string,
      string
    >;
    expect(persistenceInput.correlationId).toBe('client-forwarded-req-1');
  });

  it('falls back to the server-assigned request id when the client sends none', async () => {
    const res = await request(app)
      .post('/client-errors')
      .set('x-request-id', 'server-assigned-req-2')
      .send(validBody);

    expect(res.status).toBe(204);

    const entry = mockStructuredLog.mock.calls[0][0] as Record<string, string>;
    expect(entry.requestId).toBe('server-assigned-req-2');
  });

  it('still answers 204 when persistence rejects', async () => {
    mockLogBlockchainOperation.mockRejectedValueOnce(new Error('db down'));

    const res = await request(app).post('/client-errors').send(validBody);

    expect(res.status).toBe(204);
  });

  it('answers 204 (and does not throw) for a malformed body', async () => {
    const res = await request(app)
      .post('/client-errors')
      .set('Content-Type', 'application/json')
      .send('{"message": ');

    expect(res.status).toBe(204);
  });
});
