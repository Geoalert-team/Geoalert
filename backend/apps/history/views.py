import logging
import re
from datetime import date, timedelta

from django.utils import timezone
from rest_framework.views import APIView
from rest_framework.response import Response
from rest_framework.permissions import AllowAny, IsAuthenticated
from django.db.models import Count, Q

from apps.history.flood_landslide import SUBCATEGORIES
from apps.history.job_auth import ModelJobTokenPermission
from apps.history.models import HistoricalRecord
from apps.history.serializers import STAFF_ONLY_FIELDS, HistoricalRecordDetailSerializer, HistoricalRecordSerializer
from utils.audit import log_event
from utils.permissions import BFP_HAZARDS, IsBFPPersonnel, IsDRRMOOfficer, handles, is_bfp, type_key

logger = logging.getLogger(__name__)


def _filtered(request):
    """
    (records, None) narrowed by ?barangay, ?purok, ?severity, ?date_from and
    ?date_to, or (None, error response). The hazard type is left to the caller.
    """
    # Sent once per record, the barangay's outline was most of this query's data
    records = HistoricalRecord.objects.select_related('hazard_type', 'barangay').defer('barangay__boundary')

    barangay = request.query_params.get('barangay')
    purok = (request.query_params.get('purok') or '').strip()
    if purok and not barangay:
        return None, Response({'error': 'purok needs a barangay.'}, status=400)
    if purok and purok != 'none':
        try:
            purok = int(purok)
        except ValueError:
            return None, Response({'error': 'purok must be an id or "none".'}, status=400)
    if barangay:
        from apps.history.area import barangay_records
        records = records.filter(id__in=barangay_records(barangay))
    if purok == 'none':
        records = records.filter(barangay_id=barangay, puroks__isnull=True)
    elif purok:
        records = records.filter(puroks__id=purok)

    severity = request.query_params.get('severity')
    if severity:
        records = records.filter(severity_level=severity)

    date_from = request.query_params.get('date_from')
    if date_from:
        records = records.filter(occurred_at__gte=date_from)

    date_to = request.query_params.get('date_to')
    if date_to:
        records = records.filter(occurred_at__lte=date_to)
    return records, None


class HistoricalRecordListView(APIView):
    """
    GET /api/history/
    Returns historical hazard records with search filters, newest first.
    Public access — no login required.

    Filters:
      ?barangay=1      filed under it, or linked to one of its puroks
                       (apps/history/area.py), each record once
      ?purok=12  or  ?purok=none   with ?barangay: one purok's records, or
                       the barangay's records that name no purok
      ?hazard_type=1   or   ?hazard_type_name=Flood   or   ?types=Fire,Flood
      ?severity=Red
      ?date_from=2026-01-01&date_to=2026-12-31

    Paging (optional): ?limit=5&offset=10 returns one page as
      {"count": total matching, "results": [...],
       "type_counts": [{"name": "Flood", "count": 12}, ...]}
    where type_counts ignores the hazard type filter, so a client can show
    one chip per type. Without limit the plain list is returned, as before.
    """
    permission_classes = [AllowAny]
    MAX_LIMIT = 50

    def get(self, request):
        records, error = _filtered(request)
        if error:
            return error

        # Counts per hazard type before narrowing to one type
        all_types = records

        hazard_type = request.query_params.get('hazard_type')
        if hazard_type:
            records = records.filter(hazard_type_id=hazard_type)

        hazard_type_name = request.query_params.get('hazard_type_name')
        if hazard_type_name:
            records = records.filter(hazard_type__name__iexact=hazard_type_name)

        types = _type_names(request)
        if types:
            records = records.filter(_any_type(types))

        # Ties on the date are broken by id so pages never repeat or skip a record
        records = records.order_by('-occurred_at', 'id')

        # The zone a record came from leads to its barangay reports, which only
        # staff can open; the record's detail view already keeps it from the
        # public (STAFF_ONLY_FIELDS), and now the list does too.
        def rows(queryset):
            data = HistoricalRecordSerializer(queryset, many=True).data
            if not request.user.is_authenticated:
                for row in data:
                    row.pop('hazard_zone', None)
            return data

        if 'limit' not in request.query_params:
            return Response(rows(records))

        try:
            limit = min(max(int(request.query_params.get('limit')), 1), self.MAX_LIMIT)
            offset = max(int(request.query_params.get('offset', 0)), 0)
        except (TypeError, ValueError):
            return Response({'error': 'limit and offset must be whole numbers.'}, status=400)

        type_counts = [
            {'name': row['hazard_type__name'], 'count': row['count']}
            for row in (
                all_types.exclude(hazard_type__isnull=True)
                .values('hazard_type__name')
                .annotate(count=Count('id'))
                .order_by('-count', 'hazard_type__name')
            )
        ]
        page = records[offset:offset + limit]
        return Response({
            'count': records.count(),
            'results': rows(page),
            'type_counts': type_counts,
        })


