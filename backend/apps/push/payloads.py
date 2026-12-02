"""
What a push message says. The browser's service worker reads exactly these
keys: title, body, url, tag, severity, alarm, require_interaction, renotify.

A payload goes through a push service, so it carries only what a lock screen
may show: the type, the severity and the places. Never a reason, a name or a
key.
"""
from apps.notifications.models import alarm_key

SHOWN_PLACES = 3
CITY = 'Talisay City'


def places(barangays):
    """At most three names, then ' and N more'. No known barangay is the whole city."""
    names = [b.name for b in barangays]
    if not names:
        return CITY
    text = ', '.join(names[:SHOWN_PLACES])
    if len(names) > SHOWN_PLACES:
        text += f' and {len(names) - SHOWN_PLACES} more'
    return text


def _common(zone, barangays):
    return {
        'url': f'/map?zone={zone.id}',
        'tag': f'geoalert-{zone.id}',
        'severity': zone.severity,
    }


def alert_payload(zone, barangays, raised=False):
    from apps.hazards.alerts import SEVERITY_LABEL, type_name
    sev = zone.severity
    return {
        'title': f'{SEVERITY_LABEL[sev].upper()} {type_name(zone)} alert',
        'body': f'{places(barangays)}. Tap to see the hazard zone and what to do.',
        **_common(zone, barangays),
        'alarm': {'sound': sev, 'key': alarm_key(zone.id, sev)},
        'require_interaction': sev == 'Red',
        'renotify': raised,
    }


def clear_payload(zone, barangays, outcome, by):
    """outcome is 'resolved' or 'withdrawn'. A withdrawal never carries its reason."""
    from apps.hazards.alerts import type_name
    where = places(barangays)
    if outcome == 'resolved':
        title, body = f'ALL CLEAR: {type_name(zone)} in {where}', f'Resolved by {by}.'
    else:
        title, body = f'WITHDRAWN: {type_name(zone)} alert for {where}', 'It was published in error.'
    return {
        'title': title,
        'body': body,
        **_common(zone, barangays),
        'alarm': {'sound': 'clear', 'key': alarm_key(zone.id, 'clear')},
        'require_interaction': False,
        'renotify': False,
    }
