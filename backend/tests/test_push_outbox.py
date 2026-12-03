from datetime import timedelta
from itertools import count
from unittest import mock

from django.core.cache import cache
from django.db import DatabaseError, transaction
from django.test import TestCase, override_settings
from django.utils import timezone
from pywebpush import WebPushException

from apps.notifications.models import Notification
from apps.push import outbox
from apps.push.models import PushMessage, PushSubscription
from apps.push.outbox import queue_push, send_message
from tests.fire_setup import FireSetupMixin

_n = count(1)
ON = dict(VAPID_PUBLIC_KEY='pub', VAPID_PRIVATE_KEY='priv', VAPID_SUBJECT='mailto:alerts@example.com',
          PUSH_SEND_INLINE=True)


def failure(status):
    response = mock.Mock(status_code=status)
    return WebPushException('push failed', response=response)


@override_settings(**ON)
class PushOutboxTests(FireSetupMixin, TestCase):
    def setUp(self):
        super().setUp()
        patcher = mock.patch('apps.push.outbox.webpush')
        self.webpush = patcher.start()
        self.addCleanup(patcher.stop)

    def sub(self, **kw):
        n = next(_n)
        kw.setdefault('endpoint', f'https://fcm.googleapis.com/fcm/send/{n}')
        return PushSubscription.objects.create(p256dh=f'p256dh-secret-{n}', auth=f'auth-secret-{n}', **kw)

    def resident(self, barangays=(), all_city=False, types=()):
        return self.sub(barangay_ids=[b.id for b in barangays], all_city=all_city,
                        hazard_type_ids=[t.id for t in types])

    def staff(self, user):
        return self.sub(user=user)

    def sent_endpoints(self):
        return {c.kwargs['subscription_info']['endpoint'] for c in self.webpush.call_args_list}

    def queue(self, **kw):
        payload = {'title': 'EXTREME Fire alert', 'body': 'Home', 'severity': 'Red'}
        with self.captureOnCommitCallbacks(execute=True):
            return queue_push('alert', payload, **kw)

    def test_nothing_is_sent_before_commit(self):
        self.staff(self.reporter)
        with self.captureOnCommitCallbacks() as callbacks:
            msg = queue_push('alert', {'title': 't', 'severity': 'Orange'}, staff_users=[self.reporter])
            self.assertIsNotNone(msg)
            self.webpush.assert_not_called()
        for callback in callbacks:
            callback()
        self.assertEqual(self.webpush.call_count, 1)
        kwargs = self.webpush.call_args.kwargs
        self.assertEqual(kwargs['ttl'], 43200)
        self.assertEqual(kwargs['timeout'], 10)
        self.assertEqual(kwargs['headers'], {'Urgency': 'high'})
        self.assertEqual(kwargs['vapid_private_key'], 'priv')

    def test_urgency_is_normal_below_orange(self):
        self.staff(self.reporter)
        with self.captureOnCommitCallbacks(execute=True):
            queue_push('alert', {'title': 't', 'severity': 'Green'}, staff_users=[self.reporter])
        self.assertEqual(self.webpush.call_args.kwargs['headers'], {'Urgency': 'normal'})

    def test_a_rolled_back_alert_queues_nothing(self):
        self.staff(self.reporter)
        with self.captureOnCommitCallbacks(execute=True):
            try:
                with transaction.atomic():
                    queue_push('alert', {'title': 't'}, staff_users=[self.reporter])
                    raise RuntimeError('alert failed')
            except RuntimeError:
                pass
        self.assertEqual(PushMessage.objects.count(), 0)
        self.webpush.assert_not_called()

    def test_a_broken_push_table_never_breaks_the_alert(self):
        # An overlong kind is a real DataError inside the real savepoint.
        with self.assertLogs('apps.push', 'ERROR'):
            with transaction.atomic():
                result = queue_push('x' * 50, {'title': 't'}, staff_users=[self.reporter])
                Notification.objects.create(recipient=self.reporter, content='Alert')
        self.assertIsNone(result)
        self.assertEqual(Notification.objects.filter(recipient=self.reporter).count(), 1)
        self.assertEqual(PushMessage.objects.count(), 0)

    def test_a_server_side_error_never_counts_against_a_device(self):
        sub = self.resident([self.home])
        self.webpush.side_effect = RuntimeError('bad vapid key')
        msg = self.queue(barangays=[self.home])
        msg.refresh_from_db()
        sub.refresh_from_db()
        self.assertEqual(sub.failures, 0)
        self.assertEqual(msg.failed, 1)
        self.assertIsNotNone(msg.sent_at)

    def test_a_thread_that_cannot_start_never_breaks_the_alert(self):
        msg = PushMessage.objects.create(kind='alert', payload={'title': 't'})
        with override_settings(PUSH_SEND_INLINE=False), \
                mock.patch('apps.push.outbox.threading.Thread.start', side_effect=RuntimeError('no threads')):
            with self.assertLogs('apps.push', 'ERROR'):
                outbox.start_sending(msg.id)
        msg.refresh_from_db()
        self.assertIsNone(msg.sent_at)

    def test_no_barangay_and_no_type_reaches_every_resident(self):
        subs = [self.resident([self.home]), self.resident([self.next]), self.resident(all_city=True)]
        self.queue(barangays=[], hazard_type=None)
        self.assertEqual(self.sent_endpoints(), {s.endpoint for s in subs})

    def test_push_off_queues_nothing(self):
        with override_settings(VAPID_PUBLIC_KEY='', VAPID_PRIVATE_KEY=''):
            self.assertIsNone(queue_push('alert', {'title': 't'}, staff_users=[self.reporter]))
        self.assertEqual(PushMessage.objects.count(), 0)

    def test_staff_get_it_by_account_and_only_while_active(self):
        mine = self.staff(self.reporter)
        self.staff(self.neighbour)
        gone = self.staff(self.officer)
        self.officer.is_active = False
        self.officer.save()
        self.queue(staff_users=[self.reporter, self.officer])
        self.assertEqual(self.sent_endpoints(), {mine.endpoint})
        self.assertNotIn(gone.endpoint, self.sent_endpoints())

    def test_residents_get_it_by_barangay_all_city_and_type(self):
        first = self.resident([self.home])
        self.resident([self.next])
        third = self.resident(all_city=True)
        self.resident([self.home], types=[self.flood])
        self.queue(barangays=[self.home], hazard_type=self.fire)
        self.assertEqual(self.sent_endpoints(), {first.endpoint, third.endpoint})

    def test_staff_and_resident_targeting_never_cross(self):
        staff_sub = self.sub(user=self.reporter, barangay_ids=[self.home.id], all_city=True)
        resident = self.resident([self.home])
        self.queue(barangays=[self.home], hazard_type=self.fire)
        self.assertEqual(self.sent_endpoints(), {resident.endpoint})
        self.webpush.reset_mock()
        self.queue(staff_users=[self.reporter], barangays=[self.next], hazard_type=self.fire)
        self.assertEqual(self.sent_endpoints(), {staff_sub.endpoint})

    def test_a_zone_with_no_known_barangay_reaches_every_resident(self):
        subs = [self.resident([self.home]), self.resident([self.next]), self.resident(all_city=True)]
        self.queue(barangays=[], hazard_type=self.fire)
        self.assertEqual(self.sent_endpoints(), {s.endpoint for s in subs})

    def test_results_are_counted_and_dead_subscriptions_removed(self):
        ok, dead, broken = (self.resident([self.home]) for _ in range(3))
        order = {ok.endpoint: None, dead.endpoint: failure(410), broken.endpoint: failure(500)}

        def fake(**kw):
            error = order[kw['subscription_info']['endpoint']]
            if error:
                raise error
            return mock.Mock(status_code=201)

        self.webpush.side_effect = fake
        with self.assertLogs('apps.push', 'DEBUG') as logs:
            msg = self.queue(barangays=[self.home], hazard_type=self.fire)
        msg.refresh_from_db()
        self.assertEqual((msg.delivered, msg.removed, msg.failed), (1, 1, 1))
        self.assertIsNotNone(msg.sent_at)
        self.assertFalse(PushSubscription.objects.filter(pk=dead.pk).exists())
        broken.refresh_from_db()
        self.assertEqual(broken.failures, 1)
        ok.refresh_from_db()
        self.assertIsNotNone(ok.last_sent_at)
        text = '\n'.join(logs.output)
        self.assertIn('fcm.googleapis.com', text)
        for sub in (ok, dead, broken):
            self.assertNotIn(sub.endpoint, text)
            self.assertNotIn(sub.p256dh, text)
            self.assertNotIn(sub.auth, text)
        self.assertNotIn('priv', text)

    def test_a_success_resets_the_failure_count(self):
        sub = self.resident([self.home])
        sub.failures = 7
        sub.save()
        self.queue(barangays=[self.home])
        sub.refresh_from_db()
        self.assertEqual(sub.failures, 0)

    def test_twenty_failures_delete_a_subscription(self):
        sub = self.resident([self.home])
        sub.failures = 19
        sub.save()
        self.webpush.side_effect = failure(500)
        msg = self.queue(barangays=[self.home])
        self.assertFalse(PushSubscription.objects.filter(pk=sub.pk).exists())
        msg.refresh_from_db()
        self.assertEqual(msg.failed, 1)

    def test_a_claimed_message_is_not_sent_twice(self):
        self.resident([self.home])
        msg = PushMessage.objects.create(kind='alert', payload={'title': 't'}, claimed_at=timezone.now())
        send_message(msg.id)
        self.webpush.assert_not_called()
        msg.refresh_from_db()
        self.assertEqual(msg.attempts, 0)
        self.assertIsNone(msg.sent_at)

    def test_a_stale_claim_is_taken_over_and_a_sent_message_is_left_alone(self):
        self.resident([self.home])
        stale = PushMessage.objects.create(kind='alert', payload={'title': 't'},
                                           claimed_at=timezone.now() - outbox.RETRY_AFTER - timedelta(seconds=1))
        send_message(stale.id)
        stale.refresh_from_db()
        self.assertEqual(stale.attempts, 1)
        self.assertIsNotNone(stale.sent_at)
        self.webpush.reset_mock()
        send_message(stale.id)
        self.webpush.assert_not_called()

    def test_an_exception_is_logged_and_the_row_stays_unsent(self):
        self.resident([self.home])
        msg = PushMessage.objects.create(kind='alert', payload={'title': 't'})
        with mock.patch('apps.push.outbox.targets', side_effect=RuntimeError('boom')):
            with self.assertLogs('apps.push', 'ERROR'):
                send_message(msg.id)
        msg.refresh_from_db()
        self.assertIsNone(msg.sent_at)
        self.assertIn('boom', msg.last_error)

    def test_a_test_push_goes_only_to_its_subscription(self):
        mine = self.resident([self.home])
        self.resident([self.home])
        with self.captureOnCommitCallbacks(execute=True):
            queue_push('test', {'title': 't'}, subscription=mine)
        self.assertEqual(self.sent_endpoints(), {mine.endpoint})

    def test_a_delayed_push_waits_in_the_thread_but_not_inline(self):
        self.resident([self.home])
        events = []

        class FakeThread:
            def __init__(self, target, daemon=None, **kw):
                self.target = target
                self.daemon = daemon

            def start(self):
                self.target()

        self.webpush.side_effect = lambda **kw: events.append('webpush')
        with override_settings(PUSH_SEND_INLINE=False), \
                mock.patch('apps.push.outbox.threading', mock.Mock(Thread=FakeThread)), \
                mock.patch('apps.push.outbox.connection'), \
                mock.patch('apps.push.outbox.time.sleep', side_effect=lambda s: events.append(('sleep', s))):
            with self.captureOnCommitCallbacks(execute=True):
                queue_push('alert', {'title': 't'}, barangays=[self.home], delay_seconds=5)
        # Then each reminder's thread waits for its time (2, 4 and 6 minutes);
        # with the clock not moved on, none of them is due, so none is sent
        self.assertEqual(events, [('sleep', 5), 'webpush', ('sleep', 120.0), ('sleep', 240.0), ('sleep', 360.0)])

        events.clear()
        with mock.patch('apps.push.outbox.time.sleep', side_effect=lambda s: events.append(('sleep', s))):
            with self.captureOnCommitCallbacks(execute=True):
                queue_push('alert', {'title': 't'}, barangays=[self.home], delay_seconds=5)
        self.assertEqual(events, ['webpush'])


