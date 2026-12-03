"""
Reminder pushes: every alert is sent again 3 times, 2 minutes apart, to the
devices that haven't seen it, while the alert is live at that severity.
"""
from datetime import timedelta
from itertools import count
from unittest import mock

from django.conf import settings
from django.core.cache import cache
from django.db import DatabaseError
from django.test import Client, TestCase, override_settings
from django.utils import timezone

from apps.notifications.models import alarm_key
from apps.push import outbox
from apps.push.models import PushMessage, PushSubscription
from apps.push.outbox import REMIND_EVERY, REMIND_LATE, queue_push, send_message
from apps.push.payloads import alert_payload, clear_payload
from tests.fire_setup import FireSetupMixin

_n = count(1)
ON = dict(VAPID_PUBLIC_KEY='pub', VAPID_PRIVATE_KEY='priv', VAPID_SUBJECT='mailto:alerts@example.com',
          PUSH_SEND_INLINE=True)
LOCMEM = {'default': {'BACKEND': 'django.core.cache.backends.locmem.LocMemCache', 'LOCATION': 'remind-default'},
          'security': {'BACKEND': 'django.core.cache.backends.locmem.LocMemCache', 'LOCATION': 'remind-security'}}


def at(when):
    """Run as if it were `when`: the outbox reads the time through django's timezone module."""
    return mock.patch('django.utils.timezone.now', return_value=when)


class ReminderSetup(FireSetupMixin):
    def setUp(self):
        super().setUp()
        patcher = mock.patch('apps.push.outbox.webpush')
        self.webpush = patcher.start()
        self.addCleanup(patcher.stop)
        self.z = self.zone(self.near, severity='Orange')
        self.key = alarm_key(self.z.id, 'Orange')

    def sub(self, **kw):
        n = next(_n)
        kw.setdefault('endpoint', f'https://fcm.googleapis.com/fcm/send/remind-{n}')
        return PushSubscription.objects.create(p256dh=f'p-{n}', auth=f'a-{n}', **kw)

    def resident(self, **kw):
        return self.sub(barangay_ids=[self.home.id], **kw)

    def alert(self, staff=()):
        with self.captureOnCommitCallbacks(execute=True):
            return queue_push('alert', alert_payload(self.z, [self.home]), zone=self.z, staff_users=staff,
                              barangays=[self.home], hazard_type=self.z.hazard_type)

    def reminders(self):
        return list(PushMessage.objects.filter(kind='remind').order_by('send_after'))

    def sent_to(self):
        return {c.kwargs['subscription_info']['endpoint'] for c in self.webpush.call_args_list}


@override_settings(**ON)
class ReminderTests(ReminderSetup, TestCase):
    def test_an_alert_queues_three_reminders_two_minutes_apart(self):
        self.resident()
        msg = self.alert(staff=[self.reporter])
        rows = self.reminders()
        self.assertEqual(len(rows), 3)
        for n, row in enumerate(rows, 1):
            self.assertAlmostEqual((row.send_after - msg.created_at).total_seconds(),
                                   (REMIND_EVERY * n).total_seconds(), delta=5)
            self.assertTrue(row.payload['title'].startswith('REMINDER: MODERATE Fire alert'))
            self.assertTrue(row.payload['renotify'])
            self.assertEqual(row.payload['alarm'], msg.payload['alarm'])
            self.assertEqual(row.payload['tag'], msg.payload['tag'])
            self.assertEqual((row.user_ids, row.barangay_ids, row.hazard_type_id, row.hazard_zone_id),
                             (msg.user_ids, msg.barangay_ids, msg.hazard_type_id, msg.hazard_zone_id))
            self.assertIsNone(row.sent_at)
        # Only the alert itself went out now
        self.assertEqual(self.webpush.call_count, 1)

    def test_a_reminder_waits_for_its_time_then_skips_devices_that_saw_it(self):
        fresh = self.resident()
        saw = self.resident(seen_keys=[self.key])
        staff = self.sub(user=self.reporter)
        self.alert(staff=[self.reporter])
        self.assertEqual(self.sent_to(), {fresh.endpoint, saw.endpoint, staff.endpoint})
        self.webpush.reset_mock()
        first = self.reminders()[0]

        send_message(first.id)  # not due: claim() won't take it
        first.refresh_from_db()
        self.webpush.assert_not_called()
        self.assertEqual((first.attempts, first.sent_at), (0, None))

        with at(first.send_after + timedelta(seconds=1)):
            send_message(first.id)
        first.refresh_from_db()
        self.assertEqual(self.sent_to(), {fresh.endpoint, staff.endpoint})
        self.assertEqual(first.delivered, 2)
        self.assertEqual(first.last_error, '')
        sent = self.webpush.call_args.kwargs
        self.assertEqual(sent['headers'], {'Urgency': 'high'})

    def test_reminders_stop_when_the_alert_ends_or_its_severity_changes(self):
        self.resident()
        self.alert()
        self.webpush.reset_mock()
        first, second, _ = self.reminders()

        self.z.status = 'Resolved'
        self.z.save()
        with at(first.send_after + timedelta(seconds=1)):
            send_message(first.id)
        first.refresh_from_db()
        self.assertEqual(first.last_error, 'skipped: the alert has ended')
        self.assertIsNotNone(first.sent_at)

        self.z.status, self.z.severity = 'Active', 'Red'
        self.z.save()
        with at(second.send_after + timedelta(seconds=1)):
            send_message(second.id)
        second.refresh_from_db()
        self.assertEqual(second.last_error, 'skipped: the severity changed')
        self.webpush.assert_not_called()

    def test_a_late_reminder_is_dropped_not_sent(self):
        self.resident()
        self.alert()
        self.webpush.reset_mock()
        first = self.reminders()[0]
        with at(first.send_after + REMIND_LATE + timedelta(seconds=1)):
            send_message(first.id)
        first.refresh_from_db()
        self.assertEqual(first.last_error, 'skipped: too late')
        self.webpush.assert_not_called()

    def test_all_clears_withdrawals_and_tests_get_no_reminders(self):
        sub = self.resident()
        with self.captureOnCommitCallbacks(execute=True):
            queue_push('clear', clear_payload(self.z, [self.home], 'resolved', 'DRRMO'), zone=self.z,
                       barangays=[self.home], hazard_type=self.z.hazard_type)
            queue_push('test', {'title': 'test'}, subscription=sub)
        self.assertEqual(self.reminders(), [])

    def test_reminders_that_cannot_be_written_never_break_the_alert(self):
        self.resident()
        with mock.patch('apps.push.outbox.reminder_payload', side_effect=DatabaseError('full')), \
                self.assertLogs('apps.push', 'ERROR'):
            msg = self.alert()
        self.assertIsNotNone(msg)
        msg.refresh_from_db()
        self.assertEqual(msg.delivered, 1)
        self.assertEqual(self.reminders(), [])

    def test_each_reminder_waits_in_its_own_thread_for_its_time(self):
        with override_settings(PUSH_SEND_INLINE=False), \
                mock.patch('apps.push.outbox.start_sending') as start:
            msg = self.alert()
        waits = {call.args[0]: call.args[1] for call in start.call_args_list}
        self.assertEqual(waits.pop(msg.id), 0)
        self.assertEqual(sorted(round(w) for w in waits.values()), [120, 240, 360])
        self.assertEqual(set(waits), {r.id for r in self.reminders()})


