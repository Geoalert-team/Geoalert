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

An administrator can also block a network by hand (NETWORK_BLOCKED), with
the same effect as the third strike: new devices refused until unblocked.

Kept in the audit log, which a deploy doesn't wipe: NETWORK_REFUSED, one
entry per strike, NETWORK_BLOCKED for a block by hand, and NETWORK_UNBLOCKED
when an administrator lifts either; the network is the entry's target. The
per-address limit of utils/login_throttle.py (20 failures in 15 minutes, then
15 minutes off) stays as well.
"""
from django.utils import timezone

from apps.accounts.lockout import BLOCKED_UNTIL, FORGET_AFTER, is_blocked, is_blocked_until, round_minutes
from utils.security_cache import SecurityCacheProxy

REFUSED, BLOCKED, UNBLOCKED = 'NETWORK_REFUSED', 'NETWORK_BLOCKED', 'NETWORK_UNBLOCKED'
EVENTS = (REFUSED, BLOCKED, UNBLOCKED)
TABLE = 'network'
LISTED_DAYS = 30
LISTED_NETWORKS = 100
LISTED_ACCOUNTS = 25

# The sign-in entries that say which accounts a network tried (accounts/views.py)
ATTEMPTS = {
    'LOGIN_FAILED': 'failed', 'ACCOUNT_LOCKED': 'failed', 'ACCOUNT_BLOCKED': 'failed',
    'TWO_FACTOR_FAILED': 'failed', 'TWO_FACTOR_TOO_MANY': 'failed', 'DEVICE_UNTRUSTED': 'failed',
    'LOGIN_BLOCKED_NETWORK': 'refused', 'LOGIN_BLOCKED_IP': 'refused', 'LOGIN_BLOCKED_LOCKED': 'refused',
    'LOGIN_SUCCESS': 'signed_in',
}

cache = SecurityCacheProxy()


def _key(ip):
    # v2: the value became (strike times, blocked by hand)
    return f'geoalert:network-state:v2:{ip}'


def _forget(ip):
    try:
        cache.delete(_key(ip))
    except Exception:
        pass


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


def _since_unblock(events):
    """
    From the network's (action, when) entries, newest first: its strikes since
    an administrator last unblocked it, oldest first, and whether one blocked
    it by hand since.
    """
    times, by_hand = [], False
    for action, when in events:
        if action == UNBLOCKED:
            break
        if action == BLOCKED:
            by_hand = True
        else:
            times.append(when)
    return list(reversed(times)), by_hand


def _history(ip):
    from apps.admin_dashboard.models import AuditLog
    events = (AuditLog.objects.filter(target_table=TABLE, target_id=ip, action__in=EVENTS)
              .order_by('-created_at').values_list('action', 'created_at')[:50])
    return _since_unblock(events)


def _state_of(history, now):
    times, by_hand = history
    strikes, until = _ladder(times, now)
    return (strikes, BLOCKED_UNTIL) if by_hand else (strikes, until)


def state(ip, now=None):
    """(strikes, until) for the network; (0, None) when it is clear."""
    now = now or timezone.now()
    if not ip:
        return 0, None
    try:
        cached = cache.get(_key(ip))
    except Exception:
        cached = None
    if not (isinstance(cached, tuple) and len(cached) == 2):
        cached = _history(ip)
        try:
            cache.set(_key(ip), cached, 60)
        except Exception:
            pass
    return _state_of(cached, now)


def refusal(ip, now=None):
    """What a new device on a refused network is told, or None when the network is clear."""
    now = now or timezone.now()
    _, until = state(ip, now)
    if until is None or until <= now:
        return None
    if is_blocked_until(until):
        return {'error': 'Sign-ins from new phones and computers on this network are blocked because the '
                         'wrong password was entered too many times. You can still sign in on the phone '
                         'or computer you usually use for GeoAlert, or ask a System Administrator to '
                         'unblock this network.', 'code': 'network_blocked'}
    from math import ceil
    left = max(1, ceil((until - now).total_seconds() / 60))
    return {'error': f'The wrong password was entered too many times on this network. New phones and '
                     f'computers can try again in {left} minute{"" if left == 1 else "s"}. The phone or '
                     f'computer you usually use for GeoAlert can sign in now.',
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
    _forget(ip)
    result = state(ip)
    if is_blocked_until(result[1]):
        _tell_admins(ip, email)
    return result


def block(request, ip):
    """
    An administrator blocks the network for new devices until one unblocks
    it. False when it was blocked already, and nothing is written.
    """
    from utils.audit import log_event
    if is_blocked_until(state(ip)[1]):
        return False
    log_event(request, BLOCKED, TABLE, ip, f'{ip} blocked by an administrator')
    _forget(ip)
    return True


def unblock(request, ip):
    from utils.audit import log_event
    log_event(request, UNBLOCKED, TABLE, ip, f'{ip} unblocked')
    _forget(ip)


def _email(details, account_email):
    """The email a sign-in entry tried: its account's, or the first word of its words."""
    if account_email:
        return account_email
    word = (details or '').split(' ', 1)[0].rstrip(':')
    return word if '@' in word else None


