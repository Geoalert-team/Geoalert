from rest_framework.views import APIView
from rest_framework.response import Response
from rest_framework.permissions import IsAuthenticated
from rest_framework import status
from django.db import transaction
from django.db.models import Count, Q, Sum

from apps.hazards.models import HazardZone, HazardAlert
from apps.history.models import HistoricalRecord
from apps.reports.filters import (
    FilterError, criteria_text, day_end, day_start, filter_records, parse_report_filters,
)
from utils.permissions import IsAnalyticsViewer, IsDRRMOOfficer
from utils.audit import log_event

from django.utils import timezone
from apps.reports.models import IncidentReport
from apps.reports.serializers import (
    IncidentReportSerializer,
    IncidentReportCreateSerializer,
    IncidentReportReviewSerializer,
)
from utils.permissions import (BFP_HAZARDS, BFP_REPORTS_FIRES, BFP_ROLE, REPORT_REFUSED, IsBarangayPersonnel,
                               IsBFPPersonnel, handles, may_report, refused_text)
from apps.hazards.alerts import tell_bfp_of_report


class HazardSummaryReportView(APIView):
    """
    GET /api/reports/hazard-summary/
    Returns total hazard occurrences, breakdown by type,
    severity distribution, and affected barangays.
    DRRMO Officer / System Admin only.

    Filters (apps.reports.filters, shared with Trend Analysis):
      ?date_from=2026-01-01&date_to=2026-12-31   calendar days, Manila time
      ?barangay=1     filed under it or in one of its puroks
      ?hazard_type=1
    A filter value that can't be used is a 400 with a sentence.
    """
    permission_classes = [IsAuthenticated, IsDRRMOOfficer]

    def get(self, request):
        try:
            f = parse_report_filters(request.query_params)
        except FilterError as exc:
            return Response({'error': str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        records = filter_records(HistoricalRecord.objects.all(), f)
        criteria = criteria_text(f)
        total = records.count()

        if not total:
            log_event(
                request, 'GENERATE_REPORT', 'historical_record', '',
                f'Hazard Summary — no data. {criteria}',
            )
            return Response(
                {'error': 'Insufficient data available for selected criteria. Please expand the date range or modify filters.'},
                status=status.HTTP_200_OK
            )

        breakdown_by_type = list(
            records.values('hazard_type__name')
            .annotate(count=Count('id'))
            .order_by('-count')
        )

        severity_distribution = list(
            records.values('severity_level')
            .annotate(count=Count('id'))
            .order_by('-count')
        )

        affected_barangays = list(
            records.values('barangay__name')
            .annotate(count=Count('id'))
            .order_by('-count')
        )

        sums = records.aggregate(casualties=Sum('total_casualties'), displaced=Sum('total_displaced'))
        total_casualties = sums['casualties'] or 0
        # Displaced is left blank on the records; null says "not recorded", not "nobody"
        total_displaced = sums['displaced']

        log_event(
            request, 'GENERATE_REPORT', 'historical_record', '',
            f'Hazard Summary — {total} record(s). {criteria}',
        )

        return Response({
            'report_type':            'Hazard Summary Report',
            'generated_by':           request.user.full_name,
            'generated_at':           timezone.now(),
            'total_occurrences':      total,
            'breakdown_by_type':      breakdown_by_type,
            'severity_distribution':  severity_distribution,
            'affected_barangays':     affected_barangays,
            'total_casualties':       total_casualties,
            'total_displaced':        total_displaced,
        })


class ReportPrintedView(APIView):
    """
    POST /api/reports/printed/

        {"report": "hazard-summary" | "response-status" | "analytics",
         "criteria": "date_from=... barangay=...",
         "via": "print" | "csv" | "pdf"}

    F7: generating a report is logged by the report endpoints themselves.
    Printing, saving as PDF and downloading as CSV happen in the browser,
    where the server can't see them, so the page reports each one here
    first. That way the audit log shows which reports left the system, in
    what form, by whom and with what filters.
    """
    permission_classes = [IsAuthenticated, IsAnalyticsViewer]
    REPORTS = {
        'hazard-summary': 'Hazard Summary',
        'response-status': 'Response Status',
        'analytics': 'Trend Analysis',  # the key the page has always sent
        'models': 'Prediction models',
    }
    VIA = {'print': ('PRINT_REPORT', 'printed'),
           'pdf': ('EXPORT_REPORT', 'saved as PDF'),
           'csv': ('EXPORT_REPORT', 'downloaded as CSV')}

    def post(self, request):
        kind = request.data.get('report')
        if kind not in self.REPORTS:
            return Response({'error': f'report must be one of {list(self.REPORTS)}.'},
                            status=status.HTTP_400_BAD_REQUEST)
        via = request.data.get('via') or 'print'
        if via not in self.VIA:
            return Response({'error': f'via must be one of {list(self.VIA)}.'},
                            status=status.HTTP_400_BAD_REQUEST)
        action, verb = self.VIA[via]
        criteria = str(request.data.get('criteria') or '')[:300]
        log_event(
            request, action, 'historical_record' if kind in ('hazard-summary', 'analytics', 'models') else 'hazard_zone', '',
            f'{self.REPORTS[kind]} {verb}. {criteria}'.strip(),
        )
        return Response({'logged': True})


class ResponseStatusReportView(APIView):
    """
    GET /api/reports/response-status/
    Returns active hazards, resolved hazards, and alert
    delivery statistics. DRRMO Officer / System Admin only.

    Filters (apps.reports.filters, shared with Trend Analysis):
      ?date_from=2026-01-01&date_to=2026-12-31   calendar days, Manila time
      ?barangay=1     zones in it, and the alerts those zones issued
      ?hazard_type=1
    A filter value that can't be used is a 400 with a sentence.
    """
    permission_classes = [IsAuthenticated, IsDRRMOOfficer]

    def get(self, request):
        try:
            f = parse_report_filters(request.query_params)
        except FilterError as exc:
            return Response({'error': str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        zones = HazardZone.objects.all()
        alerts = HazardAlert.objects.all()
        if f.date_from:
            zones = zones.filter(activated_at__gte=day_start(f.date_from))
            alerts = alerts.filter(created_at__gte=day_start(f.date_from))
        if f.date_to:
            zones = zones.filter(activated_at__lte=day_end(f.date_to))
            alerts = alerts.filter(created_at__lte=day_end(f.date_to))
        if f.barangay:
            zones = zones.filter(barangay=f.barangay)
            alerts = alerts.filter(hazard_zone__barangay=f.barangay)
        if f.hazard_type:
            zones = zones.filter(hazard_type=f.hazard_type)
            alerts = alerts.filter(hazard_zone__hazard_type=f.hazard_type)
        criteria = criteria_text(f)

        active_count    = zones.filter(status='Active').count()
        resolved_count  = zones.filter(status='Resolved').count()
        archived_count  = zones.filter(status='Archived').count()
        retracted_count = zones.filter(status='Retracted').count()

        # Zones withdrawn as published in error are not hazard events — they
        # never happened — so they are reported as their own figure rather
        # than counted in the total. The alert total below still counts the
        # alerts they issued, because those alerts really did go out.
        events = zones.exclude(status='Retracted')

        if zones.count() == 0:
            log_event(
                request, 'GENERATE_REPORT', 'hazard_zone', '',
                f'Response Status — no data. {criteria}',
            )
            return Response(
                {'error': 'Insufficient data available for selected criteria. Please expand the date range or modify filters.'},
                status=status.HTTP_200_OK
            )

        alerts_by_severity = list(
            alerts.values('severity')
            .annotate(count=Count('id'))
            .order_by('-count')
        )

        log_event(
            request, 'GENERATE_REPORT', 'hazard_zone', '',
            f'Response Status — {zones.count()} zone(s). {criteria}',
        )

        return Response({
            'report_type':          'Response Status Report',
            'generated_by':         request.user.full_name,
            'generated_at':         timezone.now(),
            'active_hazards':       active_count,
            'resolved_hazards':     resolved_count,
            'archived_hazards':     archived_count,
            'retracted_hazards':    retracted_count,
            'total_hazard_events':  events.count(),
            'total_alerts_issued':  alerts.count(),
            'alerts_by_severity':   alerts_by_severity,
            
        })


class IncidentReportListCreateView(APIView):
    """
    GET  /api/reports/incidents/   → List reports
         Barangay Personnel see only their own submissions.
         DRRMO Officer / System Admin see all submissions.
         BFP Personnel see every fire report, which they decide, as
         soon as it is sent, and any older report they filed themselves.
         ?hazard_zone=<id> narrows to the reports linked to that zone.
    POST /api/reports/incidents/   → Submit a new report
         Barangay Personnel any type, for their barangay; BFP Personnel
         fires, in any barangay; System Admin any. DRRMO Officers don't
         file reports (utils/permissions.py may_report).
    """
    permission_classes = [IsAuthenticated, IsBarangayPersonnel | IsBFPPersonnel]

    def get(self, request):
        # Fetched up front, or listing N reports costs N extra queries each
        # for their photos, puroks, barangay, type and people
        reports = (
            IncidentReport.objects.all()
            .select_related('barangay', 'hazard_type', 'submitted_by', 'reviewed_by')
            .prefetch_related('photos', 'puroks')
        )

        role = request.user.role.name if request.user.role else None
        if role == 'Barangay_Personnel':
            reports = reports.filter(submitted_by=request.user)
        elif role == BFP_ROLE:
            reports = reports.filter(Q(hazard_type__name__iregex=rf'^({"|".join(BFP_HAZARDS)})$')
                                     | Q(submitted_by=request.user))

        status_filter = request.query_params.get('status')
        if status_filter:
            reports = reports.filter(status=status_filter)

        # The reports a zone was published from or joined, for the resolve
        # form: DRRMO sees what the barangay sent before closing the zone.
        zone = request.query_params.get('hazard_zone')
        if zone:
            import uuid
            try:
                zone = uuid.UUID(zone)
            except ValueError:
                return Response({'hazard_zone': 'Not a hazard zone id.'}, status=status.HTTP_400_BAD_REQUEST)
            reports = reports.filter(hazard_zone_id=zone)

        # For drawing a zone around reported spots: only pinned, not
        # rejected, of one hazard type, from the last few hours.
        params = request.query_params
        if (params.get('located') or '').lower() in ('1', 'true', 'yes'):
            reports = reports.filter(location__isnull=False).exclude(status='Rejected')
        hazard_name = (params.get('hazard_type_name') or '').strip()
        if hazard_name:
            reports = reports.filter(hazard_type__name__iexact=hazard_name)
        try:
            since_hours = float(params.get('since_hours')) if params.get('since_hours') else None
        except ValueError:
            since_hours = None
        if since_hours:
            from datetime import timedelta
            from django.utils import timezone
            reports = reports.filter(submitted_at__gte=timezone.now() - timedelta(hours=min(since_hours, 24 * 14)))

        # context carries the request so photo URLs come back absolute
        return Response(
            IncidentReportSerializer(reports, many=True, context={'request': request}).data
        )

    def post(self, request):
        if not may_report(request.user):
            return Response({'error': REPORT_REFUSED}, status=status.HTTP_403_FORBIDDEN)
        # request.data covers both JSON and multipart/form-data, so a report
        # with photos and one without arrive through the same path. DRF's
        # MultiPartParser is on by default; nothing here needs to know which
        # was used.
        serializer = IncidentReportCreateSerializer(data=request.data)
        if not serializer.is_valid():
            return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)
        # The BFP files fires only, so not one with no type either; the other
        # types come from the barangays
        if not may_report(request.user, serializer.validated_data.get('hazard_type') or ''):
            return Response({'hazard_type': BFP_REPORTS_FIRES}, status=status.HTTP_400_BAD_REQUEST)

        # Barangay personnel speak for their own barangay only: a report filed
        # for another one would alert, and be counted against, a place they
        # don't represent. An older account with no barangay set is let
        # through, as alert routing already does for such accounts.
        # BFP personnel report a fire anywhere in the city, and decide it
        own = request.user.assigned_barangay
        chosen = serializer.validated_data.get('barangay')
        if (request.user.role and request.user.role.name == 'Barangay_Personnel'
                and own is not None and chosen is not None and chosen.id != own.id):
            return Response(
                {'barangay': f'You can only report for Barangay {own.name}, the barangay your account is assigned to.'},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # One transaction around the report and its photos. An upload that
        # fails halfway would otherwise leave a report claiming pictures it
        # does not have, which is worse than a submission that plainly
        # failed and can be retried.
        # The reporter's position is the one on their account, set by an
        # admin; the form's choice counts only for an account without one
        account_position = (request.user.position or '').strip()
        extra = {'position': account_position} if account_position else {}
        with transaction.atomic():
            report = serializer.save(submitted_by=request.user, **extra)
        log_event(
            request, 'SUBMIT_REPORT', 'incident_report', report.id,
            f'{getattr(report.hazard_type, "name", "No type")} report for '
            f'{getattr(report.barangay, "name", "no barangay")}, {report.photos.count()} photo(s)',
        )

        # The BFP hears of a fire as soon as it is reported: it is theirs to
        # decide (tell_bfp_of_report skips other types)
        tell_bfp_of_report(report)

        return Response(
            IncidentReportSerializer(report, context={'request': request}).data,
            status=status.HTTP_201_CREATED
        )


class IncidentReportReviewView(APIView):
    """
    PATCH /api/reports/incidents/<id>/review/
    DRRMO Officer / System Admin, for any type but fire: a fire report is
    decided by the BFP through .../decide/ (apps/reports/decide_views.py).
    Body: { "status": "Validated" | "Rejected", "review_note": "..." }
    """
    permission_classes = [IsAuthenticated, IsBFPPersonnel]

    def patch(self, request, pk):
        try:
            report = IncidentReport.objects.select_related('hazard_type').get(pk=pk)
        except IncidentReport.DoesNotExist:
            return Response({'error': 'Report not found'}, status=status.HTTP_404_NOT_FOUND)
        if not handles(request.user, report.hazard_type):
            return Response({'error': refused_text(report.hazard_type)},
                            status=status.HTTP_403_FORBIDDEN)

        # A fire report has one way to be decided, which also puts it on the
        # map: POST .../decide/ (apps/reports/decide_views.py)
        if report.hazard_type and report.hazard_type.name.lower() == 'fire':
            return Response({'error': 'Fire reports are approved or rejected with the fire decision.'},
                            status=status.HTTP_400_BAD_REQUEST)

        serializer = IncidentReportReviewSerializer(report, data=request.data, partial=True)
        if not serializer.is_valid():
            return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

        report = serializer.save(
            reviewed_by=request.user,
            reviewed_at=timezone.now()
        )
        log_event(request, 'REVIEW_REPORT', 'incident_report', report.id,
                  f'Marked {report.status}' + (f': {report.review_note}' if report.review_note else ''))
        return Response(IncidentReportSerializer(report, context={'request': request}).data)