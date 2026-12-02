from rest_framework import serializers
from rest_framework_gis.serializers import GeoFeatureModelSerializer
from rest_framework_gis.fields import GeometryField
from django.contrib.gis.geos import MultiPolygon, Polygon
from apps.hazards.geometry import city_outline, clip_to_city
from apps.hazards.models import HazardType, HazardZone


class HazardTypeSerializer(serializers.ModelSerializer):
    class Meta:
        model  = HazardType
        fields = ['id', 'name', 'logo_class', 'is_active']


class HazardZoneGeoSerializer(GeoFeatureModelSerializer):
    """
    Returns hazard zones as proper GeoJSON FeatureCollection.
    This is what Leaflet.js consumes directly.
    """
    hazard_type_name = serializers.CharField(
        source='hazard_type.name', read_only=True, default=None
    )
    barangay_name = serializers.CharField(
        source='barangay.name', read_only=True, default=None
    )
    approved_by_name = serializers.CharField(
        source='approved_by.full_name', read_only=True, default=None
    )
    # As drawn, before cutting at the city boundary: what reshaping starts from
    outline = GeometryField(read_only=True)
    # With ?bbox=: 'whole' when the zone lies entirely inside the box
    # (ST_Within), 'partial' when it crosses the edge. Null without a bbox.
    in_view = serializers.SerializerMethodField()
    pins = serializers.SerializerMethodField()
    started_at = serializers.SerializerMethodField()

    hazard_type_id = serializers.IntegerField(read_only=True, default=None)
    barangay_ids = serializers.SerializerMethodField()
    barangay_names = serializers.SerializerMethodField()
    alerted_at = serializers.SerializerMethodField()

    def _affected(self, obj):
        """Every barangay the zone touches; a spatial query, so once per object."""
        cached = getattr(obj, '_affected_cache', None)
        if cached is None:
            from apps.hazards.alerts import affected_barangays
            cached = sorted(affected_barangays(obj), key=lambda b: b.id)
            obj._affected_cache = cached
        return cached

    def get_barangay_ids(self, obj):
        return [b.id for b in self._affected(obj)]

    def get_barangay_names(self, obj):
        return [b.name for b in self._affected(obj)]

    def get_alerted_at(self, obj):
        """When residents were last alerted (the latest alert's time); null when never."""
        if hasattr(obj, 'latest_alert_at'):
            latest = obj.latest_alert_at
        else:
            from django.db.models import Max
            latest = obj.hazardalert_set.aggregate(m=Max('created_at'))['m']
        return serializers.DateTimeField().to_representation(latest) if latest else None

    def get_started_at(self, obj):
        """When it started by its reports (the earliest); null for a zone drawn with no report."""
        started = [r.started_at for r in obj.incidentreport_set.all() if r.started_at]
        return serializers.DateTimeField().to_representation(min(started)) if started else None

    def get_pins(self, obj):
        """
        [{lat, lng, purok_id, purok_name}] for a zone made from reports,
        whatever its type: one per purok its reports name (a point inside
        each), or the report's own location when it names none (no purok).
        [] for a zone drawn by an officer with no report; the map places that
        one itself. purok_id lets the map outline the purok while the
        hazard's panel is open.
        """
        pins, seen = [], set()
        for report in obj.incidentreport_set.all():
            puroks = list(report.puroks.all())
            for purok in puroks:
                if purok.id in seen:
                    continue
                seen.add(purok.id)
                p = purok.boundary.point_on_surface
                pins.append({'lat': round(p.y, 6), 'lng': round(p.x, 6),
                             'purok_id': purok.id, 'purok_name': purok.name})
            if not puroks and report.location is not None:
                pins.append({'lat': round(report.location.y, 6), 'lng': round(report.location.x, 6),
                             'purok_id': None, 'purok_name': None})
        return pins

    def get_in_view(self, obj):
        within = self.context.get('within_ids')
        if within is None:
            return None
        return 'whole' if obj.id in within else 'partial'

    # Left out of the public map's copy (context public=True): who approved an
    # Extreme alert is a staff member's name, a raise still waiting for a
    # second officer hasn't been decided, and the hand-drawn outline is only
    # for staff reshaping the zone.
    STAFF_ONLY = ('approved_by_name', 'pending_severity', 'pending_at', 'outline')

    def to_representation(self, instance):
        feature = super().to_representation(instance)
        if self.context.get('public'):
            for name in self.STAFF_ONLY:
                feature['properties'].pop(name, None)
        return feature

    class Meta:
        model       = HazardZone
        geo_field   = 'geometry'
        fields = [
            'id', 'barangay', 'barangay_name', 'hazard_type_name',
            'severity', 'status', 'description',
            'activated_at', 'resolved_at', 'started_at',
            # Second approval for Extreme alerts
            'approved_by_name', 'approved_at', 'auto_released',
            'outline',
            # A raise to Extreme waiting for a second officer
            'pending_severity', 'pending_at',
            'in_view',
            # A fire made from reports: one pin per purok, drawn instead of
            # the zone's shading and outline
            'pins',
            # What the resident bell matches on and times its window by
            'hazard_type_id', 'barangay_ids', 'barangay_names', 'alerted_at',
        ]


