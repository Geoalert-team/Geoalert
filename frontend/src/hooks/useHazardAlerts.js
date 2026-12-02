import { useState, useEffect, useCallback, useRef } from 'react';
import { hazardsApi } from '../api/hazardsApi';
import { activeAlerts } from '../utils/hazardAlerts';

/**
 * The hazard alerts a resident sees: every Active zone on the public map,
 * from the map's own feed (GET /api/hazards/). No login, so it works for
 * anyone.
 *
 * Polls like useNotifications: every 30s while the tab is visible, and once
 * when the tab comes back. The request is a background one with the map's
 * ETag, so an unchanged map costs the server nothing.
 *
 * A hidden tab still refreshes, at most every hiddenIntervalMs, so the alarm
 * can ring from the background.
 *
 * onData(alerts) is called synchronously inside refresh, before the alerts
 * are set, whenever new data arrives. It may return a promise; one that
 * resolves to true asks for another call at the next poll even if the map's
 * tag is unchanged (an all-clear check that failed and must be retried).
 *
 * Returns alerts (worst first), or null until the first load succeeds, so a
 * failed request is never mistaken for "no alerts".
 */
export function useHazardAlerts({ enabled = true, intervalMs = 30000, hiddenIntervalMs = 60000, onData } = {}) {
  const [alerts, setAlerts] = useState(null);
  const tag = useRef(null);
  const mounted = useRef(true);
  const lastRun = useRef(0);
  const onDataRef = useRef(onData);
  onDataRef.current = onData;
  const latest = useRef(null);
  const retry = useRef(false);

  // A failing callback must never break the poll
  const give = useCallback((list) => {
    retry.current = false;
    if (!onDataRef.current) return;
    try {
      Promise.resolve(onDataRef.current(list))
        .then((again) => { retry.current = again === true; })
        .catch(() => {});
    } catch {
      // ignore
    }
  }, []);

  const refresh = useCallback(async () => {
    lastRun.current = Date.now();
    try {
      const { data, etag } = await hazardsApi.listTagged();
      if (!mounted.current) return;
      if (etag && etag === tag.current) {
        if (retry.current && latest.current) give(latest.current);
        return;
      }
      tag.current = etag;
      const list = activeAlerts(data);
      latest.current = list;
      give(list);
      setAlerts(list);
    } catch {
      // A failed refresh keeps the alerts already shown
    }
  }, [give]);

  useEffect(() => {
    mounted.current = true;
    if (!enabled) return () => { mounted.current = false; };

    refresh();
    // Half a tick of slack: Chrome lines hidden timers up to whole minutes, so
    // a tick can land just under 60 s and would otherwise wait another minute
    const hiddenWait = hiddenIntervalMs - intervalMs / 2;
    const timer = setInterval(() => {
      if (document.visibilityState === 'hidden' && Date.now() - lastRun.current < hiddenWait) return;
      refresh();
    }, intervalMs);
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

  return alerts;
}
