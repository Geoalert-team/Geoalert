"""
Every event that rings a bell also queues its push, inside the same
transaction and for the same people: an alert and its raise, the barangays a
zone grows into, an all-clear and a withdrawal. A withdrawal's reason never
goes into a push; a zone still waiting for approval queues nothing.
"""
import json
from datetime import timedelta
from unittest import mock

from django.contrib.gis.geos import MultiPolygon
from django.test import TestCase, override_settings
from django.utils import timezone
from rest_framework.test import APIRequestFactory, force_authenticate

from apps.barangays.models import Barangay
from apps.hazards.alerts import all_clear, apply_raise, issue_alert, release_overdue_approvals
from apps.hazards.fire_close_views import FireCloseView
from apps.hazards.models import HazardType, HazardZone
from apps.hazards.views import HazardZoneApproveView, HazardZoneDetailView, HazardZoneRetractView
from apps.history.models import HistoricalRecord
from apps.push.models import PushMessage
from apps.push.payloads import places
from apps.reports.decide_views import IncidentReportDecideView
from tests.fire_setup import FireSetupMixin, box

ON = dict(VAPID_PUBLIC_KEY='pub', VAPID_PRIVATE_KEY='priv', VAPID_SUBJECT='mailto:alerts@example.com',
          PUSH_SEND_INLINE=True)
CLOSE = {'alarm_level': '1ST ALARM', 'property_category': 'RESIDENTIAL',
         'property_subcategory': 'SINGLE AND TWO FAMILY DWELLING'}


