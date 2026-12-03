"""
The sign-in lockout's ladder (apps/accounts/lockout.py): every 5 wrong
passwords in a row lock the account, for 15 minutes, then 30, and the third
time block it until a System Administrator unlocks it. Counted per account,
whatever network the attempts come from. A correct sign-in starts the count
again, a lock that ran out a day ago is forgotten, a reset by email lifts a
timed lock and a block alike (only the owner can open it), and unknown
emails climb the same ladder.
"""
from datetime import datetime, timedelta, timezone as dt_timezone

from django.core.cache import cache
from django.test import Client, SimpleTestCase, TestCase, override_settings
from django.utils import timezone

from apps.accounts import lockout
from apps.accounts.models import Role, User
from apps.admin_dashboard.models import AuditLog
from apps.admin_dashboard.serializers import UserListSerializer
from apps.notifications.models import Notification

PASSWORD = 'Correct-horse-9'
LOCMEM = {'default': {'BACKEND': 'django.core.cache.backends.locmem.LocMemCache'}}
NOW = datetime(2026, 12, 2, 8, 0, tzinfo=dt_timezone.utc)


class LadderTests(SimpleTestCase):
    """lockout.step with the defaults: 5 per round, 15 minutes first."""

    def setUp(self):
        from unittest import mock
        patches = [mock.patch.object(lockout, 'max_failed_logins', return_value=5),
                   mock.patch.object(lockout, 'lock_minutes', return_value=15)]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def climb(self, times, count=0, until=None, now=NOW):
        outcomes = []
        for _ in range(times):
            count, until, outcome = lockout.step(count, until, now)
            outcomes.append(outcome)
        return count, until, outcomes

    def test_fifteen_minutes_then_thirty_then_blocked(self):
        count, until, outcomes = self.climb(5)
        self.assertEqual(outcomes, [None] * 4 + [('locked', 15)])
        self.assertEqual(until, NOW + timedelta(minutes=15))
        # The lock runs out; the next round needs five new mistakes, and is longer
        later = until + timedelta(minutes=1)
        count, until, outcomes = self.climb(5, count, until, later)
        self.assertEqual(outcomes, [None] * 4 + [('locked', 30)])
        self.assertEqual((count, until), (10, later + timedelta(minutes=30)))
        count, until, outcomes = self.climb(5, count, until, until + timedelta(minutes=1))
        self.assertEqual(outcomes[-1], ('blocked', None))
        self.assertTrue(lockout.is_blocked_until(until))

    def test_a_lock_that_ran_out_a_day_ago_is_forgotten(self):
        count, until, _ = self.climb(5)
        count, until, outcomes = self.climb(5, count, until, until + timedelta(days=1, minutes=1))
        self.assertEqual(outcomes[-1], ('locked', 15))
        self.assertEqual(count, 5)

    def test_the_lock_doubles_whatever_the_first_is_set_to(self):
        lockout.lock_minutes.return_value = 10
        self.assertEqual([lockout.round_minutes(n) for n in (1, 2, 3)], [10, 20, None])

    def test_what_a_locked_and_a_blocked_account_are_told(self):
        self.assertEqual(lockout.refusal(NOW + timedelta(minutes=29, seconds=10), NOW)['error'],
                         'Account locked. Try again in 30 minutes.')
        self.assertEqual(lockout.refusal(NOW + timedelta(seconds=20), NOW)['error'],
                         'Account locked. Try again in 1 minute.')
        blocked = lockout.refusal(lockout.BLOCKED_UNTIL, NOW)
        self.assertEqual((blocked['error'], blocked['code']), (lockout.BLOCKED_MESSAGE, 'account_blocked'))


