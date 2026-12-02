// Who rings: pure rules that turn notifications, resident alerts and ended
// zones into alarm events. No timers or storage here; the provider owns those.

import { SEVERITY_LABEL } from '../utils/severity';
import { alertKey, placesText } from '../utils/hazardAlerts';

// After a page load, only events this recent ring (the device clock may be wrong)
export const FRESH_MS = 30 * 60 * 1000;

const within = (iso, now) => now - Date.parse(iso) <= FRESH_MS;
const alertWord = (sound) => (SEVERITY_LABEL[sound] || sound).toUpperCase();

export function matchesPicks(alert, picks) {
  if (!picks) return true;
  const { barangayIds = [], allCity = false, hazardTypeIds = [] } = picks;
  if (barangayIds.length === 0 && !allCity) return true;
  // A zone with no known barangay reaches everyone, as "Talisay City" does
  if (!alert.barangayIds || alert.barangayIds.length === 0) return true;
  const placeOk = allCity || alert.barangayIds.some((id) => barangayIds.includes(id));
  const typeOk = hazardTypeIds.length === 0 || hazardTypeIds.includes(alert.hazardTypeId);
  return placeOk && typeOk;
}

// An unread alert for a hazard that has since ended doesn't ring (its all clear
// does). No `active` at all (an older server) counts as live, so a deploy-order
// mismatch never silences an alert.
const stillLive = (alarm) => alarm.sound === 'clear' || alarm.active !== false;

export function staffRingEvents(notifications = [], { now, hasRung, firstLoad }) {
  return notifications
    .filter((n) => n.alarm && !n.is_read && stillLive(n.alarm) && !hasRung(n.alarm.key)
      && (!firstLoad || within(n.sent_at, now)))
    .map((n) => {
      const { sound, key, type } = n.alarm;
      const headline = sound === 'clear'
        ? ((n.content || '').startsWith('WITHDRAWN') ? 'WITHDRAWN' : 'ALL CLEAR')
        : `${alertWord(sound)} ${type || 'Hazard'} alert`;
      return { key, sound, headline, detail: n.content, link: n.link };
    });
}

export function residentRingEvents(alerts = [], { now, seenKeys = [], picks, hasRung, firstLoad }) {
  const seen = new Set(seenKeys);
  return alerts
    .filter((a) => matchesPicks(a, picks) && !seen.has(alertKey(a)) && !hasRung(alertKey(a))
      && (!firstLoad || within(a.alertedAt || a.activatedAt, now)))
    .map((a) => ({
      key: alertKey(a),
      sound: a.severity,
      headline: `${alertWord(a.severity)} ${a.type} alert`,
      detail: `In ${placesText(a.barangays)}.`,
      link: `/map?zone=${a.id}`,
    }));
}

// The 30-minute window applies only to the first data a page session loads.
// Later, a zone that was showing and has ended chimes whatever the device
// clock says (the showing ids and the rang list already stop repeats).
export function endedRingEvents(ended = [], { now, showingIds = [], picks, hasRung, firstLoad = true }) {
  return ended
    .filter((e) => showingIds.includes(e.id)
      && matchesPicks({ barangayIds: e.barangay_ids, hazardTypeId: e.hazard_type_id }, picks)
      && !hasRung(`${e.id}:clear`)
      && (!firstLoad || within(e.ended_at, now)))
    .map((e) => {
      const places = placesText(e.barangay_names);
      const withdrawn = e.outcome === 'withdrawn';
      return {
        key: `${e.id}:clear`,
        sound: 'clear',
        headline: withdrawn ? 'WITHDRAWN' : 'ALL CLEAR',
        detail: withdrawn
          ? `The ${e.type} alert for ${places} was published in error and withdrawn.`
          : `${e.type} in ${places} has been resolved.`,
        link: `/map?zone=${e.id}`,
      };
    });
}

// A tapped push opens the site with ?alarm_seen=<its alarm key>: seen on the
// lock screen, so it must not ring again in the page it opens
export const ALARM_SEEN_PARAM = 'alarm_seen';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ALARM_KEY = new RegExp(`^(?:${UUID}:(?:Red|Orange|Green|clear)|test:${UUID})$`);

// The key in a query string, or null when it is missing or doesn't look like a key
export function seenAlarmKey(search) {
  try {
    const value = new URLSearchParams(search || '').get(ALARM_SEEN_PARAM);
    return value && ALARM_KEY.test(value) ? value : null;
  } catch {
    return null;
  }
}

// The service worker posts { alarm, title, body, url } to open pages
export const pushRingEvent = ({ alarm, title, body, url }) => (
  { key: alarm.key, sound: alarm.sound, headline: title, detail: body, link: url });
