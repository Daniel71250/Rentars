import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { usePushNotifications } from '../usePushNotifications';

const mockGetSubscription = vi.fn();
const mockSubscribe = vi.fn();
const mockAddEventListener = vi.fn();
const mockRemoveEventListener = vi.fn();
const mockRequestPermission = vi.fn();
const mockSubscription = {
  endpoint: 'https://push.example.test/subscription/1',
  toJSON: () => ({
    endpoint: 'https://push.example.test/subscription/1',
    keys: { p256dh: 'public-key', auth: 'auth-key' },
  }),
  unsubscribe: vi.fn().mockResolvedValue(true),
};
const mockRegistration = {
  pushManager: {
    getSubscription: mockGetSubscription,
    subscribe: mockSubscribe,
  },
};

describe('usePushNotifications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.setItem('token', 'test-token');
    process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY = 'B';
    mockGetSubscription.mockResolvedValue(null);
    mockSubscribe.mockResolvedValue(mockSubscription);
    mockRequestPermission.mockResolvedValue('granted');
    Object.defineProperty(window, 'Notification', {
      configurable: true,
      value: { permission: 'default', requestPermission: mockRequestPermission },
    });
    Object.defineProperty(window, 'PushManager', { configurable: true, value: class {} });
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        ready: Promise.resolve(mockRegistration),
        addEventListener: mockAddEventListener,
        removeEventListener: mockRemoveEventListener,
      },
    });
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
  });

  it('does not request permission until the user enables push', async () => {
    const { result } = renderHook(() => usePushNotifications());
    await waitFor(() => expect(result.current.isSupported).toBe(true));

    expect(mockRequestPermission).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.subscribe();
    });

    expect(mockRequestPermission).toHaveBeenCalledOnce();
    expect(result.current.isSubscribed).toBe(true);
  });

  it('does not create a subscription when permission is denied', async () => {
    mockRequestPermission.mockResolvedValueOnce('denied');
    const { result } = renderHook(() => usePushNotifications());
    await waitFor(() => expect(result.current.isSupported).toBe(true));

    await act(async () => {
      await result.current.subscribe();
    });

    expect(result.current.permission).toBe('denied');
    expect(result.current.error).toContain('blocked');
    expect(mockSubscribe).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('reuses an existing subscription rather than creating a duplicate', async () => {
    mockGetSubscription.mockResolvedValue(mockSubscription);
    Object.defineProperty(window, 'Notification', {
      configurable: true,
      value: { permission: 'granted', requestPermission: mockRequestPermission },
    });
    const { result } = renderHook(() => usePushNotifications());
    await waitFor(() => expect(result.current.isSubscribed).toBe(true));

    await act(async () => {
      await result.current.subscribe();
    });

    expect(mockSubscribe).not.toHaveBeenCalled();
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/push/subscribe'),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test-token' }),
      }),
    );
  });

  it('clears stale server registrations when no browser subscription remains', async () => {
    const { result } = renderHook(() => usePushNotifications());
    await waitFor(() => expect(result.current.isSupported).toBe(true));

    await act(async () => {
      await result.current.unsubscribe();
    });

    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/push/detach'),
      expect.objectContaining({ method: 'POST' }),
    );
    expect(result.current.isSubscribed).toBe(false);
  });

  it('reports unsupported browsers without requesting permission', async () => {
    Object.defineProperty(window, 'PushManager', { configurable: true, value: undefined });
    const { result } = renderHook(() => usePushNotifications());

    await waitFor(() => expect(result.current.permission).toBe('unsupported'));
    await act(async () => {
      await result.current.subscribe();
    });

    expect(result.current.isSupported).toBe(false);
    expect(result.current.error).toContain('not supported');
    expect(mockRequestPermission).not.toHaveBeenCalled();
  });
});