@override_settings(CACHES=LOCMEM)
class SignInLadderTests(TestCase):
    def setUp(self):
        cache.clear()
        self.user = User.objects.create_user(email='officer@test.ph', password=PASSWORD, full_name='Officer',
                                             role=Role.objects.get_or_create(name='DRRMO_Officer')[0])
        self.admin = User.objects.create_user(email='admin@test.ph', password=PASSWORD, full_name='Admin',
                                              role=Role.objects.get_or_create(name='System_Admin')[0])

    def sign_in(self, password, email=None, elsewhere=False):
        # elsewhere: another network than the one the wrong passwords came from
        extra = {'REMOTE_ADDR': '10.9.8.7'} if elsewhere else {}
        return Client().post('/api/auth/login/', {'email': email or self.user.email, 'password': password},
                             content_type='application/json', **extra)

    def wrong_round(self, email=None):
        return [self.sign_in('Wrong-pass-123', email) for _ in range(5)]

    def run_out(self):
        """The lock's time is up (moved back, as the clock would)."""
        User.objects.filter(pk=self.user.pk).update(locked_until=timezone.now() - timedelta(seconds=1))

    def clear_ip_count(self):
        # The per-address limit (20 from one network) is a separate guard. In
        # tests the security cache is the default one, so this clears it all.
        cache.clear()

    def test_three_rounds_lock_then_lock_longer_then_block(self):
        self.wrong_round()
        response = self.sign_in(PASSWORD)
        self.assertEqual((response.status_code, response.json()['error']),
                         (423, 'Account locked. Try again in 15 minutes.'))

        self.run_out()
        self.clear_ip_count()
        self.assertEqual([r.status_code for r in self.wrong_round()], [401] * 5)
        self.assertEqual(self.sign_in(PASSWORD).json()['error'], 'Account locked. Try again in 30 minutes.')

        self.run_out()
        self.clear_ip_count()
        self.wrong_round()
        self.user.refresh_from_db()
        self.assertTrue(lockout.is_blocked(self.user))
        # Even the right password is refused now, from any new device; on the
        # network the wrong passwords came from, every email is (networks.py)
        response = self.sign_in(PASSWORD, elsewhere=True)
        self.assertEqual((response.status_code, response.json()['code']), (423, 'account_blocked'))
        self.assertEqual(self.sign_in(PASSWORD).json()['code'], 'network_refused')
        self.assertTrue(AuditLog.objects.filter(action='ACCOUNT_BLOCKED').exists())
        notice = Notification.objects.get(recipient=self.admin)
        self.assertIn('Officer (officer@test.ph) was blocked after repeated failed sign-ins', notice.content)
        self.assertIn('resetting their password by email', notice.content)

    def test_a_correct_sign_in_starts_the_count_again(self):
        for _ in range(4):
            self.sign_in('Wrong-pass-123')
        self.assertEqual(self.sign_in(PASSWORD).status_code, 200)
        self.user.refresh_from_db()
        self.assertEqual((self.user.failed_login_count, self.user.locked_until), (0, None))

    def test_the_owner_unblocks_with_a_password_reset_by_email(self):
        from django.contrib.auth.tokens import default_token_generator
        from django.utils.encoding import force_bytes
        from django.utils.http import urlsafe_base64_encode
        User.objects.filter(pk=self.user.pk).update(failed_login_count=15, locked_until=lockout.BLOCKED_UNTIL)
        self.user.refresh_from_db()
        self.assertEqual(self.sign_in(PASSWORD).json()['error'], lockout.BLOCKED_MESSAGE)
        response = Client().post('/api/auth/password-reset/confirm/', {
            'uid': urlsafe_base64_encode(force_bytes(self.user.pk)),
            'token': default_token_generator.make_token(self.user),
            'new_password': 'Fresh-Harbor-2026',
        }, content_type='application/json')
        self.assertEqual(response.status_code, 200, response.content)
        self.user.refresh_from_db()
        self.assertEqual((self.user.failed_login_count, self.user.locked_until), (0, None))
        self.assertEqual(self.sign_in('Fresh-Harbor-2026').status_code, 200)

    def test_an_admin_unlocks_a_blocked_account(self):
        User.objects.filter(pk=self.user.pk).update(failed_login_count=15, locked_until=lockout.BLOCKED_UNTIL)
        self.user.refresh_from_db()
        self.assertEqual(UserListSerializer(self.user).data['lock_state'], 'blocked')
        admin = Client()
        admin.force_login(self.admin)
        url = f'/api/admin-dashboard/users/{self.user.id}/unlock/'
        # Nobody else can
        officer = Client()
        officer.force_login(User.objects.create_user(email='other@test.ph', password=PASSWORD, full_name='Other',
                                                     role=Role.objects.get(name='DRRMO_Officer')))
        self.assertEqual(officer.post(url).status_code, 403)
        self.assertEqual(admin.post(url).status_code, 200)
        self.user.refresh_from_db()
        self.assertEqual((self.user.failed_login_count, self.user.locked_until), (0, None))
        self.assertEqual(UserListSerializer(self.user).data['lock_state'], '')
        self.assertTrue(AuditLog.objects.filter(action='UNLOCK_ACCOUNT', details__contains='was blocked').exists())
        self.assertEqual(self.sign_in(PASSWORD).status_code, 200)

    def test_an_unknown_email_climbs_the_same_ladder(self):
        nobody = 'nobody@test.ph'
        self.wrong_round(nobody)
        self.assertEqual(self.sign_in('x', nobody).json()['error'], 'Account locked. Try again in 15 minutes.')
        # The unknown email's lock runs out the same way: move its clock back
        key = f'geoalert:login-fail:{nobody}'
        from apps.accounts.views import cache as security_cache
        count, _ = security_cache.get(key)
        for minutes in (30, None):
            self.clear_ip_count()
            security_cache.set(key, (count, timezone.now() - timedelta(seconds=1)), 3600)
            self.wrong_round(nobody)
            count, _ = security_cache.get(key)
            answer = self.sign_in('x', nobody, elsewhere=minutes is None).json()
            if minutes:
                self.assertEqual(answer['error'], f'Account locked. Try again in {minutes} minutes.')
            else:
                self.assertEqual(answer['code'], 'account_blocked')
                # and the network it came from is refused for every email
                self.assertEqual(self.sign_in(PASSWORD).json()['code'], 'network_refused')