class HistoricalRecordDetailView(APIView):
    """
    GET /api/history/<id>/
    Returns a single historical record. Public access, opened from the
    map's past hazards; DRRMO staff also get STAFF_ONLY_FIELDS, and BFP
    personnel get them on a fire or a flood.
    """
    permission_classes = [AllowAny]

    def get(self, request, pk):
        from utils.permissions import IsDRRMOOfficer

        try:
            record = (HistoricalRecord.objects
                      .select_related('barangay', 'hazard_type')
                      .prefetch_related('puroks')
                      .get(pk=pk))
        except HistoricalRecord.DoesNotExist:
            return Response(
                {'error': 'Historical record not found'},
                status=404
            )
        # In full: the BFP figures, the puroks and the exact location too
        data = HistoricalRecordDetailSerializer(record).data
        staff = IsDRRMOOfficer().has_permission(request, self) or (
            is_bfp(request.user) and handles(request.user, record.hazard_type))
        if not staff:
            for name in STAFF_ONLY_FIELDS:
                data.pop(name, None)
        return Response(data)


def _type_names(request):
    """?types=Flood,Fire as a list of names; empty means every type."""
    return [t.strip() for t in (request.query_params.get('types') or '').split(',') if t.strip()]


def _any_type(names):
    """A filter matching records of any of these hazard type names, ignoring case."""
    match = Q()
    for name in names:
        match |= Q(hazard_type__name__iexact=name)
    return match


class PurokLevelsView(APIView):
    """
    GET /api/history/purok-levels/?types=Flood,Fire
    Each purok's level from how often it was hit, per hazard type, for the
    map's purok colours. Public access.

      {"thresholds": {"years", "moderate", "extreme"},
       "results": [{"purok": id, "type": "Fire", "count": 3, "level": "Orange"}]}

    Puroks with no past event are left out. Without ?types, every type;
    unknown names match nothing.
    """
    permission_classes = [AllowAny]

    def get(self, request):
        from apps.history.purok_levels import level_for, purok_counts, thresholds

        t = thresholds()
        since = timezone.now() - timedelta(days=365 * t['years'])
        counts = purok_counts(since, _type_names(request))
        results = [
            {'purok': purok, 'type': kind, 'count': n, 'level': level_for(n, t)}
            for (purok, kind), n in sorted(counts.items())
        ]
        return Response({'thresholds': t, 'results': results})


class AreaHistoryView(APIView):
    """
    GET /api/history/area/?barangay=7[&purok=12|none][&types=Fire][&period=all]
    One barangay's past hazards, or one of its puroks', for the map's
    barangay panel and the History page's Purok filter. Public access;
    DRRMO staff also get each event's BFP address and damage.

    In the history period (Settings) unless ?period=all. With no purok:
    the total, each purok with history (count, level), how many records
    name no purok, and the events. With purok=<id>: that purok only; with
    purok=none: the barangay's records that name no purok.
    See apps/history/area.py.
    """
    permission_classes = [AllowAny]

    def get(self, request):
        from apps.barangays.models import Barangay, Purok
        from apps.history.area import area_history
        from apps.history.purok_levels import thresholds
        from utils.permissions import IsDRRMOOfficer

        try:
            barangay = Barangay.objects.get(pk=int(request.query_params.get('barangay', '')))
        except ValueError:
            return Response({'error': 'barangay must be an id.'}, status=400)
        except Barangay.DoesNotExist:
            return Response({'error': 'Barangay not found'}, status=404)

        purok = (request.query_params.get('purok') or '').strip() or None
        if purok is not None and purok != 'none':
            try:
                purok_id = int(purok)
            except ValueError:
                return Response({'error': 'purok must be an id or "none".'}, status=400)
            purok = Purok.objects.filter(pk=purok_id, barangay=barangay).first()
            if purok is None:
                return Response({'error': f'That purok is not in Barangay {barangay.name}.'}, status=400)

        since = None
        if request.query_params.get('period') != 'all':
            since = timezone.now() - timedelta(days=365 * thresholds()['years'])

        staff = IsDRRMOOfficer().has_permission(request, self)
        return Response(area_history(barangay, purok, _type_names(request), since, staff))


