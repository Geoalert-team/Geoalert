"""
F1 account lockout, a ladder that climbs with each round of wrong passwords.

Every `auth.max_failed_logins` wrong passwords in a row (5 by default) lock
the account, counted on the account itself, so wherever the attempts come
from:

  1st round  locked for `auth.lock_minutes` (15 by default)
  2nd round  locked for twice that (30)
  3rd round  blocked until a System Administrator unlocks it

A correct sign-in, an admin's unlock or a password reset, by an admin or by
the owner through "Forgot password", starts the count again. Only the owner
can open the reset email, so someone who blocks other people's accounts on
purpose can't keep them out: the owner unblocks it in a minute. A timed lock
that ran out more than a day ago is forgotten too, so a few typos weeks apart
never add up to a block.

Wrong 2FA codes come in here as well (views.py counts every few as one wrong
password). The ladder holds back only devices the account has never signed
in on: one it has signed in on is trusted and goes on signing in, so a lock
can't be used to keep the owner out (devices.py). The per-address limit
across all accounts is separate: utils/login_throttle.py.

Stored in the two fields the account already has, so no migration: a block
is a lock that runs to BLOCKED_UNTIL.
"""
from datetime import datetime, timedelta, timezone as dt_timezone
from math import ceil

from django.utils import timezone

from utils.system_settings import get_setting

ROUNDS_TO_BLOCK = 3
BLOCKED_UNTIL = datetime(9999, 12, 31, tzinfo=dt_timezone.utc)
FORGET_AFTER = timedelta(days=1)

BLOCKED_MESSAGE = ('This account is blocked because the wrong password was entered too many times. '
                   'To get back in, sign in on the phone or computer you usually use for GeoAlert, '
                   'reset your password with "Forgot password?", or ask a System Administrator to '
                   'unblock it.')


def max_failed_logins():
    return get_setting('auth.max_failed_logins')


def lock_minutes():
    return get_setting('auth.lock_minutes')


def is_blocked_until(until):
    return until is not None and until.year >= BLOCKED_UNTIL.year


def is_blocked(user):
    return is_blocked_until(user.locked_until)


def round_minutes(rounds):
    """How long the lock after this many rounds lasts, or None for a block."""
    if rounds >= ROUNDS_TO_BLOCK:
        return None
    return lock_minutes() * 2 ** (rounds - 1)


def step(count, until, now):
    """
    One more wrong password for an account that had `count` in a row and is
    (or was) locked to `until`. Returns (count, until, outcome) where outcome
    is None, ('locked', minutes) or ('blocked', None). Plain values, so the
    unknown-email lock in views.py runs the same ladder from the cache.
    """
    if until is not None and not is_blocked_until(until) and until + FORGET_AFTER < now:
        count, until = 0, None
    count += 1
    per_round = max_failed_logins()
    if count % per_round:
        return count, until, None
    minutes = round_minutes(count // per_round)
    if minutes is None:
        return count, BLOCKED_UNTIL, ('blocked', None)
    return count, now + timedelta(minutes=minutes), ('locked', minutes)


def record_failure(user, now=None):
    """Count a wrong password on the account and save; returns step()'s outcome."""
    now = now or timezone.now()
    user.failed_login_count, user.locked_until, outcome = step(user.failed_login_count, user.locked_until, now)
    user.save(update_fields=['failed_login_count', 'locked_until'])
    return outcome


def describe(outcome):
    """The audit log's words for step()'s outcome, '' for none."""
    if outcome is None:
        return ''
    kind, minutes = outcome
    return '; blocked until an administrator unlocks it' if kind == 'blocked' else f'; locked for {minutes} minutes'


def refusal(until, now=None):
    """What a locked or blocked account is told when it tries to sign in."""
    if is_blocked_until(until):
        return {'error': BLOCKED_MESSAGE, 'code': 'account_blocked'}
    left = max(1, ceil((until - (now or timezone.now())).total_seconds() / 60))
    return {'error': f'Account locked. Try again in {left} minute{"" if left == 1 else "s"}.',
            'code': 'account_locked'}


def clear(user):
    """Start the count again, lifting any lock or block (sets the fields; the caller saves)."""
    user.failed_login_count = 0
    user.locked_until = None


def tell_admins(user):
    """
    A blocked account waits on an administrator, so every active System
    Administrator is told in the bell which one and where to unlock it.
    """
    from apps.accounts.models import User
    from apps.notifications.models import Notification

    admins = User.objects.filter(is_active=True, role__name='System_Admin').exclude(id=user.id)
    Notification.objects.bulk_create([
        Notification(recipient=admin, category=Notification.SECURITY,
                     content=f'{user.full_name} ({user.email}) was blocked after repeated failed sign-ins. '
                             f'They can unblock it by resetting their password by email, or you can '
                             f'unlock it from Users on the admin dashboard.')
        for admin in admins
    ])