@override_settings(CACHES=LOCMEM)
class TrustedDeviceTests(TestCase):
    """devices.py: the lock holds back unknown devices, never the owner's own."""

    def setUp(self):
        cache.clear()
        role = Role.objects.get_or_create(name='DRRMO_Officer')[0]
        self.user = User.objects.create_user(email='officer@test.ph', password=PASSWORD, full_name='Officer',
                                             role=role)
        self.other = User.objects.create_user(email='other@test.ph', password=PASSWORD, full_name='Other',
                                              role=role)
        self.owner = Client()      # the officer's own phone
        self.stranger = Client()   # someone else, anywhere

    def sign_in(self, client, password, user=None, **extra):
        return client.post('/api/auth/login/', {'email': (user or self.user).email, 'password': password},
                           content_type='application/json', **extra)

    def block(self):
        User.objects.filter(pk=self.user.pk).update(failed_login_count=15, locked_until=lockout.BLOCKED_UNTIL)

    def test_the_owners_device_still_signs_in_while_the_account_is_blocked(self):
        self.assertEqual(self.sign_in(self.owner, PASSWORD).status_code, 200)  # trusted from now on
        self.assertIn('geoalert_device', self.owner.cookies)
        # Someone else blocks it, round by round, from their own device
        for _ in range(3):
            User.objects.filter(pk=self.user.pk).update(locked_until=timezone.now() - timedelta(seconds=1))
            cache.clear()  # the per-network limit is a separate guard
            for _ in range(5):
                self.sign_in(self.stranger, 'Wrong-pass-123')
        self.user.refresh_from_db()
        self.assertTrue(lockout.is_blocked(self.user))
        self.assertEqual(self.sign_in(Client(), PASSWORD, REMOTE_ADDR='10.9.8.7').json()['code'],
                         'account_blocked')
        self.assertEqual(self.sign_in(self.stranger, PASSWORD).json()['code'], 'network_refused')
        # The owner on their own phone isn't kept out, even on the stranger's
        # network, and the block stays for everyone else
        self.assertEqual(self.sign_in(self.owner, PASSWORD).status_code, 200)
        self.user.refresh_from_db()
        self.assertTrue(lockout.is_blocked(self.user))
        self.assertEqual(self.sign_in(Client(), PASSWORD, REMOTE_ADDR='10.9.8.7').status_code, 423)

    def test_wrong_passwords_on_a_trusted_device_untrust_it_for_good(self):
        self.sign_in(self.owner, PASSWORD)
        self.block()
        for _ in range(5):
            self.assertEqual(self.sign_in(self.owner, 'Wrong-pass-123').status_code, 401)
        self.user.refresh_from_db()
        self.assertEqual(self.user.failed_login_count, 15)  # counted on the device, not the account
        self.assertTrue(AuditLog.objects.filter(action='DEVICE_UNTRUSTED').exists())
        cache.clear()  # a deploy wipes the file cache: the audit log keeps it untrusted
        self.assertEqual(self.sign_in(self.owner, PASSWORD).status_code, 423)

    def test_a_forged_cookie_or_another_accounts_trusts_nothing(self):
        self.block()
        self.stranger.cookies['geoalert_device'] = 'made-up'
        self.assertEqual(self.sign_in(self.stranger, PASSWORD).status_code, 423)
        # Signed in to another account on this browser: not a device of this one
        self.assertEqual(self.sign_in(self.stranger, PASSWORD, self.other).status_code, 200)
        self.assertEqual(self.sign_in(self.stranger, PASSWORD).status_code, 423)

    def test_a_device_stays_trusted_for_ninety_days(self):
        from django.core import signing
        from apps.accounts import devices
        from django.test import RequestFactory
        import time

        def request_with(issued):
            request = RequestFactory().get('/')
            request.COOKIES[devices.COOKIE] = signing.dumps([[str(self.user.id), 'n0nce', issued]],
                                                            salt=devices.SALT)
            return request
        self.assertEqual(devices.trusted(request_with(time.time() - 89 * 86400), self.user), 'n0nce')
        self.assertIsNone(devices.trusted(request_with(time.time() - 91 * 86400), self.user))

    def test_with_2fa_the_owners_device_signs_in_while_blocked(self):
        import pyotp
        secret = pyotp.random_base32()
        User.objects.filter(pk=self.user.pk).update(two_factor_enabled=True, two_factor_secret=secret)
        self.assertEqual(self.sign_in(self.owner, PASSWORD).json(), {'require_2fa': True})
        code = lambda: self.owner.post('/api/auth/2fa/verify/', {'code': pyotp.TOTP(secret).now()},  # noqa: E731
                                       content_type='application/json')
        self.assertEqual(code().status_code, 200)
        self.block()
        cache.clear()  # used codes are remembered; this is a later sign-in
        self.assertEqual(self.sign_in(self.owner, PASSWORD).json(), {'require_2fa': True})
        self.assertEqual(code().status_code, 200)


