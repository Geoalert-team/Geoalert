"""
The push subscription API (apps/push/views.py): the public key, subscribe
(resident picks or a signed-in account), unsubscribe, and the test push.
"""
import base64
from unittest import mock

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from django.core.cache import cache
from django.test import Client, TestCase, override_settings

from apps.accounts.models import Role, User
from apps.barangays.models import Barangay
from apps.hazards.models import HazardType
from apps.push.models import PushMessage, PushSubscription
from apps.push.serializers import valid_push_endpoint

LOCMEM = {'default': {'BACKEND': 'django.core.cache.backends.locmem.LocMemCache'}}
# Push is on only with both keys and a mailto: or https:// subject
KEYS_ON = dict(VAPID_PUBLIC_KEY='pub-key', VAPID_PRIVATE_KEY='priv-key', VAPID_SUBJECT='mailto:alerts@example.com')
ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc123'


def b64(raw):
    return base64.urlsafe_b64encode(raw).decode().rstrip('=')


# A real uncompressed P-256 public key, like a browser's
P256DH = b64(ec.generate_private_key(ec.SECP256R1()).public_key().public_bytes(
    serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint))
AUTH = b64(bytes(range(16)))


def body(endpoint=ENDPOINT, **extra):
    data = {'endpoint': endpoint, 'keys': {'p256dh': P256DH, 'auth': AUTH},
            'barangays': [], 'hazard_types': [], 'all_city': False}
    data.update(extra)
    return data


@override_settings(CACHES=LOCMEM)
class PushApiBase(TestCase):
    def setUp(self):
        cache.clear()
        self.client = Client()
        self.brgy = Barangay.objects.create(name='Push Test Barangay')
        self.hz = HazardType.objects.create(name='Push Test Hazard')

    def post(self, data, client=None):
        return (client or self.client).post(
            '/api/push/subscriptions/', data, content_type='application/json')

    def login_staff(self):
        role, _ = Role.objects.get_or_create(name='DRRMO_Officer')
        user = User.objects.create_user(
            email='staff-push@example.com', password='Correct-horse-9', full_name='Push Staff', role=role)
        c = Client()
        c.force_login(user)
        return user, c


@override_settings(CACHES=LOCMEM)
class KeyTests(TestCase):
    def test_key_says_disabled_without_keys(self):
        with override_settings(VAPID_PUBLIC_KEY='', VAPID_PRIVATE_KEY=''):
            r = self.client.get('/api/push/key/')
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json(), {'enabled': False, 'public_key': ''})

    def test_key_is_given_when_on(self):
        with override_settings(**KEYS_ON):
            r = self.client.get('/api/push/key/')
        self.assertEqual(r.json(), {'enabled': True, 'public_key': 'pub-key'})

    def test_subscribing_is_503_when_off(self):
        with override_settings(VAPID_PUBLIC_KEY='', VAPID_PRIVATE_KEY=''):
            r = self.client.post('/api/push/subscriptions/', body(all_city=True),
                                 content_type='application/json')
        self.assertEqual(r.status_code, 503)