def listing(now=None):
    """
    For the admin dashboard: every network blocked or refused now, however
    long ago, and every one with failed sign-ins or a block or unblock in the
    last LISTED_DAYS. Blocked first, then refused, then the rest; the most
    recent first within each.

    Each is {ip, status ('blocked', 'refused' or 'clear'), blocked, until,
    strikes, by_admin, last (the latest block entry's words), last_seen,
    failed, refused, accounts, accounts_total}. accounts are the emails tried
    from it and the accounts that signed in there, the most recent first:
    {email, account ({id, name, role, active, lock} or None for an email with
    no account), failed, refused, signed_in, last}. An account that signs in
    fine from a network is a sign it is staff's own, an office or a mobile
    network; emails with no account are a sign of someone guessing.
    """
    from collections import defaultdict
    from datetime import timedelta

    from django.db.models.functions import Lower

    from apps.accounts.models import User
    from apps.admin_dashboard.models import AuditLog

    now = now or timezone.now()
    since = now - timedelta(days=LISTED_DAYS)

    # Every block entry there is: there are few, and a block stays however old
    events = defaultdict(list)
    for ip, action, when, details in (AuditLog.objects.filter(target_table=TABLE, action__in=EVENTS)
                                      .order_by('-created_at')
                                      .values_list('target_id', 'action', 'created_at', 'details')):
        events[ip].append((action, when, details))

    tried = defaultdict(dict)  # ip -> email (lower) -> counts
    for ip, action, when, details, account_email in (
            AuditLog.objects.filter(created_at__gte=since, action__in=ATTEMPTS, ip_address__isnull=False)
            .order_by('-created_at')
            .values_list('ip_address', 'action', 'created_at', 'details', 'user__email')):
        email = _email(details, account_email)
        if not email:
            continue
        entry = tried[ip].setdefault(email.lower(), {
            'email': email, 'failed': 0, 'refused': 0, 'signed_in': 0, 'last': when})
        entry[ATTEMPTS[action]] += 1

    rows = []
    for ip in set(events) | set(tried):
        history = _since_unblock((action, when) for action, when, _ in events.get(ip, ()))
        strikes, until = _state_of(history, now)
        active = until is not None and until > now
        status = ('blocked' if is_blocked_until(until) else 'refused') if active else 'clear'
        accounts = list(tried.get(ip, {}).values())
        failed = sum(a['failed'] for a in accounts)
        refused = sum(a['refused'] for a in accounts)
        latest = events[ip][0] if events.get(ip) else None
        recent_block = latest is not None and latest[1] >= since
        if status == 'clear' and not (failed or refused or recent_block):
            continue  # only good sign-ins, or block entries long past
        last_seen = max([a['last'] for a in accounts] + ([latest[1]] if latest else []))
        rows.append({
            'ip': ip, 'status': status, 'blocked': status == 'blocked',
            'until': until if status == 'refused' else None,
            'strikes': strikes, 'by_admin': status == 'blocked' and history[1],
            'last': latest[2] if latest else '', 'last_seen': last_seen,
            'failed': failed, 'refused': refused,
            'accounts': accounts[:LISTED_ACCOUNTS], 'accounts_total': len(accounts),
        })

    order = {'blocked': 0, 'refused': 1, 'clear': 2}
    rows.sort(key=lambda r: (order[r['status']], -r['last_seen'].timestamp()))
    rows = rows[:LISTED_NETWORKS]

    emails = {a['email'].lower() for r in rows for a in r['accounts']}
    users = {u.lower: u for u in (User.objects.annotate(lower=Lower('email')).filter(lower__in=emails)
                                  .select_related('role'))}
    for row in rows:
        for a in row['accounts']:
            user = users.get(a['email'].lower())
            a['account'] = user and {
                'id': str(user.id), 'name': user.full_name, 'role': user.role.name if user.role_id else None,
                'active': user.is_active,
                'lock': 'blocked' if is_blocked(user) else 'locked' if user.is_locked() else '',
            }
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
