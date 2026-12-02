"""
Trusted devices (OWASP's "device cookies"), so a lockout can't be used to
keep people out of their own accounts.

The lockout ladder (lockout.py) blocks an account after rounds of wrong
passwords. Someone who knows staff emails could block them all on purpose.
So the ladder only holds back devices the account has never signed in on,
which is where such a person always is. A browser that has signed in to the
account before holds a signed cookie naming it, and goes on signing in
whatever the account's lock says.

  * The cookie, `geoalert_device`, is set after a full sign-in (with the 2FA
    code where it is on). It holds up to MAX_ENTRIES accounts, for a shared
    barangay hall computer, each as [user id, a random nonce, when]. It is
    signed with the server's secret, so it can't be made, edited or moved to
    another account. HttpOnly; Secure where the session cookie is.
  * A device stays trusted for TRUST_DAYS after its last sign-in there.
  * Wrong passwords on a trusted device count on that device, not on the
    account. A round of them (auth.max_failed_logins) makes it untrusted, so
    a stolen laptop can't go on guessing: from then on it is any unknown
    device, under the account's ladder.
  * Untrusting is written to the audit log (DEVICE_UNTRUSTED, the nonce as
    its target), which outlives a deploy; the file cache doesn't. The count
    of wrong passwords per device is only in the cache: losing it costs at
    most one more round.

A trusted device only skips the lockout. It still needs the password, and
the 2FA code where it is on.
"""
import secrets
import time

from django.conf import settings
from django.core import signing

from apps.accounts.lockout import max_failed_logins
from utils.security_cache import SecurityCacheProxy

COOKIE = 'geoalert_device'
SALT = 'geoalert.trusted-device'
TRUST_DAYS = 90
MAX_ENTRIES = 10
UNTRUSTED = 'DEVICE_UNTRUSTED'

cache = SecurityCacheProxy()


def _entries(request):
    """[[user id, nonce, issued], ...] from the request's cookie; [] when missing, forged or odd."""
    raw = request.COOKIES.get(COOKIE)
    if not raw:
        return []
    try:
        entries = signing.loads(raw, salt=SALT)
    except signing.BadSignature:
        return []
    if not isinstance(entries, list):
        return []
    return [e for e in entries if isinstance(e, list) and len(e) == 3
            and isinstance(e[0], str) and isinstance(e[1], str) and isinstance(e[2], (int, float))]


def is_untrusted(nonce):
    """Whether this device was untrusted after wrong passwords: the cache, then the audit log."""
    key = f'geoalert:device-untrusted:{nonce}'
    try:
        if cache.get(key):
            return True
    except Exception:
        pass
    from apps.admin_dashboard.models import AuditLog
    found = AuditLog.objects.filter(action=UNTRUSTED, target_id=nonce).exists()
    if found:
        try:
            cache.set(key, True, TRUST_DAYS * 86400)
        except Exception:
            pass
    return found


def trusted(request, user, now=None):
    """This browser's nonce for the account if it is a trusted device for it, else None."""
    now = now or time.time()
    for user_id, nonce, issued in _entries(request):
        if user_id == str(user.id) and now - issued <= TRUST_DAYS * 86400 and not is_untrusted(nonce):
            return nonce
    return None


def remember(response, request, user):
    """After a full sign-in: trust this browser for the account (again) for TRUST_DAYS."""
    keep = [e for e in _entries(request) if e[0] != str(user.id)]
    entries = (keep + [[str(user.id), secrets.token_urlsafe(16), int(time.time())]])[-MAX_ENTRIES:]
    response.set_cookie(
        COOKIE, signing.dumps(entries, salt=SALT, compress=True),
        max_age=TRUST_DAYS * 86400, httponly=True, path='/',
        secure=settings.SESSION_COOKIE_SECURE, samesite=settings.SESSION_COOKIE_SAMESITE or 'Lax',
    )


def record_failure(nonce):
    """
    A wrong password (or round of wrong 2FA codes) on a trusted device.
    Returns True when it is the one that makes the device untrusted; the
    caller writes the DEVICE_UNTRUSTED audit entry, which is what makes it
    stick.
    """
    key = f'geoalert:device-fails:{nonce}'
    try:
        count = (cache.get(key) or 0) + 1
        cache.set(key, count, TRUST_DAYS * 86400)
    except Exception:
        return False
    if count < max_failed_logins():
        return False
    try:
        cache.set(f'geoalert:device-untrusted:{nonce}', True, TRUST_DAYS * 86400)
    except Exception:
        pass
    return True


def clear_failures(nonce):
    try:
        cache.delete(f'geoalert:device-fails:{nonce}')
    except Exception:
        pass
