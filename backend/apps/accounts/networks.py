"""
Networks that block accounts climb a ladder of their own.

Each time wrong passwords from one network (IP address) block an account
(lockout.py's third round), or an email with no account the same way, the
network takes a strike:

  1st strike  new devices on it are refused for `auth.lock_minutes` (15)
  2nd strike  for twice that (30)
  3rd strike  blocked until a System Administrator unblocks it

"Refused" is for every email, so someone who blocked one account can't go
on to the next from there. Only devices are refused that have never signed
in to the account being tried: staff phones and computers on the same
network that have (devices.py) go on signing in, so an office or a mobile
network that shares one address isn't locked out with them. A refusal that
ran out a day ago is forgotten, as an account's lock is.

Kept in the audit log, which a deploy doesn't wipe: NETWORK_REFUSED, one
entry per strike, and NETWORK_UNBLOCKED when an administrator lifts it; the
network is the entry's target. The per-address limit of utils/login_throttle.py
(20 failures in 15 minutes, then 15 minutes off) stays as well.
"""
from django.utils import timezone

from apps.accounts.lockout import BLOCKED_UNTIL, FORGET_AFTER, is_blocked_until, round_minutes
from utils.security_cache import SecurityCacheProxy

REFUSED, UNBLOCKED = 'NETWORK_REFUSED', 'NETWORK_UNBLOCKED'
TABLE = 'network'
LISTED_DAYS = 30

cache = SecurityCacheProxy()


def _key(ip):
    return f'geoalert:network-state:{ip}'


def _ladder(times, now):
    """(strikes, until) from the strikes' times, oldest first, as of now."""
    from datetime import timedelta
    count, until = 0, None
    for when in times:
        if until is not None and not is_blocked_until(until) and until + FORGET_AFTER < when:
            count, until = 0, None
        count += 1
        minutes = round_minutes(count)
        until = BLOCKED_UNTIL if minutes is None else when + timedelta(minutes=minutes)
    if until is not None and not is_blocked_until(until) and until + FORGET_AFTER < now:
        return 0, None
    return count, until


def _strike_times(ip):
    """The network's strikes since an administrator last unblocked it, oldest first."""
    from apps.admin_dashboard.models import AuditLog
    times = []
    events = (AuditLog.objects.filter(target_table=TABLE, target_id=ip, action__in=(REFUSED, UNBLOCKED))
              .order_by('-created_at').values_list('action', 'created_at')[:50])
    for action, when in events:
        if action == UNBLOCKED:
            break
        times.append(when)
    return list(reversed(times))


def state(ip, now=None):
    """(strikes, until) for the network; (0, None) when it is clear."""
    now = now or timezone.now()
    if not ip:
        return 0, None
    try:
        cached = cache.get(_key(ip))
    except Exception:
        cached = None
    if cached is None:
        cached = _strike_times(ip)
        try:
            cache.set(_key(ip), cached, 60)
        except Exception:
            pass
    return _ladder(cached, now)


def refusal(ip, now=None):
    """What a new device on a refused network is told, or None when the network is clear."""
    now = now or timezone.now()
    _, until = state(ip, now)
    if until is None or until <= now:
        return None
    if is_blocked_until(until):
        return {'error': 'Sign-ins from new devices on this network are blocked after repeated failed '
                         'sign-ins. You can still sign in on a device you have used before, or ask a '
                         'System Administrator.', 'code': 'network_blocked'}
    from math import ceil
    left = max(1, ceil((until - now).total_seconds() / 60))
    return {'error': f'Too many failed sign-ins from this network. New devices can try again in {left} '
                     f'minute{"" if left == 1 else "s"}; a device you have used before can sign in now.',
            'code': 'network_refused'}


def strike(request, ip, email):
    """
    Wrong passwords from this network just blocked `email`'s account (or an
    email with no account): one strike. Returns the network's (strikes, until).
    """
    if not ip:
        return 0, None
    from utils.audit import log_event
    before, _ = state(ip)
    count = before + 1
    minutes = round_minutes(count)
    words = 'blocked until an administrator unblocks it' if minutes is None else f'refused for {minutes} minutes'
    log_event(request, REFUSED, TABLE, ip,
              f'Strike {count}: wrong passwords from {ip} blocked {email}; new devices on it {words}')
    try:
        cache.delete(_key(ip))
    except Exception:
        pass
    result = state(ip)
    if is_blocked_until(result[1]):
        _tell_admins(ip, email)
    return result


def unblock(request, ip):
    from utils.audit import log_event
    log_event(request, UNBLOCKED, TABLE, ip, f'{ip} unblocked')
    try:
        cache.delete(_key(ip))
    except Exception:
        pass


def listing(now=None):
    """
    Networks refused or blocked now, for the admin dashboard, most recent
    first: [{ip, strikes, until, blocked, last}] where last is the entry's words.
    """
    from datetime import timedelta
    from apps.admin_dashboard.models import AuditLog
    now = now or timezone.now()
    recent = (AuditLog.objects.filter(target_table=TABLE, action=REFUSED,
                                      created_at__gte=now - timedelta(days=LISTED_DAYS))
              .order_by('-created_at').values_list('target_id', 'details'))
    seen, rows = set(), []
    for ip, details in recent:
        if ip in seen:
            continue
        seen.add(ip)
        strikes, until = _ladder(_strike_times(ip), now)
        if until is not None and until > now:
            rows.append({'ip': ip, 'strikes': strikes, 'blocked': is_blocked_until(until),
                         'until': None if is_blocked_until(until) else until, 'last': details})
    return rows


def _tell_admins(ip, email):
    from apps.accounts.models import User
    from apps.notifications.models import Notification
    admins = User.objects.filter(is_active=True, role__name='System_Admin')
    Notification.objects.bulk_create([
        Notification(recipient=admin, category=Notification.SECURITY,
                     content=f'The network {ip} was blocked for new devices after it blocked a third account '
                             f'({email}). Staff devices that signed in there before still work. Unblock it '
                             f'from Users on the admin dashboard.')
        for admin in admins
    ])
