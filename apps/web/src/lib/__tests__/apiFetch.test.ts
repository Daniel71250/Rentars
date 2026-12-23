/**
 * apiFetch tests (#1200).
 *
 * Asserts request-id capture from the x-request-id response header and that
 * status, body, and the Response identity pass through untouched.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { apiFetch } from '../apiFetch';
import { getLastRequestId, resetForTesting } from '../errorLogger';

const mockFetch = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', mockFetch);
  resetForTesting();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function makeResponse(headers: Record<string, string | null>, body: unknown) {
  return {
    status: 207,
    ok: true,
    headers: {
      get: (name: string) =>
        Object.prototype.hasOwnProperty.call(headers, name.toLowerCase())
          ? headers[name.toLowerCase()]
          : null,
    },
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

describe('apiFetch', () => {
  it('returns the same response object the global fetch resolved with', async () => {
    const response = makeResponse({}, { data: [] });
    mockFetch.mockResolvedValueOnce(response);

    const result = await apiFetch('/api/v1/properties/search');

    expect(result).toBe(response);
    expect(mockFetch).toHaveBeenCalledWith('/api/v1/properties/search', undefined);
  });

  it('captures the x-request-id response header', async () => {
    mockFetch.mockResolvedValueOnce(
      makeResponse({ 'x-request-id': 'req-api-fetch-1' }, { data: [] }),
    );

    await apiFetch('/api/v1/bookings', { method: 'POST' });

    expect(getLastRequestId()).toBe('req-api-fetch-1');
    expect(mockFetch).toHaveBeenCalledWith('/api/v1/bookings', { method: 'POST' });
  });

  it('leaves the stored request id untouched when no header is present', async () => {
    mockFetch.mockResolvedValueOnce(makeResponse({}, { data: [] }));

    await apiFetch('/api/v1/properties');

    expect(getLastRequestId()).toBeUndefined();
  });

  it('passes status and body through unchanged', async () => {
    const body = { data: { id: 'booking-1' } };
    mockFetch.mockResolvedValueOnce(makeResponse({ 'x-request-id': 'req-2' }, body));

    const res = await apiFetch('/api/v1/bookings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    expect(res.status).toBe(207);
    await expect(res.json()).resolves.toEqual(body);
  });

  it('never throws from the correlation-capture path', async () => {
    const response = {
      status: 200,
      headers: {
        get: () => {
          throw new Error('header access failed');
        },
      },
    } as unknown as Response;
    mockFetch.mockResolvedValueOnce(response);

    await expect(apiFetch('/api/v1/properties')).resolves.toBe(response);
  });

  it('propagates fetch rejections to the caller', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('network down'));

    await expect(apiFetch('/api/v1/properties')).rejects.toThrow('network down');
  });
});
