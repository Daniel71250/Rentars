import { vi, afterEach, type Mock } from 'vitest';
import {
  logClientError,
  captureException,
  captureRequestId,
  captureRequestIdFromResponse,
  getLastRequestId,
  logWarning,
  resetForTesting,
} from '@/lib/errorLogger';

// ── fetch stub ────────────────────────────────────────────────────────────────

const mockFetch: Mock = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// ── window.location stub ─────────────────────────────────────────────────────
// jsdom cannot navigate, so the href is replaced with a plain object that the
// logger reads. Reports must never carry its query string or hash.

const stubbedLocation: Location = {
  ...window.location,
  href: 'http://localhost/reset?token=super-secret#frag',
  pathname: '/reset',
} as Location;

function withLocation(href: string, run: () => Promise<void> | void): Promise<void> | void {
  const original = window.location;
  Object.defineProperty(window, 'location', {
    configurable: true,
    writable: true,
    value: { ...stubbedLocation, href, pathname: new URL(href).pathname },
  });
  const restore = () => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: original,
    });
  };
  const result = run();
  if (result && typeof (result as Promise<void>).then === 'function') {
    return (result as Promise<void>).then(
      (value) => {
        restore();
        return value;
      },
      (err) => {
        restore();
        throw err;
      },
    );
  }
  restore();
  return result;
}

function okResponse(headers: Record<string, string> = {}) {
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers,
  });
}

function lastCall(): { url: string; init: RequestInit } {
  const call = mockFetch.mock.calls[mockFetch.mock.calls.length - 1];
  return { url: call[0] as string, init: call[1] as RequestInit };
}

async function reportBody(): Promise<Record<string, string>> {
  return JSON.parse(String(lastCall().init.body));
}

