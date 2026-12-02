import { useState, useEffect, useCallback, useRef } from 'react';
import notificationsApi from '../api/notificationsApi';

/**
 * Polls the real /api/notifications/ endpoint.
 *
 * @param {object}  opts
 * @param {boolean} opts.enabled    Set false when logged out so it doesn't poll (avoids 403s).
 * @param {number}  opts.intervalMs Poll interval, default 30s.
 * @param {number}  opts.hiddenIntervalMs  A hidden tab still refreshes, at most this often (60s),
 *                                  so an alarm can ring while the tab is in the background.
 * @param {number}  opts.limit      How many rows to fetch, default 30.
 *
 * Returns: { notifications, unreadCount, loading, error, ready, refresh, markRead, markAllRead }
 * `ready` turns true once the first list has arrived.
 *
 * unreadCount comes from the server, not from counting the fetched rows —
 * the endpoint only returns the most recent `limit` notifications, so a
 * local count would stop rising once the user had more unread than that.
 */
export function useNotifications({ enabled = true, intervalMs = 30000, hiddenIntervalMs = 60000, limit = 30 } = {}) {
  const [notifications, setNotifications] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [ready, setReady] = useState(false);
  const mounted = useRef(true);
  const lastRun = useRef(0);

  const refresh = useCallback(async () => {
    lastRun.current = Date.now();
    try {
      const data = await notificationsApi.list({ limit });
      if (!mounted.current) return;
      setNotifications(Array.isArray(data?.results) ? data.results : []);
      setUnreadCount(Number(data?.unread_count) || 0);
      setError(null);
      setReady(true);
    } catch (err) {
      if (mounted.current) setError(err.message);
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [limit]);

  useEffect(() => {
    mounted.current = true;

    if (!enabled) {
      setNotifications([]);
      setUnreadCount(0);
      setError(null);
      return () => { mounted.current = false; };
    }

    setLoading(true);
    refresh();

    // Half a tick of slack: Chrome lines hidden timers up to whole minutes, so
    // a tick can land just under 60 s and would otherwise wait another minute
    const hiddenWait = hiddenIntervalMs - intervalMs / 2;
    const timer = setInterval(() => {
      // A backgrounded tab polls less often (the alarm still has to ring);
      // the next visible moment catches up at once.
      if (document.visibilityState === 'hidden' && Date.now() - lastRun.current < hiddenWait) return;
      refresh();
    }, intervalMs);

    // Catch up immediately when the user comes back to the tab
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      mounted.current = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [enabled, intervalMs, hiddenIntervalMs, refresh]);

  // Optimistic update, corrected by a re-fetch if the request fails.
  const markRead = useCallback(async (id) => {
    const now = new Date().toISOString();
    let wasUnread = false;

    setNotifications((prev) =>
      prev.map((n) => {
        if (n.id !== id) return n;
        if (!n.is_read) wasUnread = true;
        return { ...n, is_read: true, read_at: now };
      })
    );
    if (wasUnread) setUnreadCount((c) => Math.max(0, c - 1));

    try {
      await notificationsApi.markRead(id);
    } catch (err) {
      setError(err.message);
      refresh();
    }
  }, [refresh]);

  const markAllRead = useCallback(async () => {
    const now = new Date().toISOString();
    setNotifications((prev) =>
      prev.map((n) => (n.is_read ? n : { ...n, is_read: true, read_at: now }))
    );
    setUnreadCount(0);

    try {
      await notificationsApi.markAllRead();
    } catch (err) {
      setError(err.message);
      refresh();
    }
  }, [refresh]);

  return { notifications, unreadCount, loading, error, ready, refresh, markRead, markAllRead };
}

export default useNotifications;