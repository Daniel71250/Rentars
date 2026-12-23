'use client';

import { useCallback, useEffect, useState } from 'react';

export interface PushSubscriptionData {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export type PushPermissionState = 'granted' | 'denied' | 'default' | 'unsupported';

export interface UsePushNotificationsReturn {
  isSupported: boolean;
  isSubscribed: boolean;
  isLoading: boolean;
  error: string | null;
  permission: PushPermissionState;
  subscribe: () => Promise<boolean>;
  unsubscribe: () => Promise<boolean>;
}

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';
const PUSH_URL = `${API_URL}/api/v1/push`;
const UNSUPPORTED_MESSAGE =
  'Push notifications are not supported in this browser. Email notifications remain available.';
const DENIED_MESSAGE =
  'Push notifications are blocked. Allow them in your browser settings, then try again.';

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const token = typeof window === 'undefined' ? null : localStorage.getItem('token');
  return token ? { Authorization: `Bearer ${token}`, ...extra } : extra;
}

function serializeSubscription(subscription: PushSubscription): PushSubscriptionData | null {
  const json = subscription.toJSON();
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (!subscription.endpoint || !p256dh || !auth) return null;
  return { endpoint: subscription.endpoint, keys: { p256dh, auth } };
}

async function postSubscription(
  path: 'subscribe' | 'renew',
  subscription: PushSubscriptionData,
): Promise<void> {
  const response = await fetch(`${PUSH_URL}/${path}`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ subscription }),
    credentials: 'include',
  });
  if (!response.ok) {
    throw new Error(`Could not sync push subscription (${response.status})`);
  }
}

export function usePushNotifications(): UsePushNotificationsReturn {
  const [isSupported, setIsSupported] = useState(false);
  const [isSubscribed, setIsSubscribed] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [permission, setPermission] = useState<PushPermissionState>('unsupported');

  useEffect(() => {
    let cancelled = false;
    const supported =
      typeof window !== 'undefined' &&
      'Notification' in window &&
      'serviceWorker' in navigator &&
      'PushManager' in window;

    if (!supported) {
      setIsSupported(false);
      setPermission('unsupported');
      return;
    }

    setIsSupported(true);
    setPermission(Notification.permission);

    void navigator.serviceWorker.ready
      .then(async (registration) => {
        const subscription = await registration.pushManager.getSubscription();
        if (cancelled) return;

        if (subscription && Notification.permission !== 'granted') {
          const response = await fetch(`${PUSH_URL}/unsubscribe`, {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ endpoint: subscription.endpoint }),
            credentials: 'include',
          });
          if (!response.ok && response.status !== 404) {
            throw new Error(`Could not remove inactive push subscription (${response.status})`);
          }
          await subscription.unsubscribe();
        }

        setIsSubscribed(Boolean(subscription) && Notification.permission === 'granted');

        if (subscription && Notification.permission === 'granted') {
          const serialized = serializeSubscription(subscription);
          if (serialized) await postSubscription('renew', serialized);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Could not load push subscription');
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const subscribe = useCallback(async (): Promise<boolean> => {
    if (!isSupported) {
      setError(UNSUPPORTED_MESSAGE);
      return false;
    }

    setIsLoading(true);
    setError(null);
    try {
      // Permission is requested only as a result of the user's enable action.
      const requestedPermission = await Notification.requestPermission();
      setPermission(requestedPermission);
      if (requestedPermission !== 'granted') {
        if (requestedPermission === 'denied') {
          const registration = await navigator.serviceWorker.ready;
          const existing = await registration.pushManager.getSubscription();
          if (existing) {
            const response = await fetch(`${PUSH_URL}/unsubscribe`, {
              method: 'POST',
              headers: authHeaders({ 'Content-Type': 'application/json' }),
              body: JSON.stringify({ endpoint: existing.endpoint }),
              credentials: 'include',
            });
            if (!response.ok && response.status !== 404) {
              throw new Error(`Could not remove blocked push subscription (${response.status})`);
            }
            await existing.unsubscribe();
          }
          setIsSubscribed(false);
        }
        throw new Error(requestedPermission === 'denied'
          ? DENIED_MESSAGE
          : 'Notification permission was not granted');
      }

      const vapidPublicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
      if (!vapidPublicKey) throw new Error('Push notifications are not configured');

      const registration = await navigator.serviceWorker.ready;
      let subscription = await registration.pushManager.getSubscription();
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
        });
      }

      const serialized = serializeSubscription(subscription);
      if (!serialized) throw new Error('The browser returned an incomplete push subscription');
      await postSubscription('subscribe', serialized);
      setIsSubscribed(true);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to enable push notifications';
      setError(message);
      return false;
    } finally {
      setIsLoading(false);
    }
  }, [isSupported]);

  const unsubscribe = useCallback(async (): Promise<boolean> => {
    if (!isSupported) {
      setError(UNSUPPORTED_MESSAGE);
      return false;
    }

    setIsLoading(true);
    setError(null);
    try {
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      const response = subscription
        ? await fetch(`${PUSH_URL}/unsubscribe`, {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ endpoint: subscription.endpoint }),
            credentials: 'include',
          })
        : await fetch(`${PUSH_URL}/detach`, {
            method: 'POST',
            headers: authHeaders(),
            credentials: 'include',
          });

      if (!response.ok && response.status !== 404) {
        throw new Error(`Could not revoke push subscription (${response.status})`);
      }
      if (subscription) {
        const revoked = await subscription.unsubscribe();
        if (!revoked) throw new Error('The browser could not revoke the push subscription');
      }
      setIsSubscribed(false);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to disable push notifications';
      setError(message);
      return false;
    } finally {
      setIsLoading(false);
    }
  }, [isSupported]);

  useEffect(() => {
    const handleSubscriptionChange = (event: MessageEvent) => {
      if (event.data?.type !== 'PUSH_SUBSCRIPTION_CHANGED') return;
      void (async () => {
        try {
          const oldEndpoint = event.data.oldEndpoint;
          if (typeof oldEndpoint === 'string') {
            const response = await fetch(`${PUSH_URL}/unsubscribe`, {
              method: 'POST',
              headers: authHeaders({ 'Content-Type': 'application/json' }),
              body: JSON.stringify({ endpoint: oldEndpoint }),
              credentials: 'include',
            });
            if (!response.ok && response.status !== 404) {
              throw new Error(`Could not remove expired push subscription (${response.status})`);
            }
          }
          const subscription = event.data.subscription as PushSubscriptionData | undefined;
          if (subscription?.endpoint && subscription.keys?.p256dh && subscription.keys?.auth) {
            await postSubscription('renew', subscription);
            setIsSubscribed(true);
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Could not renew push subscription');
        }
      })();
    };

    navigator.serviceWorker?.addEventListener('message', handleSubscriptionChange);
    return () => navigator.serviceWorker?.removeEventListener('message', handleSubscriptionChange);
  }, []);

  return { isSupported, isSubscribed, isLoading, error, permission, subscribe, unsubscribe };
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}