def _forecast_events():
    """Every historical record as the forecast reads it, months in local time."""
    from apps.history.forecast import as_local

    records = HistoricalRecord.objects.values(
        'barangay_id', 'barangay__name', 'hazard_type__name',
        'occurred_at', 'severity_level',
    )
    tz = timezone.get_current_timezone()
    return [
        {
            'barangay_id': r['barangay_id'],
            'barangay': r['barangay__name'],
            'hazard': r['hazard_type__name'],
            'when': as_local(r['occurred_at'], tz),
            'severity': r['severity_level'],
        }
        for r in records
    ]


PUBLIC_CACHE = 'public, max-age=600'
# Fire's chance by month, flood and landslide susceptibility (docs/design/specs/2026-11-24-flood-susceptibility-model-design.md,
# 2026-11-24-landslide-susceptibility-model-design.md)
FORECAST_HAZARDS = ('Fire', 'Flood', 'Landslide')
FORECAST_ONLY = 'Only fire, flood and landslide have prediction models.'
SUSCEPTIBILITY_NOT_BY_MONTH = 'Flood and landslide susceptibility do not change by month.'
BOTH_PARAMETERS = 'Use hazards or hazard_type_name, not both.'
BASIS_REBUILDING = "Fire's prediction model is being rebuilt, so no chances are shown until it is trained."


def _public(response):
    """The same answer for everyone with these parameters: browsers and a CDN may reuse it for 10 minutes."""
    response['Cache-Control'] = PUBLIC_CACHE
    return response


def basis_method(model=None) -> str:
    """The forecast's basis line: what its chances come from (the fire model, once it can be used)."""
    from apps.history import fire_purok

    return fire_purok.BASIS if isinstance(model, fire_purok.FireModel) else BASIS_REBUILDING


def parse_hazards(params):
    """
    The hazards a forecast request covers, in the order Fire, Flood, Landslide: ?hazards=Fire,Flood or
    ?hazard_type_name=Flood, read without regard to case or spaces; neither means fire. Raises ValueError with a
    sentence for the page when both are given or any name is not one of the three (FORECAST_ONLY).
    """
    listed = (params.get('hazards') or '').strip()
    single = (params.get('hazard_type_name') or '').strip()
    if listed and single:
        raise ValueError(BOTH_PARAMETERS)
    names = {n.strip().lower() for n in (listed or single).split(',') if n.strip()}
    known = {h.lower(): h for h in FORECAST_HAZARDS}
    if any(n not in known for n in names):
        raise ValueError(FORECAST_ONLY)
    return [h for h in FORECAST_HAZARDS if h.lower() in names] if names else ['Fire']


def forecast_result(*, month, day, year, barangay, years, now, hazards=('Fire',)) -> dict:
    """
    The fire forecast for a period, as GET /api/history/forecast/ serves it
    (HistoricalForecastView, which parses the request into these); `now` is
    the local time it is read at. The rows' history (years hit, what
    happened) comes from the records; every figure from the fire model
    (fire_purok), with `purok_results` per purok. When the model can't be
    used (not trained yet, or trained on another purok map) every row is
    unavailable with the reason, never a counted figure.
    """
    from apps.history import fire_purok, flood_purok, forecast_rows, landslide_purok
    from apps.history.forecast import empty_profile, seasonal_forecast

    fires = [e for e in _forecast_events() if (e['hazard'] or '').lower() == 'fire']
    result = seasonal_forecast(fires, month, now, max_years=years, day=day, year=year)
    result['profile'] = empty_profile()
    result['profile_barangay'] = barangay
    result['hazard_type'] = 'Fire'
    model = fire_purok.load()
    result['basis'] = {
        'records': len(fires),
        'method': basis_method(model),
    }
    result['model_hazards'] = []
    result['unavailable_hazards'] = []
    result['profile_method'] = 'unavailable'
    if isinstance(model, str):
        forecast_rows.mark_unavailable(result, 'Fire', forecast_rows.places(), model)
        forecast_rows.mark_profile_unavailable(result)
        result['purok_results'] = []
    else:
        fire_purok.apply(result, model, month, day, year, now.date())
    if 'Fire' not in hazards:
        # No fire rows, and no 12-month chart, since susceptibility is the same every month
        asked = [h for h in hazards if h in ('Flood', 'Landslide')]
        result.update(results=[], by_barangay=[], purok_results=[], model_hazards=[], unavailable_hazards=[],
                      hazard_type=asked[0])
        forecast_rows.mark_profile_unavailable(result)
        result['profile_reason'] = (SUSCEPTIBILITY_NOT_BY_MONTH if len(asked) > 1 else
                                    flood_purok.NOT_BY_MONTH if asked[0] == 'Flood' else landslide_purok.NOT_BY_MONTH)
    if 'Flood' in hazards:
        flood = flood_purok.load()
        result['flood'] = flood_purok.flood_block(flood)
        result['flood_results'] = [] if isinstance(flood, str) else flood_purok.purok_rows(flood)
        if 'Fire' not in hazards:
            result['basis'] = {'records': 0,
                               'method': flood if isinstance(flood, str) else flood_purok.basis(flood)}
    if 'Landslide' in hazards:
        landslide = landslide_purok.load()
        result['landslide'] = landslide_purok.landslide_block(landslide)
        result['landslide_results'] = [] if isinstance(landslide, str) else landslide_purok.purok_rows(landslide)
        if 'Fire' not in hazards and 'Flood' not in hazards:
            result['basis'] = {'records': 0, 'method': landslide if isinstance(landslide, str)
                               else landslide_purok.basis(landslide)}
    return result


