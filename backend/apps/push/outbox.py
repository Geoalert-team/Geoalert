"""
The push outbox: a row is queued inside the alert's transaction and sent only
after that transaction has committed. A failed push never blocks or delays the
alert: every error here is caught and logged.

Logs carry the message id, the endpoint's host and a status, never keys or a
full endpoint.
"""
import json
import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from urllib.parse import urlparse

from django.conf import settings
from django.db import DatabaseError, connection, transaction
from django.db.models import F, Q
from django.utils import timezone
from pywebpush import WebPushException, webpush

from .config import push_enabled, vapid_subject
from .models import PushMessage, PushSubscription

logger = logging.getLogger('apps.push')

RETRY_AFTER = timedelta(minutes=2)
MAX_ATTEMPTS = 5
GIVE_UP_AFTER = timedelta(hours=6)
MAX_FAILURES = 20
PARALLEL = 8
MAX_RETRIES_PER_RUN = 3

TTL_SECONDS = 12 * 60 * 60
TIMEOUT_SECONDS = 10
LOUD = ('Red', 'Orange')

# A closed site can only sound the phone's notification tone once, so every
# alert is sent again REMINDERS times, REMIND_EVERY apart, to the devices that
# haven't seen it yet, while the alert is still live at that severity. The
# free plan has no worker: each reminder waits in its own daemon thread, with
# the request-path retry as the backup; one later than REMIND_LATE is dropped.
REMINDERS = 3
REMIND_EVERY = timedelta(minutes=2)
REMIND_LATE = timedelta(minutes=3)
REMINDER_PREFIX = 'REMINDER: '


def queue_push(kind, payload, *, zone=None, alert=None, staff_users=(), barangays=(),
               hazard_type=None, subscription=None, delay_seconds=0):
    """
    Write the outbox row in the caller's transaction (in its own savepoint) and
    send it once that transaction commits. Returns the row, or None when push is
    off or the row could not be written.
    """
    if not push_enabled():
        return None
    try:
        with transaction.atomic():
            msg = PushMessage.objects.create(
                kind=kind, payload=payload, hazard_zone=zone, hazard_alert=alert,
                user_ids=[str(u.id) for u in staff_users],
                barangay_ids=[b.id for b in barangays],
                hazard_type_id=hazard_type.id if hazard_type is not None else None,
                subscription=subscription,
            )
    except DatabaseError:
        logger.exception('Could not queue a %s push; the alert carries on.', kind)
        return None
    message_id = msg.id
    transaction.on_commit(lambda: start_sending(message_id, delay_seconds))
    if kind == 'alert':
        queue_reminders(msg)
    return msg


def reminder_payload(payload):
    """The alert's own payload, marked as a reminder and sounding again (same tag)."""
    title = payload.get('title', '')
    if not title.startswith(REMINDER_PREFIX):
        title = REMINDER_PREFIX + title
    return {**payload, 'title': title, 'renotify': True}


def queue_reminders(alert_msg):
    """
    Write the alert's reminder rows (same people, same places), each due
    REMIND_EVERY after the last, and start each one's waiting thread once the
    transaction commits. A failure here never touches the alert itself.
    """
    now = timezone.now()
    try:
        with transaction.atomic():
            rows = [PushMessage.objects.create(
                kind='remind', payload=reminder_payload(alert_msg.payload),
                hazard_zone_id=alert_msg.hazard_zone_id, hazard_alert_id=alert_msg.hazard_alert_id,
                user_ids=alert_msg.user_ids, barangay_ids=alert_msg.barangay_ids,
                hazard_type_id=alert_msg.hazard_type_id,
                send_after=now + REMIND_EVERY * n,
            ) for n in range(1, REMINDERS + 1)]
    except DatabaseError:
        logger.exception('Could not queue the reminders for push %s; the alert carries on.', alert_msg.id)
        return []
    for row in rows:
        wait = (row.send_after - now).total_seconds()
        transaction.on_commit(lambda rid=row.id, wait=wait: start_sending(rid, wait))
    return rows


def start_sending(message_id, delay_seconds=0):
    """
    Send now (PUSH_SEND_INLINE, for tests) or in a daemon thread after the
    delay. A reminder that isn't due yet is left for its thread or the retry
    sweep: claim() won't take it early.
    """
    if getattr(settings, 'PUSH_SEND_INLINE', False):
        send_message(message_id)
        return

    def run():
        try:
            if delay_seconds:
                time.sleep(delay_seconds)
            send_message(message_id)
        except Exception:  # send_message catches its own; this guards the sleep
            logger.exception('Push thread for message %s failed.', message_id)
        finally:
            connection.close()

    try:
        threading.Thread(target=run, daemon=True, name=f'push-{message_id}').start()
    except Exception:
        # The row stays unsent; the retry sweep picks it up. Never break the alert.
        logger.exception('Could not start the push thread for message %s.', message_id)


