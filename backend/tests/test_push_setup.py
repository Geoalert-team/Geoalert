import base64
from io import StringIO

from django.core.management import call_command
from django.db import IntegrityError, transaction
from django.test import TestCase, override_settings

from apps.push import config
from apps.push.config import push_enabled
from apps.push.models import PushSubscription


def _b64decode(value):
    return base64.urlsafe_b64decode(value + '=' * (-len(value) % 4))


class PushSetupTests(TestCase):
    def test_push_is_off_without_keys(self):
        with override_settings(VAPID_PUBLIC_KEY='', VAPID_PRIVATE_KEY=''):
            self.assertFalse(push_enabled())

    def test_push_is_on_with_both_keys(self):
        with override_settings(VAPID_PUBLIC_KEY='a', VAPID_PRIVATE_KEY='b', VAPID_SUBJECT='mailto:alerts@example.com'):
            self.assertTrue(push_enabled())

    def test_push_is_on_with_an_https_subject_or_site_url(self):
        with override_settings(VAPID_PUBLIC_KEY='a', VAPID_PRIVATE_KEY='b', VAPID_SUBJECT='https://geoalert.example'):
            self.assertTrue(push_enabled())
        # No subject: the site's https URL stands in
        with override_settings(VAPID_PUBLIC_KEY='a', VAPID_PRIVATE_KEY='b', VAPID_SUBJECT='',
                               FRONTEND_URL='https://geoalert.example'):
            self.assertTrue(push_enabled())

    def test_a_subject_apple_would_refuse_turns_push_off_and_is_logged_once(self):
        # Apple answers 403 to every push with such a subject, and each refusal
        # counts against the device until its subscription is deleted
        config._bad_subject_logged = False
        self.addCleanup(setattr, config, '_bad_subject_logged', False)
        bad = [
            dict(VAPID_SUBJECT='alerts@example.com'),
            dict(VAPID_SUBJECT='http://geoalert.example'),
            dict(VAPID_SUBJECT='', FRONTEND_URL='http://localhost:3000'),
        ]
        with self.assertLogs('apps.push', level='ERROR') as logs:
            for extra in bad:
                with override_settings(VAPID_PUBLIC_KEY='a', VAPID_PRIVATE_KEY='b', **extra):
                    self.assertFalse(push_enabled(), extra)
        self.assertEqual(len(logs.records), 1)
        self.assertIn('mailto: or https://', logs.output[0])

    def test_a_bad_subject_makes_the_key_endpoint_say_off(self):
        with override_settings(VAPID_PUBLIC_KEY='a', VAPID_PRIVATE_KEY='b', VAPID_SUBJECT='alerts@example.com'), \
                self.assertLogs('apps.push', level='ERROR'):
            config._bad_subject_logged = False
            self.addCleanup(setattr, config, '_bad_subject_logged', False)
            r = self.client.get('/api/push/key/')
        self.assertEqual(r.json(), {'enabled': False, 'public_key': ''})

    def test_make_vapid_keys_prints_a_usable_pair(self):
        out = StringIO()
        call_command('make_vapid_keys', stdout=out)
        lines = dict(
            line.split('=', 1) for line in out.getvalue().splitlines() if '=' in line
        )
        self.assertIn('VAPID_PUBLIC_KEY', lines)
        self.assertIn('VAPID_PRIVATE_KEY', lines)
        public = _b64decode(lines['VAPID_PUBLIC_KEY'])
        self.assertEqual(len(public), 65)
        self.assertEqual(public[0], 0x04)
        self.assertEqual(len(_b64decode(lines['VAPID_PRIVATE_KEY'])), 32)

    def test_a_subscription_endpoint_is_unique(self):
        endpoint = 'https://fcm.googleapis.com/fcm/send/abc'
        PushSubscription.objects.create(endpoint=endpoint, p256dh='k', auth='a')
        with self.assertRaises(IntegrityError):
            with transaction.atomic():
                PushSubscription.objects.create(endpoint=endpoint, p256dh='k2', auth='a2')