class HistoricalForecastView(APIView):
    """
    GET /api/history/forecast/?month=11
    The chance of a reported fire per barangay for a period, as a heads-up
    for preparing, not an alert. Public.

    `probability` is the chance of at least one reported fire in the period,
    from 0 to 1, and `level` is Low, Moderate or High on the chance for the
    MONTH, also in the week view. "None" means no figure: a row with
    `method: unavailable` has a `reason`, and fire is then named in
    `unavailable_hazards`. Flood and landslide carry susceptibility classes
    per purok instead (flood_purok, landslide_purok), the same every period.

    `purok_results` has one row per purok from the fire risk model
    (fire_purok): {purok_id, barangay_id, probability, level (Red, Orange or
    Green, the month's), interval (80%), limited_data}; empty when fire has
    no figures. A barangay row's chance is 1 − e^(−Σ −ln(1 − p)) over its puroks.

      ?month=1-12            defaults to next month
      ?year=2024             with month: that month in that year; once it has
                             started, each row also has `actual`, what
                             happened in it
      ?date=2027-11-15       instead of month: the week around that date
      ?hazards=Fire,Flood,Landslide
                             Any of the three (or ?hazard_type_name=Fire,
                             Flood or Landslide, not both); any other name is
                             a 400. Flood adds `flood` and `flood_results`
                             (flood_purok), Landslide `landslide` and
                             `landslide_results` (landslide_purok), the same
                             for every period
      ?barangay=7            the 12-month profile is that barangay's
      ?years=10              how many past years the history reads (1-10)

    Sent with Cache-Control public, max-age=600.
    """
    permission_classes = [AllowAny]

    def get(self, request):
        from apps.history.forecast import MAX_YEARS

        now = timezone.localtime()
        day = year = None
        if request.query_params.get('date'):
            try:
                on = date.fromisoformat(request.query_params['date'])
            except ValueError:
                return Response({'error': 'date must be a real date, like 2027-11-15.'}, status=400)
            month, day, year = on.month, on.day, on.year
        else:
            try:
                month = int(request.query_params.get('month') or (now.month % 12 + 1))
                if not 1 <= month <= 12:
                    raise ValueError
            except (TypeError, ValueError):
                return Response({'error': 'month must be a number from 1 to 12.'}, status=400)
            if request.query_params.get('year'):
                try:
                    year = int(request.query_params['year'])
                    if not 1900 <= year <= 2100:
                        raise ValueError
                except ValueError:
                    return Response({'error': 'year must be a year from 1900 to 2100.'}, status=400)
        if year is not None and not 1900 <= year <= 2100:
            return Response({'error': 'date must be in a year from 1900 to 2100.'}, status=400)
        try:
            years = min(max(int(request.query_params.get('years', MAX_YEARS)), 1), MAX_YEARS)
        except (TypeError, ValueError):
            years = MAX_YEARS

        try:
            hazards = parse_hazards(request.query_params)
        except ValueError as exc:
            return Response({'error': str(exc)}, status=400)
        barangay = request.query_params.get('barangay')
        try:
            barangay = int(barangay) if barangay else None
        except ValueError:
            return Response({'error': 'barangay must be an id.'}, status=400)
        return _public(Response(forecast_result(month=month, day=day, year=year, barangay=barangay, years=years,
                                                now=now, hazards=hazards)))


