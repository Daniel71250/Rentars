'use client';

import { createClient } from '@supabase/supabase-js';
import { useCallback, useEffect, useRef, useState } from 'react';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';
const API_BASE = `${API_URL}/api/v1/notifications`;

export type NotificationCategory =
  | 'booking'
  | 'payment'
  | 'account'
  | 'review'
  | 'dispute'
  | 'message'
  | 'moderation'
  | 'social'
  | 'system';

export interface AppNotification {
  id: string;
  user_id: string;
  type: string;
  category?: NotificationCategory;
  data: Record<string, unknown>;
  read: boolean;
  created_at: string;
}

interface NotificationFilters {
  category?: NotificationCategory;
  unreadOnly?: boolean;
}

function getToken() {
  return typeof window !== 'undefined' ? localStorage.getItem('token') : null;
}

function publishUnreadCount(count: number, setCount: (value: number) => void) {
  setCount(count);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('rentars:notification-unread-count', { detail: count }));
  }
}

export function useNotifications(
  userId?: string,
  pageSize = 20,
  filters: NotificationFilters = {},
) {
  const { category, unreadOnly = false } = filters;
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const requestId = useRef(0);
  const loadMoreInFlight = useRef(false);

  useEffect(() => {
    const handleUnreadCount = (event: Event) => {
      if (event instanceof CustomEvent && typeof event.detail === 'number') {
        setUnreadCount(event.detail);
      }
    };
    window.addEventListener('rentars:notification-unread-count', handleUnreadCount);
    return () => window.removeEventListener('rentars:notification-unread-count', handleUnreadCount);
  }, []);

  const refreshUnreadCount = useCallback(async () => {
    const token = getToken();
    if (!token) {
      publishUnreadCount(0, setUnreadCount);
      return;
    }

    const response = await fetch(`${API_BASE}/unread-count`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      throw new Error(`Could not refresh unread notifications (HTTP ${response.status})`);
    }
    const body = (await response.json()) as { unread_count?: number; unread?: number };
    const count = body.unread_count ?? body.unread;
    if (typeof count !== 'number' || !Number.isFinite(count)) {
      throw new Error('The server returned an invalid unread notification count');
    }
    publishUnreadCount(count, setUnreadCount);
  }, []);

  const fetchPage = useCallback(
    async (cursor: string | null, isFirst: boolean) => {
      const currentRequestId = isFirst ? ++requestId.current : requestId.current;
      const token = getToken();
      if (!token) {
        if (isFirst) {
          setNotifications([]);
          publishUnreadCount(0, setUnreadCount);
          setHasMore(false);
          setNextCursor(null);
          setIsLoading(false);
        }
        return;
      }

      if (isFirst) {
        setIsLoading(true);
        setError(null);
        setNotifications([]);
        setNextCursor(null);
        setHasMore(false);
      } else {
        setIsLoadingMore(true);
      }

      try {
        const params = new URLSearchParams({ limit: String(pageSize) });
        if (cursor) params.set('cursor', cursor);
        if (category) params.set('category', category);
        if (unreadOnly) params.set('unread', 'true');

        const response = await fetch(`${API_BASE}/cursor?${params.toString()}`, {
          headers: { Authorization: `Bearer ${token}` },
        });

        if (currentRequestId !== requestId.current || getToken() !== token) return;
        if (!response.ok) {
          throw new Error(`Could not load notifications (HTTP ${response.status})`);
        }

        const body = (await response.json()) as {
          data?: AppNotification[];
          nextCursor?: string | null;
          unread_count?: number;
        };
        if (!Array.isArray(body.data) || !(body.nextCursor === null || typeof body.nextCursor === 'string')) {
          throw new Error('The server returned an invalid notifications page');
        }

        if (isFirst) {
          setNotifications(body.data);
        } else {
          setNotifications((previous) => {
            const existingIds = new Set(previous.map((notification) => notification.id));
            return [
              ...previous,
              ...body.data!.filter((notification) => !existingIds.has(notification.id)),
            ];
          });
        }
        if (typeof body.unread_count === 'number') {
          publishUnreadCount(body.unread_count, setUnreadCount);
        }
        setNextCursor(body.nextCursor);
        setHasMore(body.nextCursor !== null);
      } catch (fetchError) {
        if (currentRequestId === requestId.current) {
          setError(fetchError instanceof Error ? fetchError.message : 'Could not load notifications');
        }
      } finally {
        if (currentRequestId === requestId.current) {
          if (isFirst) setIsLoading(false);
          else setIsLoadingMore(false);
        }
      }
    },
    [category, pageSize, unreadOnly],
  );

  useEffect(() => {
    void fetchPage(null, true);
  }, [fetchPage]);

  const refetch = useCallback(async () => {
    await fetchPage(null, true);
  }, [fetchPage]);

  const loadMore = useCallback(() => {
    if (!hasMore || isLoading || isLoadingMore || loadMoreInFlight.current) return;
    loadMoreInFlight.current = true;
    void fetchPage(nextCursor, false).finally(() => {
      loadMoreInFlight.current = false;
    });
  }, [fetchPage, hasMore, isLoading, isLoadingMore, nextCursor]);

  const markRead = useCallback(
    async (id: string) => {
      const token = getToken();
      if (!token) return;
      setActionError(null);
      try {
        const response = await fetch(`${API_BASE}/${id}/read`, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!response.ok) throw new Error(`Could not mark notification as read (HTTP ${response.status})`);
        setNotifications((previous) =>
          previous.map((notification) =>
            notification.id === id ? { ...notification, read: true } : notification,
          ),
        );
        await refreshUnreadCount();
      } catch (actionErrorValue) {
        setActionError(
          actionErrorValue instanceof Error
            ? actionErrorValue.message
            : 'Could not mark notification as read',
        );
      }
    },
    [refreshUnreadCount],
  );

  const markNotificationsRead = useCallback(
    async (ids: string[]) => {
      const token = getToken();
      if (!token || ids.length === 0) return false;
      setActionError(null);
      try {
        const response = await fetch(`${API_BASE}/bulk-read`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ notificationIds: ids }),
        });
        if (!response.ok) throw new Error(`Could not mark selected notifications as read (HTTP ${response.status})`);
        const body = (await response.json()) as { unread_count?: number };
        const updatedIds = new Set(ids);
        setNotifications((previous) =>
          previous.map((notification) =>
            updatedIds.has(notification.id) ? { ...notification, read: true } : notification,
          ),
        );
        if (typeof body.unread_count === 'number') {
          publishUnreadCount(body.unread_count, setUnreadCount);
        }
        else await refreshUnreadCount();
        return true;
      } catch (actionErrorValue) {
        setActionError(
          actionErrorValue instanceof Error
            ? actionErrorValue.message
            : 'Could not mark selected notifications as read',
        );
        return false;
      }
    },
    [refreshUnreadCount],
  );

  const markAllRead = useCallback(async () => {
    const token = getToken();
    if (!token) return;
    setActionError(null);
    try {
      const response = await fetch(`${API_BASE}/read-all`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error(`Could not mark notifications as read (HTTP ${response.status})`);
      await refetch();
    } catch (actionErrorValue) {
      setActionError(
        actionErrorValue instanceof Error
          ? actionErrorValue.message
          : 'Could not mark notifications as read',
      );
    }
  }, [refetch]);

  const removeNotification = useCallback(
    async (id: string) => {
      const token = getToken();
      if (!token) return;
      setActionError(null);
      try {
        const response = await fetch(`${API_BASE}/${id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!response.ok) throw new Error(`Could not remove notification (HTTP ${response.status})`);
        setNotifications((previous) => previous.filter((notification) => notification.id !== id));
        await refreshUnreadCount();
      } catch (actionErrorValue) {
        setActionError(
          actionErrorValue instanceof Error
            ? actionErrorValue.message
            : 'Could not remove notification',
        );
      }
    },
    [refreshUnreadCount],
  );

  const removeNotifications = useCallback(
    async (ids: string[]) => {
      const token = getToken();
      if (!token || ids.length === 0) return false;
      setActionError(null);
      try {
        const response = await fetch(`${API_BASE}/bulk-delete`, {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ notificationIds: ids }),
        });
        if (!response.ok) throw new Error(`Could not remove selected notifications (HTTP ${response.status})`);
        await refetch();
        return true;
      } catch (actionErrorValue) {
        setActionError(
          actionErrorValue instanceof Error
            ? actionErrorValue.message
            : 'Could not remove selected notifications',
        );
        return false;
      }
    },
    [refetch],
  );

  useEffect(() => {
    if (!userId) return;

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!supabaseUrl || !supabaseKey) return;

    const client = createClient(supabaseUrl, supabaseKey);
    const channel = client
      .channel('notifications')
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'notifications',
          filter: `user_id=eq.${userId}`,
        },
        (payload) => {
          const incoming = payload.new as AppNotification;
          if (category && incoming.category !== category) return;
          if (unreadOnly && incoming.read) return;
          setNotifications((previous) =>
            previous.some((notification) => notification.id === incoming.id)
              ? previous
              : [incoming, ...previous],
          );
          void refreshUnreadCount().catch((countError: unknown) => {
            setActionError(
              countError instanceof Error ? countError.message : 'Could not refresh unread count',
            );
          });
        },
      )
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'notifications',
          filter: `user_id=eq.${userId}`,
        },
        (payload) => {
          const updated = payload.new as AppNotification;
          const matchesFilter =
            (!category || updated.category === category) && (!unreadOnly || !updated.read);
          setNotifications((previous) => {
            if (!matchesFilter) {
              return previous.filter((notification) => notification.id !== updated.id);
            }
            return previous.map((notification) =>
              notification.id === updated.id ? updated : notification,
            );
          });
          void refreshUnreadCount().catch((countError: unknown) => {
            setActionError(
              countError instanceof Error ? countError.message : 'Could not refresh unread count',
            );
          });
        },
      )
      .on(
        'postgres_changes',
        {
          event: 'DELETE',
          schema: 'public',
          table: 'notifications',
          filter: `user_id=eq.${userId}`,
        },
        (payload) => {
          const deleted = payload.old as AppNotification;
          setNotifications((previous) =>
            previous.filter((notification) => notification.id !== deleted.id),
          );
          void refreshUnreadCount().catch((countError: unknown) => {
            setActionError(
              countError instanceof Error ? countError.message : 'Could not refresh unread count',
            );
          });
        },
      )
      .subscribe();

    return () => {
      void client.removeChannel(channel);
    };
  }, [category, refreshUnreadCount, unreadOnly, userId]);

  return {
    notifications,
    isLoading,
    isLoadingMore,
    hasMore,
    unreadCount,
    error,
    actionError,
    markRead,
    markNotificationsRead,
    markAllRead,
    removeNotification,
    removeNotifications,
    loadMore,
    refetch,
  };
}
