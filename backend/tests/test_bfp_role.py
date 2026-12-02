"""
BFP personnel, against a real database. They file reports of any type for
any barangay, and handle fires and floods: they read every such report and
hear of each new one, validate, attach or reject them, close and withdraw the
hazards made from them, get their alerts city-wide, and see and export their
history. On fires and floods the DRRMO only assists: it reads them and
gives the second approval on an Extreme alert (refusing one too), but
doesn't decide, close or withdraw them. It decides landslides, including one
the BFP filed; the BFP can only follow it.
"""
from datetime import timedelta

from django.test import TestCase
from django.utils import timezone
from rest_framework.test import APIRequestFactory, force_authenticate

from apps.accounts.models import Role, User
from apps.hazards.alerts import alert_recipients, approvers_for, issue_alert, tell_bfp_of_report
from apps.hazards.fire_close_views import BfpOptionsView, FireCloseView
from apps.hazards.models import HazardType, HazardZone
from apps.hazards.views import HazardZoneDetailView, HazardZoneReceiptsView, HazardZoneRetractView
from apps.history.models import HistoricalRecord
from apps.history.views import (
    EventOptionsView, HistoricalRecordDetailView, HistoricalRecordListView, HistoryExportView,
)
from apps.notifications.models import Notification
from apps.notifications.serializers import NotificationSerializer
from apps.reports.decide_views import IncidentReportDecideView
from apps.reports.models import IncidentReport
from apps.reports.views import IncidentReportListCreateView, IncidentReportReviewView
from apps.reports.analytics import AnalyticsView
from apps.reports.summary import SummaryView
from apps.reports.trend_patterns import PatternsView, PlacesView
from apps.reports.trends import TrendsView
from apps.reports.views import ReportPrintedView
from tests.fire_setup import FireSetupMixin
from utils.permissions import handles

OK = {'alarm_level': '1ST ALARM', 'property_category': 'RESIDENTIAL',
      'property_subcategory': 'SINGLE AND TWO FAMILY DWELLING'}