@override_settings(CACHES=LOCMEM)
class NetworkLadderTests(TestCase):
    """networks.py: a network that blocks accounts is refused for new devices, 15 min, 30 min, blocked."""

    def setUp(self):
        cache.clear()
        role = Role.objects.get_or_create(name='DRRMO_Officer')[0]
        self.users = [User.objects.create_user(email=f'officer{i}@test.ph', password=PASSWORD, full_name=f'Officer {i}',
                                               role=role) for i in range(4)]
        self.admin = User.objects.create_user(email='admin@test.ph', password=PASSWORD, full_name='Admin',
                                              role=Role.objects.get_or_create(name='System_Admin')[0])
        self.owner = Client()  # officer0's own phone, on the same network as the stranger
        self.assertEqual(self.sign_in(self.owner, self.users[0], PASSWORD).status_code, 200)
        self.stranger = Client()

    def sign_in(self, client, user, password):
        return client.post('/api/auth/login/', {'email': user.email, 'password': password},
                           content_type='application/json')

    def block(self, user):
        """The third round of wrong passwords, from the stranger: blocks the account."""
        User.objects.filter(pk=user.pk).update(failed_login_count=10,
                                               locked_until=timezone.now() - timedelta(seconds=1))
        cache.clear()  # the 20-per-15-minutes limit is a separate guard
        for _ in range(5):
            self.sign_in(self.stranger, user, 'Wrong-pass-123')

    def time_passes(self, minutes):
        """Move the network's strikes back, as the clock would."""
        AuditLog.objects.filter(action='NETWORK_REFUSED').update(
            created_at=timezone.now() - timedelta(minutes=minutes))
        cache.clear()

    def test_fifteen_minutes_then_thirty_then_blocked_for_every_email_on_new_devices(self):
        self.block(self.users[1])
        # The stranger can't go on to the next email from this network
        response = self.sign_in(self.stranger, self.users[2], 'Wrong-pass-123')
        self.assertEqual((response.status_code, response.json()['code']), (429, 'network_refused'))
        self.assertIn('15 minutes', response.json()['error'])
        # A new device of anyone's is refused too, but the owner's own phone isn't
        self.assertEqual(self.sign_in(Client(), self.users[3], PASSWORD).status_code, 429)
        self.assertEqual(self.sign_in(self.owner, self.users[0], PASSWORD).status_code, 200)

        self.time_passes(16)
        self.block(self.users[2])
        self.assertIn('30 minutes', self.sign_in(self.stranger, self.users[3], 'x').json()['error'])

        self.time_passes(31)
        self.block(self.users[3])
        response = self.sign_in(self.stranger, self.users[1], 'x')
        self.assertEqual(response.json()['code'], 'network_blocked')
        self.assertTrue(Notification.objects.filter(recipient=self.admin, content__contains='was blocked for new devices').exists())
        self.time_passes(60 * 24 * 5)  # blocked stays blocked, days later
        self.assertEqual(self.sign_in(Client(), self.users[3], PASSWORD).json()['code'], 'network_blocked')
        self.assertEqual(self.sign_in(self.owner, self.users[0], PASSWORD).status_code, 200)

    def test_an_admin_unblocks_a_network(self):
        from apps.accounts import networks
        for user in self.users[1:]:
            self.block(user)
            self.time_passes(31)
        self.assertEqual([r['blocked'] for r in networks.listing()], [True])
        admin = Client()
        admin.force_login(self.admin)
        self.assertEqual(admin.get('/api/admin-dashboard/networks/').json()['results'][0]['ip'], '127.0.0.1')
        self.assertEqual(admin.post('/api/admin-dashboard/networks/unblock/', {'ip': 'nonsense'},
                                    content_type='application/json').status_code, 400)
        self.assertEqual(admin.post('/api/admin-dashboard/networks/unblock/', {'ip': '127.0.0.1'},
                                    content_type='application/json').status_code, 200)
        # Still listed, as clear, so it can be blocked again
        self.assertEqual([r['status'] for r in networks.listing()], ['clear'])
        User.objects.filter(pk=self.users[3].pk).update(failed_login_count=0, locked_until=None)
        self.assertEqual(self.sign_in(Client(), self.users[3], PASSWORD).status_code, 200)

    def admin_post(self, path, ip):
        admin = Client()
        admin.force_login(self.admin)
        return admin.post(f'/api/admin-dashboard/networks/{path}/', {'ip': ip}, content_type='application/json')

    def test_an_admin_blocks_a_network_by_hand(self):
        from apps.accounts import networks
        self.assertEqual(self.admin_post('block', 'nonsense').status_code, 400)
        self.assertEqual(self.admin_post('block', '127.0.0.1').status_code, 200)
        # New devices are refused for every email, with an account or without
        self.assertEqual(self.sign_in(Client(), self.users[1], PASSWORD).json()['code'], 'network_blocked')
        response = Client().post('/api/auth/login/', {'email': 'nobody@test.ph', 'password': 'x'},
                                 content_type='application/json')
        self.assertEqual(response.json()['code'], 'network_blocked')
        # but a device that signed in there before still gets in
        self.assertEqual(self.sign_in(self.owner, self.users[0], PASSWORD).status_code, 200)
        row = networks.listing()[0]
        self.assertEqual((row['ip'], row['status'], row['by_admin']), ('127.0.0.1', 'blocked', True))
        # Blocking it again writes nothing new
        self.admin_post('block', '127.0.0.1')
        self.assertEqual(AuditLog.objects.filter(action='NETWORK_BLOCKED').count(), 1)
        # Weeks later it is still blocked, and still listed so it can be unblocked
        AuditLog.objects.update(created_at=timezone.now() - timedelta(days=40))
        cache.clear()
        self.assertEqual([r['status'] for r in networks.listing()], ['blocked'])
        self.assertEqual(self.sign_in(Client(), self.users[1], PASSWORD).json()['code'], 'network_blocked')
        self.assertEqual(self.admin_post('unblock', '127.0.0.1').status_code, 200)
        self.assertEqual(self.sign_in(Client(), self.users[1], PASSWORD).status_code, 200)

    def test_only_a_system_admin_blocks_a_network(self):
        officer = Client()
        officer.force_login(self.users[1])
        response = officer.post('/api/admin-dashboard/networks/block/', {'ip': '203.0.113.5'},
                                content_type='application/json')
        self.assertEqual(response.status_code, 403)
        self.assertFalse(AuditLog.objects.filter(action='NETWORK_BLOCKED').exists())

    def test_the_list_shows_the_accounts_tried_and_who_signed_in(self):
        from apps.accounts import networks
        # officer0 signed in from here in setUp; a network with no failures isn't listed
        self.assertEqual(networks.listing(), [])
        self.sign_in(self.stranger, self.users[1], 'Wrong-pass-123')
        self.sign_in(self.stranger, self.users[1], 'Wrong-pass-123')
        self.stranger.post('/api/auth/login/', {'email': 'Nobody@Test.ph', 'password': 'x'},
                           content_type='application/json')
        admin = Client()
        admin.force_login(self.admin)
        data = admin.get('/api/admin-dashboard/networks/').json()
        self.assertEqual(data['your_ip'], '127.0.0.1')
        [net] = data['results']
        self.assertEqual((net['ip'], net['status'], net['failed']), ('127.0.0.1', 'clear', 3))
        accounts = {a['email'].lower(): a for a in net['accounts']}
        self.assertEqual(accounts['officer1@test.ph']['failed'], 2)
        self.assertEqual(accounts['officer1@test.ph']['account']['name'], 'Officer 1')
        self.assertIsNone(accounts['nobody@test.ph']['account'])
        # A staff account signing in fine from here suggests the network is theirs
        self.assertEqual((accounts['officer0@test.ph']['signed_in'], accounts['officer0@test.ph']['failed']), (1, 0))

    def test_emails_with_no_account_strike_the_network_too(self):
        from apps.accounts.views import cache as security_cache
        key = 'geoalert:login-fail:nobody@test.ph'
        cache.clear()
        security_cache.set(key, (10, timezone.now() - timedelta(seconds=1)), 3600)
        for _ in range(5):
            self.stranger.post('/api/auth/login/', {'email': 'nobody@test.ph', 'password': 'x'},
                               content_type='application/json')
        self.assertEqual(self.sign_in(self.stranger, self.users[1], PASSWORD).json()['code'], 'network_refused')

    def test_the_ladder(self):
        from apps.accounts import networks
        with self.settings():
            t = [NOW, NOW + timedelta(minutes=20), NOW + timedelta(minutes=60)]
            self.assertEqual(networks._ladder(t[:1], NOW), (1, NOW + timedelta(minutes=15)))
            self.assertEqual(networks._ladder(t[:2], t[1]), (2, t[1] + timedelta(minutes=30)))
            self.assertTrue(lockout.is_blocked_until(networks._ladder(t, t[2])[1]))
            # A refusal that ran out a day ago is forgotten
            self.assertEqual(networks._ladder(t[:1], NOW + timedelta(days=2)), (0, None))
