'use client';

import { useCallback, useEffect, useState } from 'react';
import { usePushNotifications } from './usePushNotifications';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';
const PREFS_URL = `${API_URL}/api/v1/notifications/preferences`;

export interface NotificationPreferences {
  email_notifications: boolean;
  push_notifications: boolean;
  notification_types: Record<string, boolean>;
}

const DEFAULT_PREFS: NotificationPreferences = {
  email_notifications: true,
  push_notifications: false,
  notification_types: {},
};

function getToken() {
  return typeof window !== 'undefined' ? localStorage.getItem('token') : null;
}

function authHeaders(extra: Record<string, string> = {}) {
  const token = getToken();
  return token ? { Authorization: `Bearer ${token}`, ...extra } : extra;
}

export function useNotificationPreferences() {
  const [preferences, setPreferences] = useState<NotificationPreferences>(DEFAULT_PREFS);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const push = usePushNotifications();

  const fetchPreferences = useCallback(async () => {
    const token = getToken();
    if (!token) {
      setIsLoading(false);
      return;
    }

    try {
      const res = await fetch(PREFS_URL, { headers: authHeaders() });
      if (res.ok) {
        const data = await res.json();
        setPreferences(data);
      } else {
        setError(`Could not load notification preferences (${res.status})`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load notification preferences');
    }
    setIsLoading(false);
  }, []);

  useEffect(() => {
    fetchPreferences();
  }, [fetchPreferences]);

  const updatePreferences = useCallback(
    async (updates: Partial<NotificationPreferences>): Promise<boolean> => {
      try {
        const res = await fetch(PREFS_URL, {
          method: 'PATCH',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(updates),
        });
        if (res.ok) {
          const updated = await res.json();
          setPreferences(updated);
          setError(null);
          return true;
        }
        setError(`Could not save notification preferences (${res.status})`);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not save notification preferences');
      }
      return false;
    },
    []
  );

  const subscribeToPush = useCallback(async (): Promise<boolean> => {
    const subscribed = await push.subscribe();
    if (!subscribed) return false;
    const saved = await updatePreferences({ push_notifications: true });
    if (!saved) await push.unsubscribe();
    return saved;
  }, [push.subscribe, push.unsubscribe, updatePreferences]);

  const unsubscribeFromPush = useCallback(async (): Promise<boolean> => {
    const unsubscribed = await push.unsubscribe();
    if (!unsubscribed) return false;
    return updatePreferences({ push_notifications: false });
  }, [push.unsubscribe, updatePreferences]);

  return {
    preferences,
    isLoading,
    error,
    isPushSupported: push.isSupported,
    pushSubscribed: push.isSubscribed,
    pushPermission: push.permission,
    pushLoading: push.isLoading,
    pushError: push.error,
    updatePreferences,
    subscribeToPush,
    unsubscribeFromPush,
  };
}
