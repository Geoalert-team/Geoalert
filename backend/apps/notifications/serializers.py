from rest_framework import serializers
from apps.notifications.models import Notification, alarm_key


class NotificationSerializer(serializers.ModelSerializer):
    # The bell needs more than an opaque alert UUID: without the zone id it
    # can't take the user to the hazard, and without type/severity it can't
    # colour the row. Read-only and flattened so the frontend doesn't have
    # to make a second request per notification.
    hazard   = serializers.SerializerMethodField()
    link     = serializers.SerializerMethodField()
    alarm    = serializers.SerializerMethodField()

    class Meta:
        model  = Notification
        fields = ['id', 'hazard_alert', 'hazard', 'category', 'link', 'alarm',
                  'content', 'is_read', 'sent_at', 'read_at']

    def get_hazard(self, obj):
        alert = obj.hazard_alert
        if alert is None:
            return None

        zone = alert.hazard_zone
        return {
            'alert_id': str(alert.id),
            'zone_id':  str(zone.id) if zone else None,
            'type':     alert.hazard_type.name if alert.hazard_type else None,
            'severity': alert.severity,
            'barangay': zone.barangay.name if zone and zone.barangay else None,
            # Lets the bell grey out alerts whose hazard has since been resolved
            'status':   zone.status if zone else None,
        }

    def get_alarm(self, obj):
        """The sound this notice plays, or None for a silent one."""
        zone = obj.hazard_alert.hazard_zone if obj.hazard_alert else obj.hazard_zone
        if not obj.alarm or zone is None:
            return None
        return {
            'sound':  obj.alarm,
            'key':    alarm_key(zone.id, obj.alarm),
            'type':   zone.hazard_type.name if zone.hazard_type else None,
            # False once the hazard has ended or been withdrawn, so an unread
            # alert for it doesn't ring later (its all clear still does)
            'active': zone.status == 'Active',
        }

    def get_link(self, obj):
        """
        Where tapping the notification should go, or None to leave it inert.
        """
        alert = obj.hazard_alert
        if alert and alert.hazard_zone_id:
            return f'/map?zone={alert.hazard_zone_id}'
        zone = obj.hazard_zone
        if zone is not None:
            # Waiting for approval or withdrawn: not on the public map, so
            # the dashboard is where it can be acted on or read about.
            if zone.status == 'Active':
                return f'/map?zone={zone.id}'
            return '/app/dashboard'
        # A report notice: the reports are on the dashboard (BFP's fire reports)
        if obj.category == Notification.REPORT:
            return '/app/dashboard'
        return None