@override_settings(**ON)
class RetryTests(FireSetupMixin, TestCase):
    def setUp(self):
        super().setUp()
        patcher = mock.patch('apps.push.outbox.webpush')
        self.webpush = patcher.start()
        self.addCleanup(patcher.stop)
        cache.delete('geoalert:release-check')
        n = next(_n)
        PushSubscription.objects.create(
            endpoint=f'https://fcm.googleapis.com/fcm/send/retry-{n}',
            p256dh='p', auth='a', all_city=True)

    def message(self, age, **kw):
        msg = PushMessage.objects.create(kind='alert', payload={'title': 't', 'severity': 'Red'}, **kw)
        PushMessage.objects.filter(pk=msg.pk).update(created_at=timezone.now() - age)
        msg.refresh_from_db()
        return msg

    def test_an_unsent_message_is_retried_after_two_minutes(self):
        old = self.message(timedelta(minutes=3))
        young = self.message(timedelta(minutes=1))
        started = outbox.retry_unsent_pushes()
        self.assertEqual(started, 1)
        self.assertEqual(self.webpush.call_count, 1)
        old.refresh_from_db()
        young.refresh_from_db()
        self.assertIsNotNone(old.sent_at)
        self.assertIsNone(young.sent_at)

    def test_retries_give_up_after_five_attempts_or_six_hours(self):
        tried = self.message(timedelta(minutes=10), attempts=5)
        stale = self.message(timedelta(hours=7))
        with self.assertLogs('apps.push', 'ERROR') as logs:
            started = outbox.retry_unsent_pushes()
        self.assertEqual(started, 0)
        self.webpush.assert_not_called()
        self.assertEqual(len(logs.records), 2)
        for msg in (tried, stale):
            msg.refresh_from_db()
            self.assertEqual(msg.last_error, 'gave up')
            self.assertIsNotNone(msg.sent_at)

    def test_a_row_being_sent_right_now_is_not_given_up(self):
        busy = self.message(timedelta(hours=7), claimed_at=timezone.now() - timedelta(seconds=10))
        outbox.retry_unsent_pushes()
        busy.refresh_from_db()
        self.assertIsNone(busy.sent_at)
        self.assertEqual(busy.last_error, '')
        self.webpush.assert_not_called()

    def test_a_backlog_is_retried_a_few_at_a_time_oldest_first(self):
        ages = [10, 50, 20, 40, 30]
        rows = {a: self.message(timedelta(minutes=a)) for a in ages}
        started = outbox.retry_unsent_pushes()
        self.assertEqual(started, outbox.MAX_RETRIES_PER_RUN)
        sent = {a for a, m in rows.items() if PushMessage.objects.get(pk=m.pk).sent_at}
        self.assertEqual(sent, {50, 40, 30})

    def test_the_map_request_runs_the_retry(self):
        from apps.hazards.alerts import release_overdue_quietly
        with mock.patch('apps.push.outbox.retry_unsent_pushes') as retry:
            release_overdue_quietly()
            retry.assert_called_once()
        cache.delete('geoalert:release-check')
        with mock.patch('apps.push.outbox.retry_unsent_pushes', side_effect=RuntimeError('boom')), \
                mock.patch('apps.hazards.alerts.nudge_stale_zones') as nudge, \
                self.assertLogs('apps.hazards.alerts', 'ERROR'):
            self.assertEqual(release_overdue_quietly(), 0)
            nudge.assert_called_once()