@override_settings(**ON)
class ReminderRetryTests(ReminderSetup, TestCase):
    """The free plan has no worker: a reminder whose thread died goes out from the request-path sweep."""

    def setUp(self):
        super().setUp()
        cache.delete('geoalert:release-check')

    def test_the_sweep_sends_a_reminder_whose_thread_died_but_never_early(self):
        self.resident()
        self.alert()
        self.webpush.reset_mock()
        first, _, third = self.reminders()

        # Its thread gets the first go: two minutes past its time before the sweep steps in
        when = first.send_after + timedelta(minutes=1)
        with at(when):
            self.assertEqual(outbox.retry_unsent_pushes(now=when), 0)
        self.webpush.assert_not_called()

        when = first.send_after + timedelta(minutes=2, seconds=5)
        with at(when):
            outbox.retry_unsent_pushes(now=when)
        first.refresh_from_db()
        self.assertEqual(first.delivered, 1)

        # One the sweep reaches too late is dropped
        when = third.send_after + REMIND_LATE + timedelta(minutes=1)
        with at(when):
            outbox.retry_unsent_pushes(now=when)
        third.refresh_from_db()
        self.assertEqual(third.last_error, 'skipped: too late')
        self.assertEqual(self.webpush.call_count, 1)


@override_settings(CACHES=LOCMEM, **ON)
class SeenApiTests(ReminderSetup, TestCase):
    URL = '/api/push/subscriptions/seen/'

    def setUp(self):
        super().setUp()
        from django.core.cache import caches
        caches['security'].clear()
        self.client = Client(enforce_csrf_checks=True)

    def post(self, body):
        return self.client.post(self.URL, body, content_type='application/json')

    def test_a_device_marks_an_alert_seen_once(self):
        sub = self.resident()
        r = self.post({'endpoint': sub.endpoint, 'keys': [self.key, self.key]})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(self.post({'endpoint': sub.endpoint, 'keys': [self.key]}).status_code, 200)
        sub.refresh_from_db()
        self.assertEqual(sub.seen_keys, [self.key])

    def test_a_signed_in_session_is_not_needed_and_csrf_does_not_block_the_worker(self):
        # The service worker asks without cookies; the page may be signed in
        sub = self.sub(user=self.reporter)
        self.assertEqual(self.post({'endpoint': sub.endpoint, 'keys': [self.key]}).status_code, 200)

    def test_only_alert_keys_are_taken_and_an_unknown_device_is_404(self):
        sub = self.resident()
        zone_id = str(self.z.id)
        for bad in ('nope', f'{zone_id}:clear', 'test:00000000-0000-0000-0000-000000000000', f'{zone_id}:Purple'):
            self.assertEqual(self.post({'endpoint': sub.endpoint, 'keys': [bad]}).status_code, 400, bad)
        self.assertEqual(self.post({'endpoint': sub.endpoint, 'keys': []}).status_code, 400)
        self.assertEqual(self.post({'endpoint': 'https://fcm.googleapis.com/fcm/send/unknown',
                                    'keys': [self.key]}).status_code, 404)

    def test_only_the_latest_seen_keys_are_kept(self):
        sub = self.resident(seen_keys=[f'{i:08d}-0000-0000-0000-000000000000:Red' for i in range(30)])
        self.post({'endpoint': sub.endpoint, 'keys': [self.key]})
        sub.refresh_from_db()
        self.assertEqual(len(sub.seen_keys), 30)
        self.assertEqual(sub.seen_keys[-1], self.key)
        self.assertNotIn('00000000-0000-0000-0000-000000000000:Red', sub.seen_keys)

    def test_the_seen_endpoint_has_its_own_throttle(self):
        self.assertIn('push-seen', settings.REST_FRAMEWORK['DEFAULT_THROTTLE_RATES'])