def claim(message_id):
    """
    Take the message for sending with one UPDATE. Two threads can't both win.
    Returns the number of rows claimed (0 or 1).
    """
    now = timezone.now()
    return PushMessage.objects.filter(
        Q(claimed_at__isnull=True) | Q(claimed_at__lt=now - RETRY_AFTER),
        Q(send_after__isnull=True) | Q(send_after__lte=now),
        id=message_id, sent_at__isnull=True,
    ).update(claimed_at=now, attempts=F('attempts') + 1)


def targets(message):
    """The subscriptions this message goes to."""
    if message.subscription_id:
        return PushSubscription.objects.filter(pk=message.subscription_id)
    if message.kind == 'test':
        return PushSubscription.objects.none()
    seen = Q(pk__in=[])
    if message.kind == 'remind':
        key = ((message.payload or {}).get('alarm') or {}).get('key')
        if key:
            seen = Q(seen_keys__contains=[key])
    # An alert reaches both its staff (by account) and its residents (by pick);
    # the two never cross, because staff rows have a user and resident rows don't.
    wanted = Q(pk__in=[])
    if message.user_ids:
        wanted |= Q(user_id__in=message.user_ids, user__is_active=True)
    # Residents are always considered. No known barangay reaches every
    # resident, and no hazard type reaches residents of every type pick.
    residents = Q(user__isnull=True)
    if message.barangay_ids:
        residents &= Q(all_city=True) | Q(barangay_ids__overlap=message.barangay_ids)
    if message.hazard_type_id is not None:
        residents &= Q(hazard_type_ids=[]) | Q(hazard_type_ids__contains=[message.hazard_type_id])
    wanted |= residents
    return PushSubscription.objects.filter(wanted).exclude(seen)


def _host(endpoint):
    return urlparse(endpoint).hostname or 'unknown-host'


def send_one(subscription, message):
    """
    Push to one device. Returns 'delivered', 'removed' (the browser says it is
    gone) or 'failed'. Touches no database, so it is safe on a worker thread.
    """
    host = _host(subscription.endpoint)
    severity = (message.payload or {}).get('severity')
    try:
        response = webpush(
            subscription_info={'endpoint': subscription.endpoint,
                               'keys': {'p256dh': subscription.p256dh, 'auth': subscription.auth}},
            data=json.dumps(message.payload),
            vapid_private_key=settings.VAPID_PRIVATE_KEY,
            vapid_claims={'sub': vapid_subject()},
            ttl=TTL_SECONDS,
            headers={'Urgency': 'high' if severity in LOUD else 'normal'},
            timeout=TIMEOUT_SECONDS,
        )
    except WebPushException as exc:
        status = getattr(getattr(exc, 'response', None), 'status_code', None)
        if status is None:
            # No answer from the push service: our side failed, not the device.
            logger.warning('Push %s to %s failed locally: %s.', message.id, host, type(exc).__name__)
            return 'error'
        if status in (404, 410):
            logger.info('Push %s to %s: gone (%s).', message.id, host, status)
            return 'removed'
        logger.warning('Push %s to %s failed with status %s.', message.id, host, status)
        return 'failed'
    except Exception as exc:
        logger.warning('Push %s to %s failed locally: %s.', message.id, host, type(exc).__name__)
        return 'error'
    status = getattr(response, 'status_code', None)
    if isinstance(status, int) and not 200 <= status < 300:
        if status in (404, 410):
            logger.info('Push %s to %s: gone (%s).', message.id, host, status)
            return 'removed'
        logger.warning('Push %s to %s failed with status %s.', message.id, host, status)
        return 'failed'
    logger.info('Push %s to %s delivered.', message.id, host)
    return 'delivered'