@override_settings(**KEYS_ON)
class SubscribeTests(PushApiBase):
    def test_resident_subscribes_with_picks(self):
        r = self.post(body(barangays=[self.brgy.id], hazard_types=[self.hz.id]))
        self.assertEqual(r.status_code, 201)
        sub = PushSubscription.objects.get(endpoint=ENDPOINT)
        self.assertIsNone(sub.user)
        self.assertEqual(sub.barangay_ids, [self.brgy.id])
        self.assertEqual(sub.hazard_type_ids, [self.hz.id])
        self.assertFalse(sub.all_city)
        self.assertEqual((sub.p256dh, sub.auth), (P256DH, AUTH))

    def test_signed_in_staff_subscription_links_to_the_account_and_drops_picks(self):
        user, c = self.login_staff()
        r = self.post(body(barangays=[self.brgy.id], hazard_types=[self.hz.id], all_city=True), c)
        self.assertEqual(r.status_code, 201)
        sub = PushSubscription.objects.get(endpoint=ENDPOINT)
        self.assertEqual(sub.user_id, user.id)
        self.assertEqual(sub.barangay_ids, [])
        self.assertEqual(sub.hazard_type_ids, [])
        self.assertFalse(sub.all_city)

    def test_signed_in_needs_no_picks(self):
        user, c = self.login_staff()
        self.assertEqual(self.post(body(), c).status_code, 201)

    def test_same_endpoint_updates_instead_of_duplicating(self):
        self.assertEqual(self.post(body(barangays=[self.brgy.id])).status_code, 201)
        user, c = self.login_staff()
        r = self.post(body(), c)
        self.assertEqual(r.status_code, 200)
        sub = PushSubscription.objects.get(endpoint=ENDPOINT)
        self.assertEqual(sub.user_id, user.id)
        self.assertEqual(sub.barangay_ids, [])
        # Signed out again: a resident, with new picks
        r = self.post(body(all_city=True))
        self.assertEqual(r.status_code, 200)
        self.assertEqual(PushSubscription.objects.filter(endpoint=ENDPOINT).count(), 1)
        sub = PushSubscription.objects.get(endpoint=ENDPOINT)
        self.assertIsNone(sub.user)
        self.assertTrue(sub.all_city)

    def test_refuses_endpoints_off_the_allowlist(self):
        bad = [
            'http://fcm.googleapis.com/x',
            'https://evil.example/x',
            'https://127.0.0.1/x',
            'https://localhost/x',
            'https://[::1]/x',
            'https://fcm.googleapis.com.evil.example/x',
            'https://fcm.googleapis.com@evil.example/x',
            'https://evil.example@fcm.googleapis.com/x',
            'https://evil.example\\@fcm.googleapis.com/x',
            'https://fcm.googleapis.com:8443/x',
            'https://fcm.googleapis.com./x',
            'https://FCM.googleapis.com.evil.example/x',
            'https://push.services.mozilla.com/x',
            'https://evil.com/.push.services.mozilla.com',
            'https://fcm.googleapis.com。evil.example/x',
            'https://fcm​.googleapis.com/x',
            'https://' + 'a' * 980 + '.fcm.googleapis.com/x',
            'https://fcm.googleapis.com/' + 'a' * 1001,
        ]
        for url in bad:
            with self.subTest(url=url[:60]):
                r = self.post(body(url, all_city=True))
                self.assertEqual(r.status_code, 400)
        self.assertEqual(PushSubscription.objects.count(), 0)

    def test_allowlist_accepts_the_real_services(self):
        for url in ['https://fcm.googleapis.com/fcm/send/x',
                    'https://updates.push.services.mozilla.com/wpush/v2/x',
                    'https://web.push.apple.com/x',
                    'https://wns2-par02p.notify.windows.com/w/?token=x',
                    'HTTPS://FCM.GOOGLEAPIS.COM/x']:
            with self.subTest(url=url):
                self.assertTrue(valid_push_endpoint(url))
        self.assertFalse(valid_push_endpoint(None))
        self.assertFalse(valid_push_endpoint(5))

    def test_refuses_bad_keys_and_unknown_barangays(self):
        cases = [
            body(keys={'p256dh': b64(bytes(64)), 'auth': AUTH}, all_city=True),
            body(keys={'p256dh': P256DH, 'auth': b64(bytes(15))}, all_city=True),
            body(keys={'p256dh': 'not base64!!', 'auth': AUTH}, all_city=True),
            body(keys={'p256dh': P256DH + '+/', 'auth': AUTH}, all_city=True),
            body(keys={'auth': AUTH}, all_city=True),
            body(keys={'p256dh': b64(b'' + b'' * 64), 'auth': AUTH}, all_city=True),
            body(barangays=[self.brgy.id + 9999]),
            body(hazard_types=[self.hz.id + 9999], all_city=True),
        ]
        for data in cases:
            with self.subTest(data=str(data)[:80]):
                self.assertEqual(self.post(data).status_code, 400)
        self.assertEqual(PushSubscription.objects.count(), 0)

    def test_a_key_that_is_not_a_real_p256_point_is_refused(self):
        # 65 bytes with the uncompressed marker, but not on the curve
        fake = b64(b'' + b'' * 64)
        r = self.post(body(keys={'p256dh': fake, 'auth': AUTH}, all_city=True))
        self.assertEqual(r.status_code, 400)
        self.assertIn('p256dh', r.json()['keys'])
        self.assertEqual(PushSubscription.objects.count(), 0)

    def test_forged_forwarded_for_does_not_dodge_the_subscribe_throttle(self):
        for i in range(30):
            r = self.client.post('/api/push/subscriptions/', body(all_city=True),
                                 content_type='application/json',
                                 HTTP_X_FORWARDED_FOR=f'10.9.{i}.1')
            self.assertIn(r.status_code, (200, 201))
        r = self.client.post('/api/push/subscriptions/', body(all_city=True),
                             content_type='application/json',
                             HTTP_X_FORWARDED_FOR='10.9.99.1')
        self.assertEqual(r.status_code, 429)

    def test_resident_needs_a_barangay_or_all_city(self):
        self.assertEqual(self.post(body()).status_code, 400)
        self.assertEqual(self.post(body(all_city=True)).status_code, 201)

    def test_delete_removes_the_subscription(self):
        self.post(body(all_city=True))
        r = self.client.delete('/api/push/subscriptions/', {'endpoint': ENDPOINT},
                               content_type='application/json')
        self.assertEqual(r.status_code, 204)
        self.assertEqual(PushSubscription.objects.count(), 0)
        again = self.client.delete('/api/push/subscriptions/', {'endpoint': ENDPOINT},
                                   content_type='application/json')
        self.assertEqual(again.status_code, 204)

    def test_subscribing_is_throttled(self):
        for _ in range(30):
            self.assertIn(self.post(body(all_city=True)).status_code, (200, 201))
        self.assertEqual(self.post(body(all_city=True)).status_code, 429)