@override_settings(**ON)
class PushCallSiteTests(FireSetupMixin, TestCase):
    def setUp(self):
        super().setUp()
        patcher = mock.patch('apps.push.outbox.webpush')
        patcher.start()
        self.addCleanup(patcher.stop)
        # DRRMO officers can't act on fires and floods (the BFP does)
        self.landslide = HazardType.objects.create(name='Landslide', logo_class='landslide', is_active=True)

    def send(self, view, method, body, user, **kwargs):
        request = getattr(APIRequestFactory(), method)('/', body, format='json')
        force_authenticate(request, user=user)
        return view.as_view()(request, **kwargs)

    def only(self, kind=None):
        rows = PushMessage.objects.all()
        if kind:
            rows = rows.filter(kind=kind)
        self.assertEqual(rows.count(), 1, list(rows.values('kind', 'payload')))
        return rows.get()

    def ids(self, *users):
        return sorted(str(u.id) for u in users)

    def test_issue_alert_queues_an_alert_for_its_recipients_and_barangays(self):
        zone = self.zone(self.near)
        alert, barangays, recipients = issue_alert(zone, issued_by=self.officer)
        msg = self.only('alert')
        self.assertEqual(sorted(msg.user_ids), self.ids(*recipients))
        self.assertEqual(msg.barangay_ids, [b.id for b in barangays])
        self.assertEqual(msg.hazard_alert_id, alert.id)
        self.assertEqual(msg.hazard_zone_id, zone.id)
        self.assertEqual(msg.hazard_type_id, self.fire.id)
        self.assertEqual(msg.payload['alarm'], {'sound': 'Orange', 'key': f'{zone.id}:Orange'})
        self.assertEqual(msg.payload['title'], 'MODERATE Fire alert')
        self.assertEqual(msg.payload['url'], f'/map?zone={zone.id}')
        self.assertEqual(msg.payload['tag'], f'geoalert-{zone.id}')
        self.assertFalse(msg.payload['renotify'])
        self.assertFalse(msg.payload['require_interaction'])

    def test_second_officer_approval_queues_one_alert(self):
        zone = self.zone(self.near, hazard_type=self.landslide, severity='Red', status='Awaiting_Approval')
        response = self.send(HazardZoneApproveView, 'post', {}, self.second, pk=zone.pk)
        self.assertEqual(response.status_code, 200)
        msg = self.only('alert')
        self.assertEqual(msg.payload['alarm']['key'], f'{zone.id}:Red')
        self.assertTrue(msg.payload['require_interaction'])

    def test_timed_release_queues_one_alert(self):
        zone = self.zone(self.near, severity='Red', status='Awaiting_Approval')
        HazardZone.objects.filter(pk=zone.pk).update(activated_at=timezone.now() - timedelta(minutes=30))
        self.assertEqual(release_overdue_approvals(), 1)
        msg = self.only('alert')
        self.assertEqual(msg.hazard_zone_id, zone.id)
        self.assertEqual(msg.payload['alarm']['key'], f'{zone.id}:Red')

    def test_raise_to_extreme_queues_a_raised_alert(self):
        zone = self.zone(self.near, pending_severity='Red', pending_by=self.officer, pending_at=timezone.now())
        apply_raise(zone, approver=self.second)
        msg = self.only('alert')
        self.assertTrue(msg.payload['renotify'])
        self.assertTrue(msg.payload['require_interaction'])
        self.assertEqual(msg.payload['alarm']['sound'], 'Red')

    def test_low_to_moderate_raise_queues_an_alert(self):
        for i in range(3):
            past = HistoricalRecord.objects.create(barangay=self.home, hazard_type=self.flood, severity_level='Green',
                                                   occurred_at=timezone.now() - timedelta(days=40 * (i + 1)))
            past.puroks.add(self.near)
        zone = self.zone(self.near, hazard_type=self.flood, severity='Green')
        report = self.report(self.near, hazard=self.flood)
        response = self.send(IncidentReportDecideView, 'post', {'action': 'attach', 'zone': str(zone.id)},
                             self.firefighter(), pk=report.pk)
        self.assertEqual(response.status_code, 200)
        msg = self.only('alert')
        self.assertEqual(msg.payload['alarm']['sound'], 'Orange')
        self.assertTrue(msg.payload['renotify'])

    def test_now_covers_queues_only_the_added_barangays(self):
        zone = self.zone(self.near, hazard_type=self.landslide, severity='Orange')
        geometry = json.loads(MultiPolygon(box(-400, -400, 1400, 400), srid=4326).geojson)
        response = self.send(HazardZoneDetailView, 'patch', {'geometry': geometry}, self.officer, pk=zone.pk)
        self.assertEqual(response.status_code, 200)
        msg = self.only('alert')
        self.assertEqual(msg.barangay_ids, [self.next.id])
        self.assertEqual(msg.user_ids, [str(self.neighbour.id)])
        self.assertEqual(msg.payload['alarm']['key'], f'{zone.id}:Orange')
        self.assertIn('Next door', msg.payload['body'])
        self.assertNotIn('Home', msg.payload['body'])

    def test_attach_now_covers_queues_only_the_added_barangays(self):
        zone = self.zone(self.near)
        report = self.report(self.far)
        response = self.send(IncidentReportDecideView, 'post', {'action': 'attach', 'zone': str(zone.id)},
                             self.firefighter(), pk=report.pk)
        self.assertEqual(response.status_code, 200)
        msg = self.only('alert')
        self.assertEqual(msg.barangay_ids, [self.next.id])
        self.assertEqual(msg.user_ids, [str(self.neighbour.id)])

    def test_all_clear_queues_a_clear(self):
        zone = self.zone(self.near)
        issue_alert(zone, issued_by=self.officer)
        PushMessage.objects.all().delete()
        users, where = all_clear(zone, self.officer)
        msg = self.only('clear')
        self.assertEqual(sorted(msg.user_ids), self.ids(*users))
        self.assertEqual(msg.barangay_ids, [self.home.id])
        self.assertEqual(msg.payload['alarm'], {'sound': 'clear', 'key': f'{zone.id}:clear'})
        self.assertEqual(msg.payload['title'], 'ALL CLEAR: Fire in Home')
        self.assertEqual(msg.payload['body'], 'Resolved by DRRMO.')
        self.assertEqual(msg.payload['severity'], 'Orange')

    def test_fire_close_queues_a_clear(self):
        zone = self.zone(self.near)
        self.report(self.near, hazard_zone=zone, status='Validated')
        issue_alert(zone, issued_by=self.officer)
        PushMessage.objects.all().delete()
        response = self.send(FireCloseView, 'post', CLOSE, self.firefighter(), pk=zone.pk)
        self.assertEqual(response.status_code, 201)
        msg = self.only('clear')
        self.assertEqual(msg.payload['body'], 'Resolved by the BFP.')
        self.assertEqual(msg.payload['alarm']['key'], f'{zone.id}:clear')

    def test_withdrawing_a_live_zone_queues_a_clear_without_the_reason(self):
        zone = self.zone(self.near, hazard_type=self.landslide)
        issue_alert(zone, issued_by=self.officer)
        PushMessage.objects.all().delete()
        reason = 'Typed on the wrong map by accident'
        response = self.send(HazardZoneRetractView, 'post', {'reason': reason}, self.officer, pk=zone.pk)
        self.assertEqual(response.status_code, 200)
        msg = self.only('clear')
        self.assertEqual(msg.payload['title'], 'WITHDRAWN: Landslide alert for Home')
        self.assertEqual(msg.payload['body'], 'It was published in error.')
        self.assertEqual(msg.payload['alarm']['key'], f'{zone.id}:clear')
        self.assertNotIn(reason, json.dumps(msg.payload))
        self.assertNotIn('wrong map', json.dumps(msg.payload))
        self.assertEqual(msg.barangay_ids, [self.home.id])
        self.assertTrue(msg.user_ids)

    def test_withdrawing_a_held_alert_queues_nothing(self):
        zone = self.zone(self.near, hazard_type=self.landslide, severity='Red', status='Awaiting_Approval')
        response = self.send(HazardZoneRetractView, 'post', {'reason': 'Not needed after all'}, self.officer,
                             pk=zone.pk)
        self.assertEqual(response.status_code, 200)
        self.assertFalse(PushMessage.objects.exists())

    def test_a_long_barangay_list_is_shortened(self):
        names = ['A', 'B', 'C', 'D', 'E']
        barangays = [Barangay(name=n) for n in names]
        self.assertEqual(places(barangays), 'A, B, C and 2 more')
        self.assertEqual(places(barangays[:3]), 'A, B, C')
        self.assertEqual(places([]), 'Talisay City')
