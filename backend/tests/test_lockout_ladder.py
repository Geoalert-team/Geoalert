"""
The sign-in lockout's ladder (apps/accounts/lockout.py): every 5 wrong
passwords in a row lock the account, for 15 minutes, then 30, and the third
time block it until a System Administrator unlocks it. Counted per account,
whatever network the attempts come from. A correct sign-in starts the count
again, a lock that ran out a day ago is forgotten, a reset by email lifts a
timed lock but never a block, and unknown emails climb the same ladder.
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

    def sign_in(self, password, email=None):
        return Client().post('/api/auth/login/', {'email': email or self.user.email, 'password': password},
                             content_type='application/json')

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
        # Even the right password is refused now, and stays refused
        response = self.sign_in(PASSWORD)
        self.assertEqual((response.status_code, response.json()['code']), (423, 'account_blocked'))
        self.assertTrue(AuditLog.objects.filter(action='ACCOUNT_BLOCKED').exists())
        notice = Notification.objects.get(recipient=self.admin)
        self.assertIn('Officer (officer@test.ph) was blocked after repeated failed sign-ins', notice.content)

    def test_a_correct_sign_in_starts_the_count_again(self):
        for _ in range(4):
            self.sign_in('Wrong-pass-123')
        self.assertEqual(self.sign_in(PASSWORD).status_code, 200)
        self.user.refresh_from_db()
        self.assertEqual((self.user.failed_login_count, self.user.locked_until), (0, None))

    def test_a_reset_by_email_lifts_a_lock_but_not_a_block(self):
        self.user.failed_login_count, self.user.locked_until = 5, timezone.now() + timedelta(minutes=15)
        lockout.clear(self.user, keep_block=True)
        self.assertIsNone(self.user.locked_until)
        self.user.failed_login_count, self.user.locked_until = 15, lockout.BLOCKED_UNTIL
        lockout.clear(self.user, keep_block=True)
        self.assertTrue(lockout.is_blocked(self.user))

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
            answer = self.sign_in('x', nobody).json()
            if minutes:
                self.assertEqual(answer['error'], f'Account locked. Try again in {minutes} minutes.')
            else:
                self.assertEqual(answer['code'], 'account_blocked')