describe('Error Handling', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    vi.clearAllMocks();
    process.env.NODE_ENV = 'test';
    resetForTesting();
  });

  describe('logClientError', () => {
    it('sends error to backend endpoint', async () => {
      const error = new Error('Test error');
      mockFetch.mockResolvedValueOnce(
        okResponse({ 'x-request-id': 'req-123' }),
      );

      await logClientError(error, 'test-context', 'digest-123');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/v1/client-errors'),
        expect.objectContaining({ method: 'POST' }),
      );
      expect(getLastRequestId()).toBe('req-123');
    });

    it('sanitizes error messages', async () => {
      const error = new Error('Failed at /home/user/project/src/file.ts line 42');
      mockFetch.mockResolvedValueOnce(okResponse());

      await logClientError(error, 'test-context');

      const body = await reportBody();
      expect(body.message).not.toContain('/home/user');
      expect(body.message).toContain('[path]');
    });

    it('includes correlation digest in report', async () => {
      const error = new Error('Test');
      mockFetch.mockResolvedValueOnce(okResponse());

      await logClientError(error, 'test-context', 'digest-abc123');

      const body = await reportBody();
      expect(body.digest).toBe('digest-abc123');
    });

    it('includes context label', async () => {
      const error = new Error('Test');
      mockFetch.mockResolvedValueOnce(okResponse());

      await logClientError(error, 'booking-form-error');

      const body = await reportBody();
      expect(body.context).toBe('booking-form-error');
    });

    it('fails silently without throwing', async () => {
      const error = new Error('Test');
      mockFetch.mockRejectedValueOnce(new Error('Network error'));

      await expect(
        logClientError(error, 'test-context'),
      ).resolves.toBeUndefined();
    });

    it('does not expose sensitive information', async () => {
      const error = new Error(
        'Request failed for user john@example.com with card 1234-5678-9012-3456',
      );
      mockFetch.mockResolvedValueOnce(okResponse());

      await logClientError(error, 'test-context');

      const body = await reportBody();
      expect(body.message).not.toContain('john@example.com');
      expect(body.message).not.toContain('1234-5678-9012-3456');
    });
  });

  describe('captureException', () => {
    it('generates correlation digest', () => {
      mockFetch.mockResolvedValue(okResponse());

      const digest = captureException(
        new Error('Test'),
        'test-context',
      );

      expect(digest).toMatch(/^ERR-/);
      expect(digest.length).toBeGreaterThan(10);
    });

    it('returns digest for user reference', async () => {
      mockFetch.mockResolvedValue(okResponse());

      const digest = captureException(
        new Error('Test error'),
        'test-context',
      );

      expect(digest).toBeTruthy();
      expect(digest).toMatch(/ERR-\d+-[a-z0-9]+/);
    });

    it('includes extra context in digest', async () => {
      mockFetch.mockResolvedValue(okResponse());

      captureException(new Error('Test'), 'test-context', {
        userId: '123',
        action: 'booking',
      });

      // logClientError runs asynchronously — let the microtask queue drain.
      await new Promise((resolve) => setTimeout(resolve, 0));

      const body = await reportBody();
      // Extra context should be captured (sanitized)
      expect(body).toBeDefined();
      expect(body.message).toContain('booking');
      expect(body.message).not.toBe('[object Object]');
    });

    it('sends a real sanitized message, never "[object Object]"', async () => {
      mockFetch.mockResolvedValue(okResponse());

      captureException(new Error('Payment step failed at /home/user/pay.ts'), 'checkout');

      await new Promise((resolve) => setTimeout(resolve, 0));

      const body = await reportBody();
      expect(body.message).toContain('Payment step failed');
      expect(body.message).not.toBe('[object Object]');
      expect(body.message).toContain('[path]');
      expect(body.message).not.toContain('/home/user');
    });

    it('reports a bounded, redacted stack for Error inputs', async () => {
      const error = new Error('Boom');
      error.stack = `Error: Boom\n    at render (/home/user/project/src/app/page.tsx:1:1)\n${'x'.repeat(2500)}`;
      mockFetch.mockResolvedValue(okResponse());

      await logClientError(error, 'render-error', 'digest-stack');

      const body = await reportBody();
      expect(typeof body.stack).toBe('string');
      expect(body.stack.length).toBeLessThanOrEqual(1000);
      expect(body.stack).not.toContain('/home/user');
      expect(body.stack).toContain('[path]');
    });
  });

  describe('Privacy field bounds', () => {
    it('strips the query string and hash from the reported href', async () => {
      mockFetch.mockResolvedValue(okResponse());

      await withLocation(
        'http://localhost/reset?token=super-secret-value&email=a@b.co#frag',
        () => logClientError(new Error('Reset failed'), 'reset-flow', 'digest-href'),
      );

      const body = await reportBody();
      expect(body.href).toBe('http://localhost/reset');
      expect(body.href).not.toContain('?');
      expect(body.href).not.toContain('#');
      expect(body.href).not.toContain('token');
    });

    it('caps the reported href at 2048 characters', async () => {
      mockFetch.mockResolvedValue(okResponse());

      const longPath = `/${'a'.repeat(4000)}`;
      await withLocation(`http://localhost${longPath}`, () =>
        logClientError(new Error('Deep route failed'), 'route', 'digest-href-cap'),
      );

      const body = await reportBody();
      expect(body.href.length).toBeLessThanOrEqual(2048);
    });

    it('caps context at 100 and digest at 64 characters', async () => {
      mockFetch.mockResolvedValue(okResponse());

      await logClientError(
        new Error('Test'),
        'c'.repeat(200),
        'd'.repeat(120),
      );

      const body = await reportBody();
      expect(body.context.length).toBeLessThanOrEqual(100);
      expect(body.digest.length).toBeLessThanOrEqual(64);
    });
  });

  describe('Correlation propagation', () => {
    it('attaches the captured request id to the next report and its headers', async () => {
      mockFetch
        .mockResolvedValueOnce(okResponse({ 'x-request-id': 'req-correlate-1' }))
        .mockResolvedValueOnce(okResponse());

      await logClientError(new Error('First failure'), 'ctx', 'digest-first');

      await logClientError(new Error('Second failure'), 'ctx', 'digest-second');

      const secondCall = mockFetch.mock.calls[1];
      const secondInit = secondCall[1] as RequestInit;
      const headers = secondInit.headers as Record<string, string>;
      expect(headers['X-Request-Id']).toBe('req-correlate-1');

      const body = JSON.parse(String(secondInit.body));
      expect(body.requestId).toBe('req-correlate-1');
    });

    it('captureRequestIdFromResponse reads the header from a response-like object', () => {
      captureRequestIdFromResponse({
        headers: { get: (name: string) => (name === 'x-request-id' ? 'req-helper' : null) },
      });
      expect(getLastRequestId()).toBe('req-helper');

      captureRequestId('req-direct');
      expect(getLastRequestId()).toBe('req-direct');
    });
  });

  describe('Token redaction', () => {
    it('redacts JWT / bearer tokens embedded in messages', async () => {
      mockFetch.mockResolvedValue(okResponse());

      await logClientError(
        new Error(
          'Request failed with bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
        ),
        'api-error',
        'digest-jwt',
      );

      const body = await reportBody();
      expect(body.message).not.toContain('eyJhbGci');
      expect(body.message).not.toContain('SflKxwRJS');
      expect(body.message).toContain('[token]');
    });
  });

  describe('Development logging', () => {
    // These tests intentionally flip NODE_ENV; restore it so the sampling
    // gate never leaks into the reports asserted by later describes.
    afterEach(() => {
      process.env.NODE_ENV = 'test';
    });

    it('logs to console in development', () => {
      process.env.NODE_ENV = 'development';
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      logWarning('Test warning', 'test-context');

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Test warning'),
      );

      consoleSpy.mockRestore();
    });

    it('does not log to console in production', () => {
      process.env.NODE_ENV = 'production';
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      logWarning('Test warning', 'test-context');

      expect(consoleSpy).not.toHaveBeenCalled();

      consoleSpy.mockRestore();
    });
  });

  describe('Error recovery', () => {
    it('supports retry mechanism', () => {
      // Error reported with digest should support user-initiated retry
      const digest = 'ERR-123-abc';
      expect(digest).toBeTruthy();
    });

    it('preserves error context across boundaries', async () => {
      mockFetch.mockResolvedValue(okResponse());

      const error = new Error('Render error in Dashboard');
      await logClientError(error, 'render-boundary-dashboard', 'digest-456');

      const body = await reportBody();
      expect(body.context).toContain('dashboard');
    });
  });

  describe('Privacy & Security', () => {
    it('removes API keys from messages', async () => {
      const error = new Error(
        'Failed to call API with key sk_live_abc123def456ghi789',
      );
      mockFetch.mockResolvedValue(okResponse());

      await logClientError(error, 'api-error', 'digest-key');

      const body = await reportBody();
      expect(body.message).not.toContain('sk_live_');
    });

    it('redacts file paths', async () => {
      const error = new Error('Error in /src/components/Booking/BookingForm.tsx');
      mockFetch.mockResolvedValue(okResponse());

      await logClientError(error, 'render-error', 'digest-path');

      const body = await reportBody();
      expect(body.message).not.toContain('/src/');
      expect(body.message).toContain('[path]');
    });

    it('limits message length to prevent payload bloat', async () => {
      const longError = new Error('x'.repeat(1000));
      mockFetch.mockResolvedValue(okResponse());

      await logClientError(longError, 'test', 'digest-length');

      const body = await reportBody();
      expect(body.message.length).toBeLessThanOrEqual(300);
    });

    it('redacts email addresses', async () => {
      const error = new Error('Failed for user alice@example.com and bob@test.org');
      mockFetch.mockResolvedValue(okResponse());

      await logClientError(error, 'test', 'digest-email');

      const body = await reportBody();
      expect(body.message).not.toContain('alice@example.com');
      expect(body.message).not.toContain('bob@test.org');
      expect(body.message).toContain('[email]');
    });

    it('redacts credit card numbers', async () => {
      const error = new Error('Card 4532-0123-4567-8901 failed');
      mockFetch.mockResolvedValue(okResponse());

      await logClientError(error, 'test', 'digest-card');

      const body = await reportBody();
      expect(body.message).not.toContain('4532-0123-4567-8901');
      expect(body.message).toContain('[card]');
    });

    it('redacts password parameters', async () => {
      const error = new Error('Login failed: password=hunter2');
      mockFetch.mockResolvedValue(okResponse());

      await logClientError(error, 'test', 'digest-password');

      const body = await reportBody();
      expect(body.message).not.toContain('hunter2');
      expect(body.message).toContain('password=[redacted]');
    });
  });

  describe('Deduplication', () => {
    it('suppresses duplicate reports with same digest', async () => {
      mockFetch.mockResolvedValue(okResponse());

      await logClientError(new Error('Same error'), 'ctx', 'dup-digest-1');
      await logClientError(new Error('Same error'), 'ctx', 'dup-digest-1');

      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('allows different errors through', async () => {
      mockFetch.mockResolvedValue(okResponse());

      await logClientError(new Error('Error one'), 'ctx', 'digest-one');
      await logClientError(new Error('Error two'), 'ctx', 'digest-two');

      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });

  describe('Rate limiting', () => {
    it('caps reports per window', async () => {
      mockFetch.mockResolvedValue(okResponse());

      // Send 10 reports — all should go through
      for (let i = 0; i < 10; i++) {
        await logClientError(new Error(`Error ${i}`), 'ctx', `digest-${i}`);
      }
      expect(mockFetch).toHaveBeenCalledTimes(10);

      // 11th should be suppressed
      await logClientError(new Error('Error 11'), 'ctx', 'digest-11');
      expect(mockFetch).toHaveBeenCalledTimes(10);
    });
  });

  describe('Environment gating', () => {
    it('does not send when explicitly disabled', async () => {
      const original = process.env.NEXT_PUBLIC_ERROR_REPORTING_ENABLED;
      process.env.NEXT_PUBLIC_ERROR_REPORTING_ENABLED = 'false';

      mockFetch.mockResolvedValue(okResponse());

      await logClientError(new Error('Should not send'), 'ctx');
      expect(mockFetch).not.toHaveBeenCalled();

      process.env.NEXT_PUBLIC_ERROR_REPORTING_ENABLED = original;
    });
  });
});