REPORT_MISSING = "The fire model's report is missing; rerun train_fire_model."


def fire_accuracy_entry() -> dict:
    """
    Fire's entry on the accuracy card. One shape whether or not the model can
    be used: {'hazard': 'Fire', 'kind': 'fire_purok', 'status', ...}; 'in_use'
    with the model's report (train_fire_model) and `logged`, the purok log's
    prospective score (prediction_log.prospective_summary), else 'unavailable'
    with the reason.
    """
    from apps.history import fire_purok

    base = {'hazard': 'Fire', 'kind': 'fire_purok'}
    model = fire_purok.load()
    if isinstance(model, str):
        return {**base, 'status': 'unavailable', 'reason': model}
    if model.report is None:
        return {**base, 'status': 'unavailable', 'reason': REPORT_MISSING}
    from apps.history.prediction_log import prospective_summary
    # The honest purok test: logged chances scored on fires that came after them (None until a month is over)
    return {**base, **model.report, 'status': 'in_use', 'logged': prospective_summary(timezone.localdate())}


FLOOD_REPORT_MISSING = "The flood model's report is missing; rerun train_flood_model."


def flood_accuracy_entry() -> dict:
    """
    Flood's entry on the accuracy card: {'hazard': 'Flood', 'kind': 'flood_purok', 'status', ...}; 'in_use' with the
    model's report (train_flood_model) and `since_publishing` (new located floods checked against the published
    classes), else 'unavailable' with the reason.
    """
    from apps.history import flood_purok

    base = {'hazard': 'Flood', 'kind': 'flood_purok'}
    model = flood_purok.load()
    if isinstance(model, str):
        return {**base, 'status': 'unavailable', 'reason': model}
    if model.report is None:
        return {**base, 'status': 'unavailable', 'reason': FLOOD_REPORT_MISSING}
    return {**base, **model.report, 'status': 'in_use', 'since_publishing': flood_purok.since_publishing(model)}


def landslide_accuracy_entry() -> dict:
    """
    Landslide's entry on the accuracy card: {'hazard': 'Landslide', 'kind': 'landslide_purok', 'status', ...};
    'in_use' with the model's report (train_landslide_model), its `basis` sentence and `since_publishing` (new located landslides checked
    against the published classes), else 'unavailable' with the reason.
    """
    from apps.history import landslide_purok

    base = {'hazard': 'Landslide', 'kind': 'landslide_purok'}
    model = landslide_purok.load()
    if isinstance(model, str):
        return {**base, 'status': 'unavailable', 'reason': model}
    if model.report is None:
        return {**base, 'status': 'unavailable', 'reason': landslide_purok.REPORT_MISSING}
    return {**base, **model.report, 'status': 'in_use', 'basis': landslide_purok.basis(model),
            'since_publishing': landslide_purok.since_publishing(model)}


class ForecastAccuracyView(APIView):
    """
    GET /api/history/forecast/accuracy/
    How the fire model did on fires it never saw, and how the flood
    susceptibility model did on floods it never saw, and the landslide model on
    landslides it never saw (their saved reports). Sent with Cache-Control public, max-age=600.
    """
    permission_classes = [AllowAny]

    def get(self, request):
        return _public(Response({'hazards': [fire_accuracy_entry(), flood_accuracy_entry(), landslide_accuracy_entry()]}))


class FloodReadinessView(APIView):
    """
    GET /api/history/forecast/readiness/
    Whether there is enough located flood data to improve the flood
    predictions (flood_purok.readiness): located flood days on record against
    what a flood forecast would need, and new located floods since the flood
    map was published against the review threshold; `landslide_spots` is the
    located landslide spots against the floor for own data. Counts only, never a
    location; it changes nothing. Sent with Cache-Control public, max-age=600.
    """
    permission_classes = [AllowAny]

    def get(self, request):
        from apps.history import flood_purok, landslide_purok

        return _public(Response({**flood_purok.readiness(), 'landslide_spots': landslide_purok.readiness_line()}))


class ModelUpdatesView(APIView):
    """
    GET /api/history/forecast/updates/
    The latest automatic retraining attempts: when, what was decided and why.
    No model, report or location. Sent with Cache-Control public, max-age=600.
    """
    permission_classes = [AllowAny]

    def get(self, request):
        from apps.history import model_fits

        return _public(Response({'updates': model_fits.attempts()}))


