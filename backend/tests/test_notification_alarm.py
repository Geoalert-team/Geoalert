"""
A notice that rings carries the sound it plays: a live hazard rings at its
severity, an all clear or a withdrawal rings 'clear', every other notice is
silent. The key is what lets a push and the next poll count as one ring.
"""
import json
import uuid
from unittest import mock

from django.contrib.gis.geos import MultiPolygon
from django.db import connection
from django.test import TestCase
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient, APIRequestFactory, force_authenticate

from apps.hazards.alerts import all_clear, issue_alert, notify, request_raise
from apps.hazards.models import HazardType
from apps.hazards.views import HazardZoneDetailView, HazardZoneRetractView
from apps.notifications.models import Notification
from apps.notifications.serializers import NotificationSerializer
from apps.reports.decide_views import IncidentReportDecideView
from tests.fire_setup import FireSetupMixin, box


def serialized(notification):
    return NotificationSerializer(notification).data['alarm']


class NotificationAlarmTests(FireSetupMixin, TestCase):
    def setUp(self):
        super().setUp()
        # DRRMO officers can't act on fires and floods (the BFP does), so the
        # officer-driven tests use a type that is the DRRMO's
        self.landslide = HazardType.objects.create(name='Landslide', logo_class='landslide', is_active=True)

    def send(self, view, method, body, user, **kwargs):
        request = getattr(APIRequestFactory(), method)('/', body, format='json')
        force_authenticate(request, user=user)
        return view.as_view()(request, **kwargs)

    def test_an_alert_rings_at_its_zone_severity(self):
        zone = self.zone(self.near)
        issue_alert(zone, issued_by=self.officer)
        rows = list(Notification.objects.all())
        self.assertTrue(rows)
        for row in rows:
            self.assertEqual(row.alarm, 'Orange')
            self.assertEqual(serialized(row), {'sound': 'Orange', 'key': f'{zone.id}:Orange', 'type': 'Fire',
                                               'active': True})

    def test_all_clear_rings_clear(self):
        zone = self.zone(self.near)
        issue_alert(zone, issued_by=self.officer)
        all_clear(zone, self.officer)
        rows = list(Notification.objects.filter(content__startswith='ALL CLEAR'))
        self.assertTrue(rows)
        for row in rows:
            self.assertEqual(row.alarm, 'clear')
            self.assertEqual(serialized(row)['key'], f'{zone.id}:clear')

    def test_withdrawing_a_live_zone_rings_clear(self):
        zone = self.zone(self.near, hazard_type=self.landslide)
        issue_alert(zone, issued_by=self.officer)
        response = self.send(HazardZoneRetractView, 'post', {'reason': 'Published in error'}, self.officer, pk=zone.pk)
        self.assertEqual(response.status_code, 200)
        rows = list(Notification.objects.filter(content__startswith='WITHDRAWN'))
        self.assertTrue(rows)
        for row in rows:
            self.assertEqual(row.alarm, 'clear')
            self.assertEqual(serialized(row)['key'], f'{zone.id}:clear')

    def test_reshape_now_covers_rings_at_severity(self):
        zone = self.zone(self.near, hazard_type=self.landslide, severity='Orange')
        geometry = json.loads(MultiPolygon(box(-400, -400, 1400, 400), srid=4326).geojson)
        response = self.send(HazardZoneDetailView, 'patch', {'geometry': geometry}, self.officer, pk=zone.pk)
        self.assertEqual(response.status_code, 200)
        notice = Notification.objects.get(recipient=self.neighbour, content__contains='now covers')
        self.assertEqual(notice.alarm, 'Orange')
        self.assertEqual(serialized(notice)['key'], f'{zone.id}:Orange')

    def test_attach_now_covers_rings_at_severity(self):
        zone = self.zone(self.near)
        report = self.report(self.far)
        response = self.send(IncidentReportDecideView, 'post', {'action': 'attach', 'zone': str(zone.id)},
                             self.firefighter(), pk=report.pk)
        self.assertEqual(response.status_code, 200)
        notice = Notification.objects.get(recipient=self.neighbour, content__contains='now covers')
        self.assertEqual(notice.alarm, zone.severity)

    def test_other_notices_stay_silent(self):
        zone = self.zone(self.near)
        request_raise(zone, self.officer)
        notify([self.reporter], 'REMINDER: You have not opened it yet.', zone)
        rows = list(Notification.objects.all())
        self.assertTrue(rows)
        for row in rows:
            self.assertEqual(row.alarm, '')
            self.assertIsNone(serialized(row))

    def test_old_rows_never_ring(self):
        row = Notification.objects.create(recipient=self.reporter, content='Welcome', hazard_zone=self.zone(self.near))
        self.assertIsNone(serialized(row))

    def test_an_alert_for_a_hazard_that_has_ended_is_no_longer_active(self):
        zone = self.zone(self.near)
        issue_alert(zone, issued_by=self.officer)
        all_clear(zone, self.officer)
        zone.status = 'Resolved'
        zone.save(update_fields=['status'])
        alert_row = Notification.objects.filter(hazard_alert__isnull=False).first()
        clear_row = Notification.objects.filter(alarm='clear').first()
        self.assertFalse(serialized(Notification.objects.get(pk=alert_row.pk))['active'])
        # The all clear itself still rings: the bell lets clear sounds through
        self.assertEqual(serialized(Notification.objects.get(pk=clear_row.pk))['sound'], 'clear')

    def test_a_withdrawn_zone_alert_is_no_longer_active(self):
        zone = self.zone(self.near, hazard_type=self.landslide)
        issue_alert(zone, issued_by=self.officer)
        response = self.send(HazardZoneRetractView, 'post', {'reason': 'Published in error'}, self.officer, pk=zone.pk)
        self.assertEqual(response.status_code, 200)
        rows = list(Notification.objects.filter(hazard_alert__isnull=False))
        self.assertTrue(rows)
        for row in rows:
            self.assertFalse(serialized(row)['active'])