class HazardZoneSerializer(serializers.ModelSerializer):
    hazard_type = HazardTypeSerializer(read_only=True)
    barangay_name = serializers.CharField(
        source='barangay.name', read_only=True, default=None
    )
    retracted_by_name = serializers.CharField(
        source='retracted_by.full_name', read_only=True, default=None
    )
    published_by_name = serializers.CharField(
        source='published_by.full_name', read_only=True, default=None
    )
    approved_by_name = serializers.CharField(
        source='approved_by.full_name', read_only=True, default=None
    )

    class Meta:
        model  = HazardZone
        fields = [
            'id', 'barangay', 'barangay_name', 'published_by', 'hazard_type',
            'severity', 'status', 'description',
            'activated_at', 'resolved_at',
            # Withdrawal, so the DRRMO list can say who withdrew it and why
            'retracted_at', 'retracted_by_name', 'retraction_reason',
            'published_by_name',
            # Second approval for Extreme alerts
            'approved_by_name', 'approved_at', 'auto_released',
            # A raise to Extreme waiting for a second officer
            'pending_severity', 'pending_at',
        ]


def clean_zone_geometry(value):
    """
    A hazard zone geometry from the map, made safe to save.

    Returns (clipped, outline): the MultiPolygon to store, repaired and cut
    at the city boundary, and the outline as drawn (a Polygon, or None when
    the client sent something else), kept so the zone can be reshaped later.
    Raises ValidationError with a sentence the officer can act on.
    """
    if value.geom_type not in ('Polygon', 'MultiPolygon'):
        raise serializers.ValidationError(
            f'A hazard zone must be an area, not a {value.geom_type}.'
        )

    # GeoJSON is WGS84 by definition, but a geometry that arrives without
    # an SRID is rejected by PostGIS when the column declares 4326.
    if not getattr(value, 'srid', None):
        value.srid = 4326
    outline = value.clone() if isinstance(value, Polygon) else None

    # HazardZone.geometry is a MultiPolygonField. GeoDjango will not
    # coerce a Polygon into one — it raises outright — so a client that
    # sends the simpler single-polygon GeoJSON (the map's publish form,
    # an API client, a seeder) gets wrapped here instead of failing.
    if isinstance(value, Polygon):
        value = MultiPolygon(value, srid=value.srid)

    # Zones are outlined by hand, so repair a self-crossing outline and
    # cut off whatever spills past the city. See apps/hazards/geometry.py.
    try:
        return clip_to_city(value, city_outline()), outline
    except ValueError as exc:  # also catches OutsideCity
        raise serializers.ValidationError(str(exc))