class ModelJobDataView(APIView):
    """
    GET /api/history/model-job/data/?hazard=fire|flood|landslide&outlines=1
    The retraining job's training data. Token only, never cached. Fire has
    purok ids only; flood and landslide spots carry their purok and their
    lon/lat (the job needs the point), in this token-only response only;
    outlines come only with outlines=1.
    """
    authentication_classes = []
    permission_classes = [ModelJobTokenPermission]

    def get(self, request):
        from apps.history import model_fits

        hazard = request.query_params.get('hazard')
        if hazard not in ('fire', 'flood', 'landslide'):
            response = Response({'detail': 'hazard must be fire, flood or landslide.'}, status=400)
        else:
            try:
                data = model_fits.training_data(hazard, outlines=request.query_params.get('outlines') == '1')
                response = Response(data)
            except model_fits.OutlinesChanged:
                response = Response({'detail': 'The purok map changed while the data was read; try again.'},
                                    status=409)
        response['Cache-Control'] = 'no-store'
        return response


class ModelJobAttemptView(APIView):
    """
    POST /api/history/model-job/attempts/
    The retraining job reports one attempt. Token only. A fit the site cannot
    read, or a bad payload, is refused with 400 and nothing changes.
    """
    authentication_classes = []
    permission_classes = [ModelJobTokenPermission]

    def post(self, request):
        from apps.barangays.models import Purok
        from apps.history import model_fits

        try:
            fit = model_fits.record_attempt(request.data, Purok.outlines_version(), check=model_fits.site_check)
        except ValueError as exc:
            return Response({'detail': str(exc)}, status=400)
        return Response({'id': fit.pk, 'result': fit.result, 'is_live': fit.is_live}, status=201)


class EventOptionsView(APIView):
    """The flood and landslide close form's list: sub categories by hazard type name."""
    permission_classes = [IsAuthenticated, IsBFPPersonnel]

    def get(self, request):
        return Response({'subcategories': SUBCATEGORIES})


class HistoryExportView(APIView):
    """
    GET /api/history/export/?file=xlsx|csv&types=Fire,Flood
    The records in the BFP fire log's columns A-W (apps/history/export.py),
    newest first. DRRMO staff only, and BFP personnel for fires and floods:
    the log has the exact address and the damage. Takes the list's barangay,
    purok and date filters; ?types are hazard type names, every type when
    left out (for BFP, only fires and floods whatever is asked). A file that
    leaves the system, so it is logged, as the report prints are.
    """
    permission_classes = [IsAuthenticated, IsBFPPersonnel]
    FILES = {
        'xlsx': ('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Excel'),
        'csv': ('text/csv; charset=utf-8', 'CSV'),
    }

    def get(self, request):
        from django.http import HttpResponse
        from apps.history.export import log_row, to_csv, to_xlsx

        kind = request.query_params.get('file') or 'xlsx'
        if kind not in self.FILES:
            return Response({'error': f'file must be one of {list(self.FILES)}.'}, status=400)
        records, error = _filtered(request)
        if error:
            return error
        types = _type_names(request)
        if is_bfp(request.user):
            # Fire and Flood as the BFP's own, narrowed to what was asked
            asked = {type_key(t) for t in types}
            types = [t.capitalize() for t in BFP_HAZARDS if not asked or t in asked]
            if not types:  # only other types asked for: none of them is BFP's
                records = records.none()
        if types:
            records = records.filter(_any_type(types))
        records = records.prefetch_related('puroks').order_by('-occurred_at', 'id')

        rows = [log_row(r) for r in records]
        content_type, label = self.FILES[kind]
        body = to_xlsx(rows) if kind == 'xlsx' else to_csv(rows)
        # history-fire-flood-2026-10-29.xlsx
        words = [re.sub(r'[^a-z0-9]+', '', t.lower()) for t in types]
        name = '-'.join(['history', *filter(None, words), timezone.localdate().isoformat()])

        criteria = ' '.join(f'{k}={v}' for k, v in request.query_params.items() if k != 'file' and v)
        log_event(request, 'EXPORT_REPORT', 'historical_record', '',
                  f'History downloaded as {label}: {len(rows)} record(s). {criteria}'[:300].strip())
        response = HttpResponse(body, content_type=content_type)
        response['Content-Disposition'] = f'attachment; filename="{name}.{kind}"'
        return response
