import logging

from django.conf import settings

logger = logging.getLogger('apps.push')

# Apple refuses every push whose subject is neither, and each refusal counts
# against the device, so a bad subject would end in deleted subscriptions.
SUBJECT_PREFIXES = ('mailto:', 'https://')

_bad_subject_logged = False


def push_enabled():
    """
    Web Push is on only when both VAPID keys are set and the subject is a
    mailto: or https:// address. A bad subject turns push off and is logged
    (once per process).
    """
    if not (settings.VAPID_PUBLIC_KEY and settings.VAPID_PRIVATE_KEY):
        return False
    if subject_valid(vapid_subject()):
        return True
    _log_bad_subject()
    return False


def subject_valid(subject):
    return isinstance(subject, str) and subject.startswith(SUBJECT_PREFIXES)


def vapid_subject():
    """The VAPID `sub` claim: VAPID_SUBJECT, else the site's https URL (never an email)."""
    return settings.VAPID_SUBJECT or settings.FRONTEND_URL


def _log_bad_subject():
    global _bad_subject_logged
    if _bad_subject_logged:
        return
    _bad_subject_logged = True
    logger.error(
        'Web Push is off: the VAPID keys are set but the subject (VAPID_SUBJECT, else FRONTEND_URL) '
        'does not start with mailto: or https://. Push services would refuse every message.'
    )