class AlarmColumnDefaultTests(FireSetupMixin, TestCase):
    """
    The shared database is migrated before the new code is deployed, and the
    old code (and teammates' branches) write notifications without this column.
    """
    def test_a_row_written_without_the_alarm_column_is_silent(self):
        row_id = uuid.uuid4()
        with connection.cursor() as cursor:
            cursor.execute(
                'INSERT INTO notification (notf_id, notf_recipient_id, notf_content, notf_category, '
                'notf_is_read, notf_sent_at) VALUES (%s, %s, %s, %s, %s, NOW())',
                [str(row_id), str(self.reporter.id), 'Written by older code', 'account', False],
            )
        self.assertEqual(Notification.objects.get(pk=row_id).alarm, '')


class NotificationListQueryTests(FireSetupMixin, TestCase):
    """The staff bell polls this list: a longer list must not cost more queries."""
    def setUp(self):
        super().setUp()
        patcher = mock.patch('apps.notifications.views.release_overdue_quietly')
        patcher.start()
        self.addCleanup(patcher.stop)
        self.client_ = APIClient()
        self.client_.force_authenticate(self.reporter)

    def add_notices(self):
        # An alert (hazard_alert), an all clear and a plain zone notice (hazard_zone)
        zone = self.zone(self.near)
        issue_alert(zone, issued_by=self.officer)
        notify([self.reporter], f'ALL CLEAR: {zone.id}', zone, alarm=Notification.CLEAR)
        notify([self.reporter], 'A zone waits for approval.', self.zone(self.near, status='Awaiting_Approval'))

    def count(self):
        with CaptureQueriesContext(connection) as ctx:
            response = self.client_.get('/api/notifications/')
        self.assertEqual(response.status_code, 200)
        return len(ctx.captured_queries), response.data['count']

    def test_the_query_count_stays_flat_as_notifications_grow(self):
        self.add_notices()
        few, shown_few = self.count()
        for _ in range(4):
            self.add_notices()
        with self.assertNumQueries(few):
            response = self.client_.get('/api/notifications/')
        self.assertGreater(response.data['count'], shown_few)
        self.assertTrue(all(r['alarm'] is None or 'active' in r['alarm'] for r in response.data['results']))