@override_settings(PUSH_SEND_INLINE=True, **KEYS_ON)
class TestPushTests(PushApiBase):
    def post_test(self, endpoint=ENDPOINT, delay_seconds=0, **headers):
        return self.client.post('/api/push/subscriptions/test/',
                                {'endpoint': endpoint, 'delay_seconds': delay_seconds},
                                content_type='application/json', **headers)

    def test_test_push_reaches_only_that_device(self):
        self.post(body(all_city=True))
        other = 'https://fcm.googleapis.com/fcm/send/other'
        self.post(body(other, all_city=True))
        with mock.patch('apps.push.outbox.webpush') as wp,                 self.captureOnCommitCallbacks(execute=True):
            r = self.post_test(delay_seconds=0)
        self.assertEqual(r.status_code, 202)
        self.assertEqual(wp.call_count, 1)
        self.assertEqual(wp.call_args.kwargs['subscription_info']['endpoint'], ENDPOINT)
        msg = PushMessage.objects.get()
        self.assertEqual(msg.kind, 'test')
        self.assertEqual(msg.payload['title'], 'GeoAlert test alert')
        self.assertEqual(msg.payload['body'], 'Alerts are working on this device.')
        self.assertEqual(msg.payload['alarm']['sound'], 'Green')
        self.assertTrue(msg.payload['alarm']['key'].startswith('test:'))

    def test_unknown_endpoint_is_404(self):
        with mock.patch('apps.push.outbox.webpush') as wp:
            r = self.post_test('https://fcm.googleapis.com/fcm/send/nobody')
        self.assertEqual(r.status_code, 404)
        wp.assert_not_called()

    def test_delay_is_passed_and_limited(self):
        self.post(body(all_city=True))
        with mock.patch('apps.push.views.queue_push') as q:
            self.assertEqual(self.post_test(delay_seconds=12).status_code, 202)
        self.assertEqual(q.call_args.kwargs['delay_seconds'], 12)
        self.assertEqual(self.post_test(delay_seconds=31).status_code, 400)
        self.assertEqual(self.post_test(delay_seconds=-1).status_code, 400)

    def test_forged_forwarded_for_does_not_dodge_the_test_throttle(self):
        self.post(body(all_city=True))
        with mock.patch('apps.push.outbox.webpush'), self.captureOnCommitCallbacks(execute=True):
            codes = [self.post_test(HTTP_X_FORWARDED_FOR=f'10.8.{i}.1').status_code
                     for i in range(21)]
        self.assertEqual(codes, [202] * 20 + [429])

    def test_the_counts_live_in_the_security_cache(self):
        locmem = 'django.core.cache.backends.locmem.LocMemCache'
        sec = {'default': {'BACKEND': locmem, 'LOCATION': 'push-default'},
               'security': {'BACKEND': locmem, 'LOCATION': 'push-security'}}
        with override_settings(CACHES=sec):
            from django.core.cache import caches
            caches['security'].clear()
            caches['default'].clear()
            self.post(body(all_city=True))
            self.assertTrue(any('throttle_push-subscribe' in k for k in caches['security']._cache))
            self.assertFalse(any('throttle_push-subscribe' in k for k in caches['default']._cache))

    def test_test_push_is_throttled(self):
        self.post(body(all_city=True))
        with mock.patch('apps.push.outbox.webpush'),                 self.captureOnCommitCallbacks(execute=True):
            for _ in range(20):
                self.assertEqual(self.post_test().status_code, 202)
            self.assertEqual(self.post_test().status_code, 429)


@override_settings(**KEYS_ON)
class StatusTests(PushApiBase):
    """The panel says "On" only when the server has the subscription."""

    def status(self, endpoint=ENDPOINT, client=None):
        r = (client or self.client).post('/api/push/subscriptions/status/', {'endpoint': endpoint},
                                         content_type='application/json')
        self.assertEqual(r.status_code, 200)
        return r.json()

    def test_unknown_endpoint_is_not_subscribed(self):
        self.assertEqual(self.status(), {'subscribed': False, 'staff': False, 'yours': False})

    def test_resident_subscription_is_known_and_not_staff(self):
        self.post(body(all_city=True))
        self.assertEqual(self.status(), {'subscribed': True, 'staff': False, 'yours': False})

    def test_staff_subscription_is_yours_only_for_its_account(self):
        user, c = self.login_staff()
        self.assertEqual(self.post(body(), client=c).status_code, 201)
        self.assertEqual(self.status(client=c), {'subscribed': True, 'staff': True, 'yours': True})
        # Signed out, or another browser asking: still staff, not yours
        self.assertEqual(self.status(), {'subscribed': True, 'staff': True, 'yours': False})

    def test_a_dropped_subscription_reads_as_off(self):
        self.post(body(all_city=True))
        PushSubscription.objects.all().delete()
        self.assertFalse(self.status()['subscribed'])

    def test_endpoint_is_required(self):
        r = self.client.post('/api/push/subscriptions/status/', {}, content_type='application/json')
        self.assertEqual(r.status_code, 400)

    def test_status_is_throttled(self):
        for _ in range(120):
            self.status()
        r = self.client.post('/api/push/subscriptions/status/', {'endpoint': ENDPOINT},
                             content_type='application/json')
        self.assertEqual(r.status_code, 429)
