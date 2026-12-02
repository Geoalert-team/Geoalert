"""The public feed tells residents enough to match their picks and to hear all-clears."""
from datetime import timedelta

from django.contrib.gis.geos import MultiPolygon
from django.core.cache import cache
from django.test import TestCase
from django.utils import timezone
from rest_framework.test import APIClient

from apps.hazards.alerts import issue_alert
from apps.hazards.models import HazardZone
from tests.fire_setup import FireSetupMixin, box


class ResidentFeedTests(FireSetupMixin, TestCase):
    def wide_zone(self, **kw):
        fields = {'hazard_type': self.fire, 'barangay': self.home, 'severity': 'Orange', 'status': 'Active',
                  'published_by': self.officer,
                  'geometry': MultiPolygon(box(-400, -400, 1400, 400), srid=4326)}
        fields.update(kw)
        return HazardZone.objects.create(**fields)

    def alerted(self, **kw):
        zone = self.wide_zone(**kw)
        issue_alert(zone, self.officer)
        return zone

    def test_feed_lists_every_affected_barangay_and_when_it_was_alerted(self):
        zone = self.alerted()
        cache.clear()   # the map's cached body outlives a test database
        res = APIClient().get('/api/hazards/')
        self.assertEqual(res.status_code, 200)
        self.assertEqual(len(res.data['features']), 1)
        props = res.data['features'][0]['properties']
        self.assertEqual(props['barangay_ids'], sorted([self.home.id, self.next.id]))
        self.assertEqual(sorted(props['barangay_names']), sorted([self.home.name, self.next.name]))
        self.assertEqual(props['hazard_type_id'], self.fire.id)
        self.assertIsNotNone(props['alerted_at'])
        for old in ('barangay_name', 'severity', 'activated_at', 'pins'):
            self.assertIn(old, props)

    def test_ended_reports_resolved_and_withdrawn_without_reasons(self):
        now = timezone.now()
        self.alerted(status='Resolved', resolved_at=now)
        self.alerted(status='Retracted', retracted_at=now, retraction_reason='secret')
        res = APIClient().get('/api/hazards/ended/')
        self.assertEqual(res.status_code, 200)
        self.assertEqual({r['outcome'] for r in res.data['results']}, {'resolved', 'withdrawn'})
        self.assertNotIn('secret', res.content.decode())
        row = res.data['results'][0]
        for key in ('id', 'type', 'hazard_type_id', 'severity', 'barangay_ids', 'barangay_names', 'outcome', 'ended_at'):
            self.assertIn(key, row)

    def test_ended_leaves_out_zones_that_were_never_public(self):
        self.wide_zone(status='Retracted', retracted_at=timezone.now(), retraction_reason='x')
        res = APIClient().get('/api/hazards/ended/')
        self.assertEqual(res.data['results'], [])

    def test_ended_looks_back_at_most_48_hours(self):
        self.alerted(status='Resolved', resolved_at=timezone.now() - timedelta(days=3))
        since = (timezone.now() - timedelta(days=5)).isoformat()
        res = APIClient().get('/api/hazards/ended/', {'since': since})
        self.assertEqual(res.data['results'], [])

    def test_ended_is_public(self):
        self.assertEqual(APIClient().get('/api/hazards/ended/').status_code, 200)

    def test_a_malformed_since_falls_back_to_48_hours(self):
        self.alerted(status='Resolved', resolved_at=timezone.now() - timedelta(hours=1))
        self.alerted(status='Resolved', resolved_at=timezone.now() - timedelta(days=3))
        for bad in ('2026-13-45T00:00:00', '2026-02-30T10:00:00+08:00', 'yesterday'):
            res = APIClient().get('/api/hazards/ended/', {'since': bad})
            self.assertEqual(res.status_code, 200, bad)
            self.assertEqual(len(res.data['results']), 1, bad)