class BfpRoleTests(FireSetupMixin, TestCase):
    def setUp(self):
        super().setUp()
        role, _ = Role.objects.get_or_create(name='BFP_Personnel')
        self.bfp = User.objects.create_user(email='bfp@test.ph', password='x', full_name='Fire Officer', role=role)
        self.other_bfp = User.objects.create_user(email='bfp2@test.ph', password='x', full_name='Second Officer',
                                                  role=role)
        self.landslide = HazardType.objects.create(name='Landslide', logo_class='landslide', is_active=True)

    def call(self, view, method, body=None, user=None, params=None, **kwargs):
        factory = APIRequestFactory()
        if method == 'get':
            request = factory.get('/', params or {})
        else:
            request = getattr(factory, method)('/', body or {}, format='json')
        force_authenticate(request, user=user or self.bfp)
        return view.as_view()(request, **kwargs)

    def fire_zone(self, **kw):
        zone = self.zone(self.near, **kw)
        self.report(self.near, hazard_zone=zone, status='Validated')
        return zone

    def filing(self, hazard, **kw):
        body = {'barangay': self.next.id, 'hazard_type': hazard.id, 'description': 'Water up to the knees',
                'started_at': (timezone.now() - timedelta(minutes=10)).isoformat(), 'puroks': [self.far.id]}
        body.update(kw)
        return self.call(IncidentReportListCreateView, 'post', body)

    # ---------- Who handles what ----------

    def test_bfp_handles_fires_and_floods_and_drrmo_the_rest(self):
        for hazard, bfp in ((self.fire, True), (self.flood, True), (self.landslide, False), (None, False)):
            self.assertEqual(handles(self.bfp, hazard), bfp, hazard)
            self.assertEqual(handles(self.officer, hazard), not bfp, hazard)
        self.assertTrue(handles(self.bfp, 'FLOOD'))
        self.assertFalse(handles(self.reporter, self.fire))

    # ---------- Alerts ----------

    def test_fire_and_flood_alerts_reach_bfp_and_a_landslide_does_not(self):
        self.assertIn(self.bfp, alert_recipients(self.officer, [self.home], self.fire))
        self.assertIn(self.bfp, alert_recipients(self.officer, [self.home], self.flood))
        self.assertNotIn(self.bfp, alert_recipients(self.officer, [self.home], self.landslide))
        self.assertNotIn(self.bfp, alert_recipients(self.officer, [self.home]))

    def test_a_published_fire_reaches_bfp_wherever_it_is(self):
        zone = self.zone(self.far)
        issue_alert(zone, issued_by=self.officer)
        self.assertTrue(Notification.objects.filter(recipient=self.bfp, hazard_alert__hazard_zone=zone).exists())

    def test_receipts_list_bfp_on_its_own(self):
        zone = self.zone(self.near)
        issue_alert(zone, issued_by=self.officer)
        groups = self.call(HazardZoneReceiptsView, 'get', user=self.officer, pk=zone.pk).data['groups']
        names = [g['name'] for g in groups]
        self.assertEqual(names[-2:], ['BFP', 'DRRMO and administrators'])
        self.assertIn('Home', names[:-2])
        bfp = groups[-2]
        self.assertEqual((bfp['sent'], bfp['opened']), (2, 0))
        self.assertEqual(sorted(bfp['unread']), ['Fire Officer', 'Second Officer'])

    def test_an_extreme_alert_from_bfp_waits_for_a_drrmo_officer(self):
        self.assertEqual(set(approvers_for(self.bfp)), {self.officer, self.second})

    # ---------- Filing reports ----------

    def test_bfp_files_a_flood_report_for_any_barangay(self):
        response = self.filing(self.flood)
        self.assertEqual(response.status_code, 201, response.data)
        report = IncidentReport.objects.get(pk=response.data['id'])
        self.assertEqual((report.submitted_by, report.barangay, report.status), (self.bfp, self.next, 'Pending'))

    def test_bfp_files_a_landslide_report_for_the_drrmo_to_decide(self):
        response = self.filing(self.landslide, description='Rocks on the road')
        self.assertEqual(response.status_code, 201, response.data)
        report = IncidentReport.objects.get(pk=response.data['id'])
        # Not a BFP report to decide: no BFP account is told, and BFP can't decide it
        self.assertFalse(Notification.objects.exists())
        self.assertEqual(self.call(IncidentReportDecideView, 'post', {'action': 'approve'},
                                   pk=report.pk).status_code, 403)
        # The DRRMO decides it
        self.assertEqual(self.call(IncidentReportDecideView, 'post', {'action': 'reject', 'note': 'Cleared'},
                                   user=self.officer, pk=report.pk).status_code, 200)

    def test_a_new_report_is_told_to_the_other_bfp_accounts(self):
        self.assertEqual(self.filing(self.flood).status_code, 201)
        notice = Notification.objects.get(recipient=self.other_bfp)
        self.assertEqual(notice.content, 'New flood report from Barangay Next door (Purok Far). '
                                         'It is waiting on your dashboard for a decision.')
        self.assertFalse(Notification.objects.filter(recipient=self.bfp).exists())

    def test_a_barangays_fire_report_is_told_to_bfp(self):
        tell_bfp_of_report(self.report(self.near))
        notice = Notification.objects.get(recipient=self.bfp)
        self.assertEqual(notice.content, 'New fire report from Barangay Home (Purok Near). '
                                         'It is waiting on your dashboard for a decision.')
        self.assertEqual(Notification.objects.exclude(recipient__in=[self.bfp, self.other_bfp]).count(), 0)
        data = NotificationSerializer(notice).data
        self.assertEqual((data['category'], data['link']), ('report', '/app/dashboard'))

    def test_a_landslide_report_is_not_told_to_bfp(self):
        tell_bfp_of_report(self.report(self.near, hazard=self.landslide))
        self.assertFalse(Notification.objects.exists())

    # ---------- Reading and deciding reports ----------

    def test_bfp_reads_every_fire_and_flood_report_and_only_its_own_landslide_reports(self):
        fire = self.report(self.near)
        flood = self.report(self.near, hazard=self.flood)
        self.report(self.near, hazard=self.landslide)  # a barangay's: the DRRMO's alone
        own = self.report(self.near, hazard=self.landslide, submitted_by=self.bfp)
        response = self.call(IncidentReportListCreateView, 'get')
        self.assertEqual(response.status_code, 200)
        self.assertEqual({r['id'] for r in response.data}, {str(fire.id), str(flood.id), str(own.id)})

    def test_bfp_pushes_a_flood_report_to_the_map(self):
        report = self.report(self.near, hazard=self.flood)
        self.assertEqual(self.call(IncidentReportDecideView, 'get', pk=report.pk).status_code, 200)
        response = self.call(IncidentReportDecideView, 'post', {'action': 'approve'}, pk=report.pk)
        self.assertEqual(response.status_code, 201, response.data)
        zone = HazardZone.objects.get(pk=response.data['zone']['id'])
        self.assertEqual((zone.hazard_type, zone.published_by, zone.status), (self.flood, self.bfp, 'Active'))
        report.refresh_from_db()
        self.assertEqual((report.status, report.validated_by), ('Validated', self.bfp))

    def test_bfp_rejects_a_fire_report(self):
        report = self.report(self.near)
        response = self.call(IncidentReportDecideView, 'post', {'action': 'reject', 'note': 'A bonfire'},
                             pk=report.pk)
        self.assertEqual(response.status_code, 200, response.data)
        report.refresh_from_db()
        self.assertEqual((report.status, report.reviewed_by), ('Rejected', self.bfp))

    def test_bfp_rejects_a_flood_report_with_the_plain_review(self):
        report = self.report(self.near, hazard=self.flood)
        response = self.call(IncidentReportReviewView, 'patch', {'status': 'Rejected', 'review_note': 'Dry'},
                             pk=report.pk)
        self.assertEqual(response.status_code, 200, response.data)

    def test_bfp_cannot_decide_a_landslide_report(self):
        report = self.report(self.near, hazard=self.landslide)
        self.assertEqual(self.call(IncidentReportDecideView, 'get', pk=report.pk).status_code, 403)
        self.assertEqual(self.call(IncidentReportDecideView, 'post', {'action': 'approve'},
                                   pk=report.pk).status_code, 403)
        self.assertEqual(self.call(IncidentReportReviewView, 'patch', {'status': 'Rejected'},
                                   pk=report.pk).status_code, 403)
        report.refresh_from_db()
        self.assertEqual(report.status, 'Pending')

    def test_drrmo_only_assists_on_fire_and_flood_reports(self):
        for hazard in (self.fire, self.flood):
            report = self.report(self.near, hazard=hazard)
            with self.subTest(hazard=hazard.name):
                for body in (None, {'action': 'approve'}, {'action': 'reject', 'note': 'Duplicate'}):
                    method = 'get' if body is None else 'post'
                    response = self.call(IncidentReportDecideView, method, body, user=self.officer, pk=report.pk)
                    self.assertEqual(response.status_code, 403, body)
                self.assertEqual(response.data['error'],
                                 'Fire and flood reports are processed by the BFP; the DRRMO assists.')
                report.refresh_from_db()
                self.assertEqual(report.status, 'Pending')
        flood = self.report(self.near, hazard=self.flood)
        self.assertEqual(self.call(IncidentReportReviewView, 'patch', {'status': 'Rejected'},
                                   user=self.officer, pk=flood.pk).status_code, 403)
        # It still reads every report
        listed = {r['id'] for r in self.call(IncidentReportListCreateView, 'get', user=self.officer).data}
        self.assertIn(str(flood.id), listed)

    def test_drrmo_decides_a_landslide_report(self):
        report = self.report(self.near, hazard=self.landslide)
        response = self.call(IncidentReportDecideView, 'post', {'action': 'reject', 'note': 'Cleared'},
                             user=self.officer, pk=report.pk)
        self.assertEqual(response.status_code, 200)

    def test_barangay_personnel_cannot_decide_a_report(self):
        report = self.report(self.near, hazard=self.flood)
        self.assertEqual(self.call(IncidentReportDecideView, 'post', {'action': 'approve'},
                                   user=self.reporter, pk=report.pk).status_code, 403)

    # ---------- Closing and withdrawing ----------

    def test_bfp_closes_a_fire_with_the_figures(self):
        zone = self.fire_zone()
        issue_alert(zone, issued_by=self.officer)  # so the barangay hears the all-clear
        response = self.call(FireCloseView, 'post', OK, pk=zone.pk)
        self.assertEqual(response.status_code, 201)
        zone.refresh_from_db()
        self.assertEqual(zone.status, 'Resolved')
        self.assertEqual(HistoricalRecord.objects.get(pk=response.data['record_id']).alarm_level, '1ST ALARM')
        self.assertTrue(Notification.objects.filter(recipient=self.reporter,
                                                    content__contains='resolved by the BFP').exists())

    def test_bfp_gets_the_close_forms_lists(self):
        self.assertEqual(self.call(BfpOptionsView, 'get').status_code, 200)
        self.assertEqual(self.call(EventOptionsView, 'get').status_code, 200)

    def test_bfp_resolves_a_flood(self):
        flood = self.zone(self.near, hazard_type=self.flood)
        self.assertEqual(self.call(HazardZoneDetailView, 'get', pk=flood.pk).status_code, 200)
        response = self.call(HazardZoneDetailView, 'patch',
                             {'status': 'Resolved', 'hazard_subcategory': 'FLASH FLOOD'}, pk=flood.pk)
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(HazardZone.objects.get(pk=flood.pk).status, 'Resolved')

    def test_bfp_withdraws_a_fire_published_in_error(self):
        fire = self.fire_zone()
        response = self.call(HazardZoneRetractView, 'post', {'reason': 'Not a fire after all'}, pk=fire.pk)
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(HazardZone.objects.get(pk=fire.pk).status, 'Retracted')

    def test_bfp_cannot_close_or_withdraw_a_landslide(self):
        slide = self.zone(self.near, hazard_type=self.landslide)
        self.assertEqual(self.call(HazardZoneDetailView, 'get', pk=slide.pk).status_code, 403)
        self.assertEqual(self.call(HazardZoneDetailView, 'patch',
                                   {'status': 'Resolved', 'hazard_subcategory': 'LANDSLIDE'},
                                   pk=slide.pk).status_code, 403)
        self.assertEqual(self.call(HazardZoneRetractView, 'post', {'reason': 'Not a landslide'},
                                   pk=slide.pk).status_code, 403)
        self.assertEqual(HazardZone.objects.get(pk=slide.pk).status, 'Active')

    # ---------- History ----------

    def record(self, hazard, **kw):
        return HistoricalRecord.objects.create(barangay=self.home, hazard_type=hazard, severity_level='Green',
                                               occurred_at=timezone.now() - timedelta(days=1), **kw)

    def test_bfp_sees_fire_and_flood_figures_and_not_a_landslides(self):
        fire = self.record(self.fire, location_text='12 RIZAL ST', damage_cost=5000)
        flood = self.record(self.flood, location_text='RIVERSIDE')
        slide = self.record(self.landslide, location_text='HILLSIDE')
        self.assertEqual(self.call(HistoricalRecordDetailView, 'get', pk=fire.pk).data['location_text'], '12 RIZAL ST')
        self.assertEqual(self.call(HistoricalRecordDetailView, 'get', pk=flood.pk).data['location_text'], 'RIVERSIDE')
        self.assertNotIn('location_text', self.call(HistoricalRecordDetailView, 'get', pk=slide.pk).data)

    def test_bfp_exports_fires_and_floods_only_whatever_it_asks_for(self):
        self.record(self.fire, location_text='THE FIRE')
        self.record(self.flood, location_text='THE FLOOD')
        self.record(self.landslide, location_text='THE SLIDE')
        cases = (({'file': 'csv'}, {'THE FIRE', 'THE FLOOD'}),
                 ({'file': 'csv', 'types': 'Flood'}, {'THE FLOOD'}),
                 ({'file': 'csv', 'types': 'Landslide,Fire'}, {'THE FIRE'}),
                 ({'file': 'csv', 'types': 'Landslide'}, set()))
        for params, expected in cases:
            response = self.call(HistoryExportView, 'get', params=params)
            self.assertEqual(response.status_code, 200)
            body = response.content.decode('utf-8-sig')
            found = {t for t in ('THE FIRE', 'THE FLOOD', 'THE SLIDE') if t in body}
            self.assertEqual(found, expected, params)

    def test_the_history_list_takes_several_types(self):
        fire, flood = self.record(self.fire), self.record(self.flood)
        self.record(self.landslide)
        response = self.call(HistoricalRecordListView, 'get', params={'types': 'Fire,Flood', 'limit': 10})
        self.assertEqual({r['id'] for r in response.data['results']}, {str(fire.id), str(flood.id)})
        self.assertEqual(response.data['count'], 2)

    # ---------- Reports & Analytics, Trend Analysis ----------

    def test_bfp_opens_reports_and_trends_and_barangay_personnel_do_not(self):
        for view in (SummaryView, AnalyticsView, TrendsView, PatternsView, PlacesView):
            with self.subTest(view=view.__name__):
                self.assertEqual(self.call(view, 'get').status_code, 200)
                self.assertEqual(self.call(view, 'get', user=self.reporter).status_code, 403)
        printed = {'report': 'analytics', 'criteria': 'date_from=2026-01-01', 'via': 'pdf'}
        self.assertNotEqual(self.call(ReportPrintedView, 'post', printed).status_code, 403)
        self.assertEqual(self.call(ReportPrintedView, 'post', printed, user=self.reporter).status_code, 403)

    # ---------- The DRRMO assists on live fires and floods ----------

    def test_drrmo_reads_but_cannot_close_or_withdraw_a_fire_or_flood(self):
        fire = self.fire_zone()
        flood = self.zone(self.near, hazard_type=self.flood)
        self.assertEqual(self.call(HazardZoneDetailView, 'get', user=self.officer, pk=flood.pk).status_code, 200)
        self.assertEqual(self.call(FireCloseView, 'post', OK, user=self.officer, pk=fire.pk).status_code, 403)
        self.assertEqual(self.call(HazardZoneDetailView, 'patch', {'status': 'Resolved', 'hazard_subcategory':
                                   'FLASH FLOOD'}, user=self.officer, pk=flood.pk).status_code, 403)
        for zone in (fire, flood):
            self.assertEqual(self.call(HazardZoneRetractView, 'post', {'reason': 'Published in error'},
                                       user=self.officer, pk=zone.pk).status_code, 403)
            zone.refresh_from_db()
            self.assertEqual(zone.status, 'Active')

    def test_drrmo_refuses_a_held_extreme_fire_from_the_bfp(self):
        held = self.zone(self.near, severity='Red', status='Awaiting_Approval', published_by=self.bfp)
        # Another BFP account can't refuse it: the second approval is the DRRMO's
        self.assertEqual(self.call(HazardZoneRetractView, 'post', {'reason': 'Not confirmed'},
                                   user=self.other_bfp, pk=held.pk).status_code, 403)
        response = self.call(HazardZoneRetractView, 'post', {'reason': 'Not confirmed by the barangay'},
                             user=self.officer, pk=held.pk)
        self.assertEqual(response.status_code, 200, response.data)
        self.assertTrue(Notification.objects.filter(recipient=self.bfp, content__contains='did not approve').exists())

    def test_drrmo_closes_a_landslide(self):
        slide = self.zone(self.near, hazard_type=self.landslide)
        self.assertEqual(self.call(HazardZoneDetailView, 'patch', {'status': 'Resolved', 'hazard_subcategory':
                                   'LANDSLIDE'}, user=self.officer, pk=slide.pk).status_code, 200)

    # ---------- The reporter's position comes from the account ----------

    def test_a_report_takes_the_position_on_the_account(self):
        self.bfp.position = 'Fire Officer II'
        self.bfp.save(update_fields=['position'])
        response = self.filing(self.flood, position='Someone else')
        self.assertEqual(response.status_code, 201, response.data)
        self.assertEqual(IncidentReport.objects.get(pk=response.data['id']).position, 'Fire Officer II')

    def test_an_account_with_no_position_keeps_the_one_chosen(self):
        response = self.filing(self.flood, position='Fire Officer I')
        self.assertEqual(IncidentReport.objects.get(pk=response.data['id']).position, 'Fire Officer I')

    def test_the_signed_in_account_carries_its_position(self):
        from apps.accounts.serializers import UserSerializer
        self.bfp.position = 'Fire Officer II'
        self.assertEqual(UserSerializer(self.bfp).data['position'], 'Fire Officer II')