def _apply(subscription, outcome):
    """Record one result on the subscription. Returns the outcome counted."""
    if outcome == 'error':
        # A local error says nothing about the device: leave it alone.
        outcome = 'failed'
    elif outcome == 'removed':
        subscription.delete()
    elif outcome == 'delivered':
        PushSubscription.objects.filter(pk=subscription.pk).update(failures=0, last_sent_at=timezone.now())
    else:
        failures = subscription.failures + 1
        if failures >= MAX_FAILURES:
            logger.info('Push subscription on %s dropped after %s failures.', _host(subscription.endpoint), failures)
            subscription.delete()
        else:
            PushSubscription.objects.filter(pk=subscription.pk).update(failures=failures)
    return outcome


def send_message(message_id):
    """Claim, find the targets, send, record the results. Never raises."""
    try:
        if not claim(message_id):
            return
        message = PushMessage.objects.get(pk=message_id)
        why = reminder_skip(message) if message.kind == 'remind' else None
        if why:
            PushMessage.objects.filter(pk=message_id).update(sent_at=timezone.now(), last_error=f'skipped: {why}')
            logger.info('Reminder %s skipped: %s.', message_id, why)
            return
        subscriptions = list(targets(message))
        counts = {'delivered': 0, 'removed': 0, 'failed': 0}
        with ThreadPoolExecutor(max_workers=PARALLEL) as pool:
            for start in range(0, len(subscriptions), PARALLEL):
                batch = subscriptions[start:start + PARALLEL]
                outcomes = list(pool.map(lambda s: send_one(s, message), batch))
                for subscription, outcome in zip(batch, outcomes):
                    counts[_apply(subscription, outcome)] += 1
                # Keep a long send from looking dead, so nothing sends it twice.
                PushMessage.objects.filter(pk=message_id).update(claimed_at=timezone.now())
        PushMessage.objects.filter(pk=message_id).update(
            sent_at=timezone.now(), delivered=counts['delivered'],
            removed=counts['removed'], failed=counts['failed'], last_error='',
        )
    except Exception as exc:
        logger.exception('Push message %s could not be sent; it stays unsent for a retry.', message_id)
        try:
            PushMessage.objects.filter(pk=message_id).update(last_error=f'{type(exc).__name__}: {exc}'[:500])
        except Exception:
            logger.exception('Could not record the error for push message %s.', message_id)


def reminder_skip(message, now=None):
    """Why this reminder shouldn't go out, or None to send it."""
    now = now or timezone.now()
    if message.send_after and now > message.send_after + REMIND_LATE:
        return 'too late'
    zone = message.hazard_zone
    if zone is None or zone.status != 'Active':
        return 'the alert has ended'
    if zone.severity != (message.payload or {}).get('severity'):
        return 'the severity changed'
    return None


def retry_unsent_pushes(now=None):
    """
    Called from the every-minute request path. Starts a send for each message
    still unsent after RETRY_AFTER, and gives up on those past MAX_ATTEMPTS or
    GIVE_UP_AFTER. A row another thread is sending right now is left alone.
    Returns how many sends it started.
    """
    now = now or timezone.now()
    stale_claim = Q(claimed_at__isnull=True) | Q(claimed_at__lt=now - RETRY_AFTER)
    unsent = PushMessage.objects.filter(sent_at__isnull=True)

    exhausted = Q(attempts__gte=MAX_ATTEMPTS) | Q(created_at__lte=now - GIVE_UP_AFTER)
    give_up_ids = list(unsent.filter(stale_claim).filter(exhausted).values_list('id', flat=True))
    if give_up_ids:
        marked = unsent.filter(stale_claim).filter(exhausted, id__in=give_up_ids).update(
            sent_at=now, last_error='gave up')
        for message_id in give_up_ids:
            logger.error('Push message %s gave up after %s attempts or %s; marked done.',
                         message_id, MAX_ATTEMPTS, GIVE_UP_AFTER)
        if marked != len(give_up_ids):
            logger.warning('Push give-up: %s rows logged, %s marked.', len(give_up_ids), marked)

    # A reminder is retried only once its own time is RETRY_AFTER past, so its
    # waiting thread gets the first go (and a late one is skipped when sent)
    due = list(unsent.filter(
        stale_claim,
        Q(send_after__isnull=True) | Q(send_after__lte=now - RETRY_AFTER),
        created_at__lte=now - RETRY_AFTER, created_at__gt=now - GIVE_UP_AFTER,
        attempts__lt=MAX_ATTEMPTS,
    ).order_by('created_at').values_list('id', flat=True)[:MAX_RETRIES_PER_RUN])
    started = 0
    for message_id in due:
        try:
            start_sending(message_id)
            started += 1
        except Exception:
            logger.exception('Could not start the retry for push message %s.', message_id)
    return started
